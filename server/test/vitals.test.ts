import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { patternOf } from "../src/ingest.ts";
import { Store } from "../src/store.ts";
import type { Load, Speeds, Vital } from "../src/vitals.ts";

const HOUR = 3_600_000;
/** In the middle of an hour, so that no test runs over the end of one. */
const NOW = Math.floor(Date.now() / HOUR) * HOUR - HOUR / 2;

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(join(folder, "default"));
  await store.write(() => store.addProject("test"));
  const key = store.projects()[0]!.keys[0]!.key;
  const server = serve(
    ...([store, new Alerts(store, []), "admin", new URL("http://localhost"), () => NOW] as const),
  ).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  /** As a browser does it: plain text, without headers. */
  const send = async (body: unknown, as = key) => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return (await fetch(`${origin}/v1/vitals?key=${as}`, { method: "POST", body: text })).status;
  };
  const envelope = async (items: object[]) => {
    const response = await fetch(`${origin}/api/1/envelope/?sentry_key=${key}`, {
      method: "POST",
      body: [{}, { type: "span" }, { version: 2, items }]
        .map((one) => JSON.stringify(one))
        .join("\n"),
    });
    return response.json();
  };
  const read = async (path: string) => {
    const response = await fetch(`${origin}/api/v1${path}`, {
      headers: { authorization: "Bearer admin" },
    });
    return (await response.json()) as Record<string, any>;
  };
  const add = (now: number, ...loads: Partial<Load>[]) =>
    store.write(() =>
      store.vitals.add(
        1,
        loads.map((one) => ({
          env: "production",
          page: "/",
          device: "phone",
          values: { cls: 0 },
          ...one,
        })),
        now,
      ),
    );
  const count = (table: string) =>
    Number(store.rows(`SELECT count(*) AS n FROM ${table}`)[0]?.["n"]);
  const list = async (...input: Parameters<typeof store.vitals.pages>) =>
    (await store.vitals.pages(...input)).pages;
  return { store, send, envelope, read, add, count, list };
}

test("each load is counted by page, device and release", async (t) => {
  const { send, read } = await start(t);
  // 100 loads, of which a quarter took longer than 2 seconds.
  for (let n = 0; n < 100; n++) {
    const more = n % 2 ? { device: "phone", inp: 150 } : { device: "desktop", release: "2" };
    const load = { path: `/orders/${n}`, release: "1", lcp: n < 75 ? 2000 : 9000, cls: 0.02 };
    assert.equal(await send({ ...load, ...more }), 200);
  }
  await send({ path: "/", device: "tablet", env: " Staging", cls: 0 });
  const { pages } = await read("/vitals");
  assert.equal(pages.length, 2);
  const [{ lcp, inp, cls, ...place }, root] = pages;
  assert.deepEqual(place, { project: 1, env: "production", page: "/orders/:id" });
  assert.deepEqual([lcp.count, inp.count, cls.count], [100, 50, 100]);
  assert.ok(Math.abs(lcp.p75 / 2000 - 1) < 0.09, `${lcp.p75}`);
  assert.ok(Math.abs(inp.p75 / 150 - 1) < 0.09, `${inp.p75}`);
  assert.ok(Math.abs(cls.p75 / 0.02 - 1) < 0.09, `${cls.p75}`);
  const none = { p75: null, count: 0 };
  assert.deepEqual(root, {
    project: 1,
    env: "staging",
    page: "/",
    lcp: none,
    inp: none,
    cls: { p75: 0, count: 1 },
  });
  const by = async (query: string) =>
    (await read(`/vitals?env=production&${query}`))["pages"].map((one: any) => [
      one.device ?? one.release,
      one.lcp.count,
      one.inp.count,
    ]);
  assert.deepEqual((await by("by=device")).toSorted(), [["desktop", 50, 0], ["phone", 50, 50]]); // prettier-ignore
  assert.deepEqual((await by("by=release")).toSorted(), [["1", 50, 50], ["2", 50, 0]]); // prettier-ignore
  assert.deepEqual(await by("by=device&release=2&page=/orders/:id"), [["desktop", 50, 0]]);
  assert.deepEqual(await by("device=phone&release=2"), []);
  assert.equal((await read("/vitals?limit=1"))["pages"].length, 1);
  assert.match((await read("/vitals?device=fridge"))["error"], /device/);
  assert.match((await read("/vitals?hours=169"))["error"], /hours/);
  assert.match((await read("/vitals?limit=101"))["error"], /limit/);
  assert.deepEqual((await read("/endpoints"))["endpoints"], [], "a page is no endpoint");
  const { environments } = (await read("/projects"))["projects"][0];
  assert.deepEqual(environments, ["production", "staging"]);
});

test("it is sure on which side of Google's borders a number is", async (t) => {
  const { add, list } = await start(t);
  const borders = { lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25] } as const;
  for (const [vital, both] of Object.entries(borders))
    for (const border of both)
      for (const [value, isOver] of [
        [border, false],
        [border * 1.001, true],
      ] as const) {
        // prettier-ignore
        const page = `${vital} ${value}`;
        await add(NOW, { page, values: { [vital]: value } });
        const [found] = await list(NOW, { page });
        const p75 = found?.[vital as "lcp"].p75 ?? NaN;
        assert.equal(p75 > border, isOver, `${p75} for ${page}`);
        assert.ok(Math.abs(p75 / value - 1) < 0.09, `${p75} for ${page}`);
      }
});

test("what isn't a number of a page is refused, and never counts as fast", async (t) => {
  const { send, count, read } = await start(t);
  const load = { path: "/", device: "phone" };
  const wrong = [
    "not JSON",
    "[]",
    "null",
    load,
    { ...load, lcp: null, inp: "", cls: false },
    { ...load, lcp: -1, inp: "120", cls: [0] },
    `{"path":"/","device":"phone","lcp":1e999,"cls":-1e999,"inp":{"valueOf":1}}`,
    { ...load, device: "fridge", lcp: 1 },
    { ...load, device: ["phone"], lcp: 1 },
    { ...load, path: { toString: 1 }, lcp: 1 },
    { device: "phone", lcp: 1 },
  ];
  for (const body of wrong) assert.equal(await send(body), 400, JSON.stringify(body));
  assert.equal(await send({ ...load, lcp: 1 }, "nokey"), 401);
  assert.equal(count("pages") + count("vitals"), 0);
  // What is wrong costs nothing else. Values beyond all steps count in the first and the last.
  await send({ ...load, lcp: 1e300, inp: 1e-300, cls: "0", env: {}, release: ["x"] });
  const [{ lcp, inp, cls, env }] = (await read("/vitals"))["pages"];
  assert.deepEqual([lcp.count, inp.count, cls.count, env], [1, 1, 0, "production"]);
  assert.ok(lcp.p75 > 50_000 && inp.p75 < 13);
});

test("an ID in the path of a page makes no page of its own", async (t) => {
  for (const [path, pattern] of [
    ["/", "/"],
    ["/orders/17/", "/orders/:id"],
    ["/orders/17/items/3?a=/b#c", "/orders/:id/items/:id"],
    ["/u/4F9C1D0E-59F1-4F6B-9C39-0A7A5F9E2B11", "/u/:id"],
    ["/pay/pi_3MtwBwLkdIwHu7ix28a3tqPa/INV-10017", "/pay/:id/:id"],
    ["/k/01ARZ3NDEKTSV4RRFFQ69G5FAV", "/k/:id"],
    ["/day/2026-12-30/2026", "/day/:id/:id"],
    // Tokens, also without a digit, or of letters that no word has.
    ["/reset/Ab3-x9_QkZ7vT1mN-pL0sYw2", "/reset/:id"],
    ["/reset/QkZvTmNpLsYw", "/reset/:id"],
    ["/reset/kqzjxvwpkqzjxvwpkqzjxvwpk", "/reset/:id"],
    ["/reset/KQZJXVWPKQZJXVWP", "/reset/:id"],
    ["/invite/jane@example.com", "/invite/:id"],
    // A number needs two words with it, and only one word can end in digits.
    ["/a/ABC-123/INV-17/AB-CD-17/covid-19", "/a/:id/:id/:id/:id"],
    ["/a/ab12-cd34/QKZPLM", "/a/:id/:id"],
    // Nor are several numbers a name, unless they are a date or two years.
    ["/a/order-no-123-456-789/order-no-12-34/order-no-2026-2027-2028", "/a/:id/:id/:id"],
    ["/2026-12-30-our-new-shop/from-1914-to-1918", "/2026-12-30-our-new-shop/from-1914-to-1918"],
    ["/v2/docs/oauth2/top-10-tips", "/v2/docs/oauth2/top-10-tips"],
    ["/recap-2026/FAQ", "/recap-2026/FAQ"],
    ["/wiki/2024_Summer_Olympics", "/wiki/2024_Summer_Olympics"],
    ["/blog/how-to-ship-in-2026", "/blog/how-to-ship-in-2026"],
    [
      "/internationalization/JavaScript/FAQ/index.html",
      "/internationalization/JavaScript/FAQ/index.html",
    ],
    // A browser writes these with %.
    ["/caf%C3%A9/cafe%CC%81", "/café/café"],
    ["/%E8%A3%BD%E5%93%81/%E3%82%B3%E3%83%BC%E3%83%92%E3%83%BC", "/製品/コーヒー"],
    ["/my%20files", "/my files"],
    ["/a%2Fb/a%0Ab/a%E2%80%AEb/%E9/%", "/:id/:id/:id/:id/:id"],
  ] as const)
    assert.equal(patternOf(path), pattern);
  // Not even with the worst path does it take long.
  const begin = performance.now();
  for (const one of ["1", "a", "1-", "/", "1a", "?", "A", "aBc", "Abc", "%41", "é"])
    patternOf(`/${one.repeat(2000 / one.length)}!`);
  assert.ok(performance.now() - begin < 50);

  const { send, read } = await start(t);
  // The app's own name stays as it is, apart from secrets.
  await send({ page: "/year/2026", path: "/y/2026", device: "phone", cls: 0 });
  // The path as it was is no name, or a function that names some pages would undo this for the rest.
  await send({ page: "/orders/17", path: "/orders/17", device: "phone", cls: 0 });
  await send({ page: "/invite/jane@example.com", device: "phone", cls: 0 });
  await send({ page: `/${"𝒳".repeat(500)}`, device: "phone", cls: 0 });
  await send({ path: `/${"%E8%A3%BD".repeat(150)}`, device: "phone", cls: 0 });
  const names = (await read("/vitals"))["pages"].map((one: { page: string }) => one.page);
  assert.ok(names.includes("/year/2026"));
  assert.ok(names.includes("/orders/:id"), names.join());
  assert.doesNotMatch(names.join(), /jane/);
  // Cut by characters, after they are decoded.
  assert.ok(names.includes(`/${"𝒳".repeat(199)}`));
  assert.ok(names.includes(`/${"製".repeat(150)}`));
});

test("whatever the numbers are, only a few statements are kept", async (t) => {
  const { store, add, list } = await start(t);
  const texts = new Set<string>();
  const run = store.run.bind(store);
  store.run = (sql, ...values) => {
    texts.add(sql);
    return run(sql, ...values);
  };
  const loads = Array.from({ length: 200 }, (_, n) => ({
    values: { lcp: 100 * 1.04 ** n, ...(n % 2 && { inp: 10 * 1.03 ** n }), cls: n / 100 },
  }));
  await add(NOW, ...loads);
  assert.ok(texts.size <= 5, `${texts.size} statements`);
  const [found] = await list(NOW, {});
  assert.deepEqual([found?.lcp.count, found?.inp.count, found?.cls.count], [200, 100, 200]);
  // Nor is a page listed that had no loads of what was asked for.
  assert.deepEqual(await list(NOW, { release: "9" }), []);
});

test("nobody can fill the disk with pages or releases", async (t) => {
  const { store, add, count, read, list } = await start(t);
  const old = Array.from({ length: 1000 }, (_, n) => ({ page: `/old-${n}` }));
  await add(NOW - 50 * HOUR, ...old);
  await add(NOW, ...old.map(({ page }) => ({ page: `${page}-new` })));
  assert.equal(count("pages"), 2000);
  // One that was seen long ago is new again.
  await add(NOW, ...old.slice(0, 500), { page: "/x", device: "tablet", values: { lcp: 900 } });
  assert.equal(count("pages"), 2002);
  const [others] = await list(NOW, {});
  assert.deepEqual([others?.page, others?.env, others?.cls.count], ["other pages", null, 500]);
  assert.equal((await read("/vitals?env=staging"))["pages"][0].page, "other pages");
  await add(NOW, { page: "/old-1-new" });
  const [known] = await list(NOW, { page: "/old-1-new" });
  assert.equal(known?.cls.count, 2, "a page that is known goes on");
  await store.flush();
  const told = await store.query("SELECT message FROM events WHERE kind = 'error'");
  assert.equal(told.length, 1);
  assert.match(JSON.stringify(told), /More than 1000 pages/);
  // The endpoints have room of their own.
  const requests = [{ endpoint: "GET /", time: NOW, ms: 1, hasFailed: false }];
  const part = { trace: "a".repeat(32), env: "production", time: NOW, spans: [], requests };
  await store.write(() => store.traces.add(1, [part], NOW));
  assert.equal((await read("/endpoints"))["endpoints"][0].endpoint, "GET /");
});

test("nobody can fill the disk with releases of one page", async (t) => {
  const { store, add, count, list } = await start(t);
  const releases = (many: number) =>
    Array.from({ length: many }, (_, n) => ({ release: `v${n}-`.padEnd(300, "x") }));
  await add(NOW, ...releases(30));
  assert.equal(count("vitals"), 11);
  assert.equal(store.rows("SELECT max(length(release)) AS n FROM vitals")[0]?.["n"], 100);
  const all = await list(NOW, {}, "release");
  assert.deepEqual([all[0]?.release, all[0]?.cls.count], ["other", 20]);
  const more = Array.from({ length: 23 }, (_, n) => NOW + (n + 1) * HOUR);
  for (const time of more) await add(time, ...releases(30));
  assert.ok(count("vitals") <= 48 + 24, `${count("vitals")} rows`);
  assert.equal((await list(NOW, {}))[0]?.cls.count, 24 * 30, "all are counted");
  // However many were deployed, only the last two in this environment always have a row.
  const deploy = (name: number, env: string, minute: number) => {
    const { release } = releases(30)[name]!;
    const sent = { release, service: `${name}`, env, commits: [] };
    return store.write(() => store.deploy(1, sent, NOW + minute * 60_000));
  };
  for (let n = 0; n < 30; n++) await deploy(n, "production", n);
  await deploy(5, "staging", 40);
  for (let n = 25; n < 75; n++) await add(NOW + n * HOUR, ...releases(30));
  const last = store.rows("SELECT hour, substr(release, 1, 5) AS name FROM vitals ORDER BY hour DESC, release LIMIT 72"); // prettier-ignore
  assert.deepEqual(new Set(last.map(({ name }) => name)), new Set(["other", "v28-x", "v29-x"]));
  assert.equal(Number(last[0]?.["hour"]) - Number(last[71]?.["hour"]), 23);
});

test("the limit is about pages, and each has its releases, the newest one too", async (t) => {
  const { store, add, read } = await start(t);
  // The page n has n + 1 loads of each release, on two devices.
  for (const [n, page] of ["/a", "/b", "/c", "/d"].entries())
    for (const device of ["phone", "desktop"] as const)
      for (let release = 0; release < 10; release++)
        await add(NOW - HOUR, ...Array(n + 1).fill({ page, device, release: `v${release}` })); // prettier-ignore
  const all = await store.vitals.pages(NOW - HOUR, {}, "release", 2);
  assert.equal(all.cut, false);
  assert.deepEqual(
    all.pages.map(({ page, cls }) => [page, cls.count]),
    [...Array(10).fill(["/d", 8]), ...Array(10).fill(["/c", 6])],
  );
  // One that just went out, with fewer loads than those before. "quiet" has the fewest of all.
  const [quiet, fresh] = ["quiet", "new"].map((release) => ({ page: "/d", release }));
  await add(NOW, quiet!, fresh!, fresh!, ...Array(4).fill({ page: "/d", release: "v3" }));
  const { pages, cut } = await read("/vitals?by=release&limit=1");
  const told = pages.map((one: any) => `${one.page} ${one.release} ${one.cls.count}`);
  assert.deepEqual([cut, told.length, told[0], told[9]], [true, 10, "/d v3 12", "/d new 2"]);
  assert.equal((await read("/vitals?by=release&limit=1&release=new"))["cut"], false);
  const devices = (await read("/vitals?by=device&limit=2"))["pages"];
  assert.deepEqual(
    devices.map((one: any) => `${one.page} ${one.device} ${one.cls.count}`),
    ["/d phone 47", "/d desktop 40", "/c desktop 30", "/c phone 30"],
  );
});

test("the newest release is the one that first came last, whatever came late", async (t) => {
  const { store, add } = await start(t);
  const load = (release: string, times = 1) => Array(times).fill({ page: "/a", release }) as object[]; // prettier-ignore
  await add(NOW - 50 * HOUR, ...load("bundle"));
  await add(NOW - 40 * HOUR, ...load("new"));
  // Since then, only these came: more than are told, and the new one has the fewest loads.
  await add(NOW - 2 * HOUR, ...load("new"));
  for (let n = 0; n < 10; n++) {
    await add(NOW - 60 * HOUR, ...load(`v${n}`));
    await add(NOW - HOUR, ...load(`v${n}`, 5));
  }
  await add(NOW, ...load("bundle", 2), ...load("", 2), ...load("other", 2));
  const { pages, cut } = await store.vitals.pages(NOW - 3 * HOUR, {}, "release");
  assert.deepEqual([pages.length, pages[9]?.release, cut], [10, "new", true]);
});

test("one list is read after the other, also with those of endpoints", async (t) => {
  const { store, add } = await start(t);
  await add(NOW, ...["/a", "/b", "/c"].map((page) => ({ page })));
  const requests = ["GET /a", "GET /b"].map((endpoint) => ({ endpoint, time: NOW, ms: 1, hasFailed: false })); // prettier-ignore
  const part = { trace: "a".repeat(32), env: "production", time: NOW, spans: [], requests };
  await store.write(() => store.traces.add(1, [part], NOW));
  const rows = store.rows.bind(store);
  const order: string[] = [];
  store.rows = (sql, ...values) => {
    const what = /FROM (pages|vitals|deploys|endpoints|requests)/.exec(sql)?.[1] ?? "";
    order.push(["pages", "vitals", "deploys"].includes(what) ? "pages" : "endpoints");
    for (const end = performance.now() + 11; performance.now() < end;);
    return rows(sql, ...values);
  };
  await Promise.all([store.vitals.pages(NOW, {}), store.traces.endpoints(NOW, {}), store.vitals.pages(NOW, {})]); // prettier-ignore
  await Promise.all([store.vitals.list(NOW, NOW, {}), store.traces.endpoints(NOW, {}), store.vitals.one(1, NOW, NOW, 1)]); // prettier-ignore
  const changes = order.filter((one, n) => one !== order[n - 1]);
  assert.deepEqual(changes, ["pages", "endpoints", "pages", "endpoints", "pages"], order.join());
});

test("others get their turn while many pages are read", async (t) => {
  const { store, add, list } = await start(t);
  await add(NOW, ...["/a", "/b", "/c"].map((page) => ({ page })));
  const rows = store.rows.bind(store);
  let isBetween = false;
  let turns = 0;
  store.rows = (sql, ...values) => {
    turns += Number(isBetween);
    isBetween = false;
    setImmediate(() => (isBetween = true));
    for (const end = performance.now() + 11; performance.now() < end;);
    return rows(sql, ...values);
  };
  await list(NOW, {}, "release");
  assert.equal(turns, 5, "between the pages, and between their releases");
  turns = 0;
  await store.vitals.list(NOW, NOW, {});
  assert.equal(turns, 2, "between the pages of the list");
  turns = 0;
  await store.vitals.one(1, NOW, NOW, 1);
  assert.ok(turns >= 4, "between the parts of one page");
});

test("what is old, deleted or in the future goes", async (t) => {
  const { store, add, count, list } = await start(t);
  await add(NOW - 50 * HOUR, { page: "/a" }, { page: "/b" });
  await add(NOW, { page: "/a" }, { page: "/c", env: "staging" });
  await store.traces.prune(NOW - 40 * HOUR);
  assert.deepEqual([count("pages"), count("vitals")], [2, 2]);
  await add(NOW + 90 * HOUR, { page: "/a" }, { page: "/d" });
  await store.write(() => store.tick(NOW + 90 * HOUR));
  await store.write(() => store.tick(NOW));
  const counts = async () =>
    (await list(NOW, {})).map(({ page, cls }) => `${page} ${cls.count}`).toSorted();
  assert.deepEqual(await counts(), ["/a 1", "/c 1"]);
  await store.removeEnvironment(1, "staging");
  assert.deepEqual(await counts(), ["/a 1"]);
  await store.write(() => store.addProject("other"));
  await store.removeProject(1);
  assert.deepEqual([count("pages"), count("vitals")], [0, 0]);
});

test("the spans that Sentry's browser SDK sends for these numbers count too", async (t) => {
  const { envelope, read, list } = await start(t);
  const agent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1";
  const span = (vital: string, value: unknown, more = {}) => ({
    trace_id: "a".repeat(32),
    span_id: "b".repeat(16),
    name: "Largest contentful paint",
    start_timestamp: NOW / 1000,
    end_timestamp: NOW / 1000 + 1,
    status: "ok",
    attributes: Object.fromEntries(
      Object.entries({
        "sentry.op": `ui.webvital.${vital}`,
        [`browser.web_vital.${vital}.value`]: value,
        "sentry.segment.name": "/orders/17",
        "sentry.environment": "production",
        "sentry.release": "1.2.3",
        "user_agent.original": agent,
        ...more,
      }).map(([name, value]) => [name, { value, type: typeof value }]),
    ),
  });
  assert.deepEqual(await envelope([span("lcp", 1800), span("cls", 0), span("inp", 90)]), {});
  // Neither other numbers nor what isn't one, and nothing where the page or the browser is missing.
  await envelope([
    span("fcp", 5),
    span("lcp", "5"),
    span("lcp", 5, { "sentry.segment.name": undefined }),
    span("lcp", 5, { "sentry.segment.name": "Pageload" }),
    span("lcp", 5, { "user_agent.original": undefined }),
  ]);
  const { pages } = await read("/vitals?by=device&release=1.2.3");
  assert.equal(pages.length, 1);
  const [{ page, device, lcp, inp, cls }] = pages;
  assert.deepEqual([page, device], ["/orders/:id", "phone"]);
  assert.deepEqual([lcp.count, inp.count, cls.count, cls.p75], [1, 1, 1, 0]);
  assert.deepEqual((await read("/endpoints"))["endpoints"], []);
  // A ? can be a part of a route. An older SDK may send an address instead.
  const routes = {
    "/:lang?/about": "/:lang?/about",
    "/[lang]/$slug/*?token=abc": "/[lang]/$slug/*",
    "/reset/Ab3-x9_QkZ7vT1mN-pL0sYw2": "/reset/:id",
    "/about/": "/about",
    "/": "/",
  };
  for (const [route, page] of Object.entries(routes)) {
    await envelope([span("cls", 0, { "sentry.segment.name": route })]);
    assert.equal((await list(NOW, { page })).length, 1, route);
  }
  // Another page of a single-page app, or one that came back, wasn't loaded.
  for (const type of ["soft-navigation", "back-forward-cache", "navigate", "prerender", 5])
    await envelope([
      span("inp", 90, { "sentry.segment.name": "/types", "browser.navigation.type": type }),
    ]);
  assert.equal((await list(NOW, { page: "/types" }))[0]?.inp.count, 3);
  // Each takes a moment, so an envelope can't bring thousands.
  const many = Array.from({ length: 5000 }, () => span("inp", 90));
  assert.deepEqual(await envelope(many), { ignored: ["span"] });
  assert.equal((await list(NOW, {}))[0]?.inp.count, 101);
  // Nor is an address read when the span has no such number, or beyond those that count.
  const parts = t.mock.method(String.prototype, "normalize").mock;
  const long = { "sentry.segment.name": "/a".repeat(50) };
  await envelope(Array.from({ length: 500 }, () => span("fcp", 5, long)));
  assert.equal(parts.callCount(), 0);
  await envelope(Array.from({ length: 500 }, () => span("inp", 90, long)));
  assert.ok(parts.callCount() < 6000, String(parts.callCount()));
});

test("the list, the page, its devices, releases and hours have the same numbers", async (t) => {
  const { store, add } = await start(t);
  const from = NOW - 24 * HOUR;
  await add(NOW - 300 * HOUR, { page: "/a" });
  const values = [{ lcp: 3000 }, { cls: 0.2 }, { inp: 900 }, { lcp: 900, cls: 0 }];
  for (let n = 0; n < 200; n++) {
    // Tablets came only one week before, and each load has other numbers.
    const [device, hours] = ([["tablet", 168], ["phone", 168], ["phone", 0], ["desktop", 0]] as const)[n % 4]!; // prettier-ignore
    const load = { device, release: `${n % 3}`, values: values[(n >> 2) % 4]! };
    await add(NOW - (hours + (n % 7)) * HOUR, { page: "/a", ...load }, { page: "/b", ...load });
  }
  // One device alone, whose numbers are never those of the same loads.
  await add(NOW, ...Array.from({ length: 120 }, (_, n) => ({ page: "/c", device: n % 2 ? "phone" as const : "desktop" as const, values: values[n % 2]! }))); // prettier-ignore

  const countsOf = (one: Pick<Speeds, Vital>) => one.lcp.count + one.inp.count + one.cls.count;
  const all = await store.vitals.list(from, NOW, {});
  assert.deepEqual(all.map(({ page }) => page).sort(), ["/a", "/b", "/c"]);
  for (const { id, project, env, page, since, before, ...numbers } of all) {
    const one = (await store.vitals.one(id, from, NOW, 1))!;
    assert.deepEqual([one.project, one.env, one.page, one.since], [project, env, page, since]);
    assert.deepEqual(one.numbers, numbers);
    assert.deepEqual(one.before, before);
    // Each of 100 loads, of which 24 had two numbers. None is missing in either week.
    if (page !== "/c") assert.deepEqual([numbers, before!].map(countsOf), [124, 124]);
    for (const parts of [one.devices, one.releases, [...one.course.values()]]) {
      const sum = (of: (part: (typeof parts)[number]) => number) =>
        parts.reduce((total, part) => total + of(part), 0);
      assert.equal(sum((part) => part.loads), numbers.loads); // prettier-ignore
      for (const vital of ["lcp", "inp", "cls"] as const)
        for (const what of ["count", "good", "poor"] as const)
          assert.equal(sum((part) => part[vital][what]), numbers[vital][what]); // prettier-ignore
    }
  }
  assert.equal(all.find(({ page }) => page === "/c")?.loads, 120);
  // Only of one device: what others had one week before isn't in it.
  const phones = await store.vitals.list(from, NOW, { device: "phone" });
  assert.equal(countsOf(phones.find(({ page }) => page === "/a")!.before!), 62);
  assert.deepEqual(await store.vitals.list(from, NOW, { device: "tablet" }), []);
});
