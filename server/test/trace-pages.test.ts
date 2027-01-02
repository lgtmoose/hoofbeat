import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { parseBody, parseOtlpTraces, parseOtlpLogs, parsePing } from "../src/ingest.ts";
import { Store, StoreError } from "../src/store.ts";
import { timelineOf, type Row, type TraceSpan } from "../src/timeline.ts";
import { cameBefore, change, releaseBefore, type Came, type Numbers } from "../src/traces.ts";

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
/** In the middle of an hour, so that no test runs over the end of one. */
const NOW = Math.floor(Date.now() / HOUR) * HOUR - HOUR / 2;

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const url = new URL("https://hoof.example");
  const server = serve(store, new Alerts(store, []), "admin", url, () => NOW);
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const headers = { cookie, authorization: "Bearer admin" };
  const ask = (path: string) => fetch(origin + path, { headers });
  const see = async (path: string) => {
    await store.flush();
    return (await ask(path)).text();
  };
  /** Sends spans as OpenTelemetry does, which arrive at this time. */
  const send = async (spans: object[], more: Record<string, string> = {}, time = NOW) => {
    const attributes = attributesOf({
      "service.name": "shop",
      "deployment.environment.name": "production",
      ...more,
    });
    const body = { resourceSpans: [{ resource: { attributes }, scopeSpans: [{ spans }] }] };
    await store.write(() => store.traces.add(1, parseOtlpTraces(body, time).traces, time));
  };
  return { store, see, ask, send };
}

const attributesOf = (all: Record<string, unknown>) =>
  Object.entries(all).map(([key, value]) => ({
    key,
    value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value },
  }));

let last = 0;
const newId = (length: number) => (++last * 100 + 1).toString(16).padStart(length, "a");
/** A request as OpenTelemetry sends it. */
const request = (
  route: string,
  { ms = 5, status = 200, trace = newId(32), time = NOW - 60_000 } = {},
) => ({
  traceId: trace,
  spanId: newId(16),
  name: "GET",
  kind: 2,
  startTimeUnixNano: `${time}000000`,
  endTimeUnixNano: `${time + ms}000000`,
  attributes: attributesOf({
    "http.request.method": "GET",
    "http.response.status_code": status,
    "http.route": route,
  }),
});
const many = (count: number, route: string, more: object = {}) =>
  Array.from({ length: count }, () => request(route, more));
/** The rows of the table with this name, as text. */
const rowsOf = (page: string, name: string) => {
  const table = page.split(`aria-label="${name}"`)[1]?.split("</table>")[0] ?? "";
  return [...table.split("<tbody>")[1]!.matchAll(/<tr[^]*?<\/tr>/g)].map(([row]) =>
    row
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
};

test("the endpoints say what is slow and what got worse", async (t) => {
  const { see, send } = await start(t);
  await send([request("/old")], {}, NOW - WEEK - 26 * HOUR);
  const before = { time: NOW - WEEK - 60_000 };
  await send([...many(60, "/a", { ms: 20, ...before }), ...many(60, "/b", before)], {}, NOW - WEEK);
  await send([...many(60, "/a", { ms: 200 }), ...many(80, "/b"), ...many(9, "/c", { ms: 30_000 })]);
  await send(many(10, "/b", { status: 500 }));
  await send(many(3, "/<i>d</i>"), { "service.name": "jobs" });

  const names = async (path: string) =>
    rowsOf(await see(path), "Endpoints").map((row) => row.split(" ")[1]);
  assert.deepEqual(await names("/endpoints"), ["/c", "/a", "/b", "/&lt;i&gt;d&lt;/i&gt;"]);
  assert.equal((await names("/endpoints?by=failing"))[0], "/b");
  assert.equal((await names("/endpoints?by=requests"))[0], "/b");
  assert.deepEqual(await names("/endpoints?text=JOBS"), ["/&lt;i&gt;d&lt;/i&gt;"]);

  const page = await see("/endpoints");
  const [slow, worse, failing] = rowsOf(page, "Endpoints") as [string, string, string];
  assert.doesNotMatch(slow, /was/, "nothing is said about a week without requests");
  assert.match(worse, / 0% was 0% 2\d\d ms ↑ was \d\d ms 2\d\d ms ↑ was \d\d ms/);
  assert.match(failing, / 11% ↑ was 0% [\d.]+ ms was [\d.]+ ms/);
  assert.match(page, /title="Worse than one week before"/);
  assert.doesNotMatch(page, /<i>d/);
  // The filter of the project and the environment.
  assert.match(await see("/endpoints?env=staging"), /Nothing was counted here/);
  assert.match(await see("/endpoints?text=%3Cb%3Enope"), /No endpoint has “&lt;b&gt;nope”/);
});

test("a list of endpoints has an end, and says so", async (t) => {
  const { see, send } = await start(t);
  await send(Array.from({ length: 103 }, (_, n) => request(`/n${n}`, { ms: n + 1 })));
  const page = await see("/endpoints");
  assert.equal(rowsOf(page, "Endpoints").length, 100);
  assert.match(page, /the first 100 of 103/);
});

test("environments that only endpoints have can be chosen, but not without end", async (t) => {
  const { see, send } = await start(t);
  for (let n = 0; n < 30; n++)
    await send([request("/a")], { "deployment.environment.name": `e${n}` });
  const found = (await see("/endpoints")).match(/env=e\d+"/g) ?? [];
  assert.equal(found.length, 20);
});

test("an environment stays as others spell it, also when endpoints spell it in lower case", async (t) => {
  const { store, see, send } = await start(t);
  const error = { time: NOW, kind: "error", env: "Production", type: "E", message: "x", data: {} };
  await store.write(() => {
    store.addEvents(1, [error as never]);
    store.deploy(1, { release: "1", env: "Production", service: "shop", commits: [] }, NOW);
  });
  await send([request("/a")]);
  await send([request("/a")], { "deployment.environment.name": "staging" });
  const page = await see("/endpoints");
  assert.match(page, /env=Production"/);
  assert.doesNotMatch(page, /env=production"/);
  // That of a check matters more.
  await store.write(() => store.ping(1, { job: "a", env: "PRODUCTION", state: "ok" }, NOW));
  assert.match(await see("/endpoints"), /env=PRODUCTION"/);
});

test("without requests, the page says how to send them", async (t) => {
  const { see, ask, store } = await start(t);
  const page = await see("/endpoints");
  assert.match(page, /<details class="part" open>/);
  assert.match(page, /OTEL_EXPORTER_OTLP_ENDPOINT=https:\/\/hoof\.example\n/);
  assert.ok(page.includes(`Bearer%20${store.projects()[0]!.keys[0]!.key}`));
  for (const path of ["/endpoints/1", `/traces/${"a".repeat(32)}`, "/traces/x"])
    assert.equal((await ask(path)).status, 404, path);
});

test("an endpoint says which release made it slower, and has its kept requests", async (t) => {
  const { see, send } = await start(t);
  const place = { "service.version": "1.0" };
  const earlier = NOW - 3 * HOUR;
  await send(many(60, "/a", { ms: 20, time: earlier - 60_000 }), place, earlier);
  await send(many(60, "/a", { ms: 300 }), { "service.version": "2.0" });
  await send([request("/a", { ms: 9000, trace: "b".repeat(32) })], { "service.version": "2.0" });
  await send([request("/a", { ms: 7, status: 500, trace: "c".repeat(32) })], place);
  await send([request("/b", { ms: 9999 })]);

  const page = await see("/endpoints/1");
  const [newer, older] = rowsOf(page, "Releases") as [string, string];
  assert.match(newer, /^2\.0 slower than 1\.0 /);
  assert.match(older, /^1\.0 \d/);
  const name = "Requests with details";
  assert.match(rowsOf(page, name)[0]!, /^bbbbbbbb 9 s 2\.0/);
  assert.match(rowsOf(await see("/endpoints/1?kept=latest"), name)[0]!, /^cccccccc failed 7 ms/);
  assert.equal(rowsOf(await see("/endpoints/1?kept=failed"), name).length, 1);
  assert.ok(page.includes(`href="/traces/${"b".repeat(32)}"`));
});

test("requests of an environment without a name are listed where they are counted", async (t) => {
  const { see, send } = await start(t);
  for (const env of [" ", "\u00a0Staging\u00a0"])
    await send([request("/a")], { "deployment.environment.name": env });
  for (const id of [1, 2])
    assert.equal(
      rowsOf(await see(`/endpoints/${id}?kept=latest`), "Requests with details").length,
      1,
    );
});

test("a long trace that is kept in several events is listed once", async (t) => {
  const { store, see, send } = await start(t);
  const root = request("/a", { ms: 900 });
  const inside = { ...root, parentSpanId: root.spanId, kind: 1, name: "n".repeat(100) };
  await send([root, ...Array.from({ length: 2000 }, () => ({ ...inside, spanId: newId(16) }))]);
  assert.equal(rowsOf(await see("/endpoints/1"), "Requests with details").length, 1);
  const kept = await store.query("SELECT seq FROM events WHERE kind = 'trace'");
  assert.ok(kept.length > 1);
});

test("the total time is what the requests really took, also past the last step", async (t) => {
  const { store, see, send } = await start(t);
  // 10 minutes beat 3 times 100 seconds, though both are in the last step.
  await send([request("/long", { ms: 600_000 }), ...many(3, "/often", { ms: 100_000 })]);
  await send([request("/long", { ms: 1 })]);
  const totals = async () => {
    const all = await store.traces.endpoints(NOW - HOUR, {});
    return Object.fromEntries(all.map(({ endpoint, total }) => [endpoint, total]));
  };
  assert.deepEqual(await totals(), { "GET /long": 600_001, "GET /often": 300_000 });
  const [first] = rowsOf(await see("/endpoints"), "Endpoints") as [string];
  assert.match(first, /\/long shop 67%/);
  // Anyone can send one that took years.
  await send([request("/years", { ms: 1e11, time: NOW - 1e11 })]);
  assert.equal((await totals())["GET /years"], 24 * HOUR);

  // Those from before that was kept are counted by their steps.
  store.run("UPDATE requests SET ms = NULL");
  await send(many(3, "/often", { ms: 100_000 }));
  assert.equal((await totals())["GET /long"], 55_101);
  assert.equal((await totals())["GET /often"], 6 * 55_100);
});

test("a chart of times says no more than the numbers above it", async (t) => {
  const { see, send } = await start(t);
  await send(many(3, "/long", { ms: 600_000 }));
  await send(many(3, "/short", { ms: 0 }));
  const plots = async (id: number) =>
    (await see(`/endpoints/${id}`)).split('class="plots"')[1]!.split("<h3>Failed")[0]!;
  assert.match(await plots(1), /UTC: &gt; 46 s</);
  assert.doesNotMatch(await plots(1), /second/);
  assert.match(await plots(2), /UTC: &lt; 1 ms</);
  // How many came or failed isn't a time.
  const counts = (await see("/endpoints/1")).split("<h3>Failed")[1]!.match(/<title>.*?<\/title>/g)!;
  assert.deepEqual(new Set(counts.map((one) => one.split("UTC: ")[1])), new Set(["not sent</title>", "0</title>", "3</title>"])); // prettier-ignore
});

test("a request that took as long as a card number is still listed", async (t) => {
  const { store, see, send } = await start(t);
  const slow = request("/a");
  slow.startTimeUnixNano = "1000000";
  slow.endTimeUnixNano = `${4222222222222 + 1}000000`;
  await send([slow]);
  const name = "Requests with details";
  assert.match(rowsOf(await see("/endpoints/1"), name)[0]!, /^\w{8} \d+ weeks/);
  // One without a time doesn't break the page either.
  await store.query("UPDATE events SET message = NULL WHERE kind = 'trace'");
  assert.match(rowsOf(await see("/endpoints/1"), name)[0]!, /^\w{8} – /);
});

test("an endpoint without requests has no numbers, and not very good ones", async (t) => {
  const { see, send } = await start(t);
  await send(many(3, "/a", { time: NOW - 30 * HOUR }), {}, NOW - 30 * HOUR);
  const page = await see("/endpoints/1");
  const numbers = page.split('class="numbers wide"')[1]!.split('class="plots"')[0]!;
  assert.match(
    numbers.replace(/<[^>]*>|\s+/g, " "),
    /Slow +– +Typical +– +Failed +– +Requests +0 /,
  );
});

test("a release was first seen when it first came, not in the time that is shown", async (t) => {
  const { see, send } = await start(t);
  // The old one is back after it was last seen 20 days ago.
  const [old, newer] = [NOW - 20 * 24 * HOUR, NOW - 3 * HOUR];
  await send([request("/a", { time: old })], { "service.version": "1.0" }, old);
  await send(many(60, "/a", { ms: 300, time: newer }), { "service.version": "2.0" }, newer);
  await send(many(60, "/a", { ms: 20 }), { "service.version": "1.0" });
  const [first, second] = rowsOf(await see("/endpoints/1"), "Releases") as [string, string];
  assert.match(first, /^2\.0 slower than 1\.0 3 h ago/);
  assert.match(second, /^1\.0 20 d ago/);
});

test("a trace failed when its request did, and says what else failed", async (t) => {
  const { see, send } = await start(t);
  const state = async (status: number, code: number) => {
    const root = { ...request("/a", { ms: 100, status }), status: { code } };
    const inner = { ...root, parentSpanId: root.spanId, kind: 3, status: { code: 2 } };
    const [outer, first] = [
      { ...inner, spanId: newId(16), name: "retry" },
      { ...inner, spanId: newId(16), name: "connect", endTimeUnixNano: `${NOW - 59_990}000000` },
    ];
    await send([root, outer, first]);
    const page = await see(`/traces/${root.traceId}`);
    assert.match(
      page,
      /<strong>2 other spans<\/strong>\s+here\s+failed, such as\s+<a [^>]*><code>connect</,
    );
    return /class="state (\w+)"\s*>(\w+)</.exec(page)?.slice(1).join(" ");
  };
  assert.equal(await state(200, 0), "good Fine");
  assert.equal(await state(404, 2), "good Fine");
  assert.equal(await state(500, 0), "bad Failed");
});

test("nothing is compared with a week that wasn't counted from its start", async (t) => {
  const { store, see, send } = await start(t);
  const at = async (hours: number, count = 60) =>
    send(many(count, "/a", { time: NOW - hours * HOUR }), {}, NOW - hours * HOUR);
  const says = async () => {
    const [list, one] = [await see("/endpoints"), await see("/endpoints/1")];
    assert.equal(/>\s*was /.test(list), /was about/.test(one));
    return /was about/.test(list);
  };
  await at(0);
  await at(168 + 20);
  assert.equal(await says(), false);
  // Other endpoints of the same service show that it was counted, but not those of another one.
  await send([request("/b")], { "service.name": "other" }, NOW - 200 * HOUR);
  assert.equal(await says(), false);
  await send([request("/b")], {}, NOW - 200 * HOUR);
  assert.equal(await says(), true);
  await store.traces.prune(NOW - 190 * HOUR);
  assert.equal(await says(), false);
});

test("the counts say since when they are, if that is later than the time that is shown", async (t) => {
  const { see, send } = await start(t);
  await send([request("/a")], {}, NOW - 3 * HOUR);
  const since = `${new Date(NOW - 3 * HOUR).toISOString().slice(0, 13).replace("T", " ")}:00 UTC`;
  for (const path of ["/endpoints?hours=168", "/endpoints/1?hours=168"])
    assert.ok((await see(path)).replace(/\s+/g, " ").includes(`since ${since}.`), path);
});

test("that no request failed is only said when none did", async (t) => {
  const { store, see, send } = await start(t);
  await send([request("/a")]);
  assert.match(
    await see("/endpoints/1?kept=failed"),
    /None of the counted requests failed in this time/,
  );
  await send([request("/a", { status: 500 })]);
  await store.flush();
  await store.query("DELETE FROM events");
  const page = await see("/endpoints/1?kept=failed");
  assert.match(page, /None are listed here/);
  assert.doesNotMatch(page, /None of the counted/);
});

test("a message with several requests is listed under one that failed", async (t) => {
  const { see, send } = await start(t);
  const trace = newId(32);
  await send([
    request("/long", { trace, ms: 900 }),
    request("/short", { trace, ms: 5, status: 500 }),
    request("/bad", { trace, ms: 9, status: 500 }),
  ]);
  const pages = await Promise.all([1, 2, 3].map((id) => see(`/endpoints/${id}?kept=latest`)));
  const pageOf = (route: string) => pages.find((page) => page.includes(`<h1>GET ${route}</h1>`))!;
  assert.match(rowsOf(pageOf("/bad"), "Requests with details")[0]!, /failed 9 ms/);
  for (const route of ["/long", "/short"])
    assert.match(pageOf(route), /None are listed here[^<]*with another request/);
});

test("which release came first is only said when it is known", async (t) => {
  const came = (release: string, hour: number, deploy?: number): Came => ({
    release,
    hour,
    deploy,
  });
  assert.ok(cameBefore(came("a", 5), came("b", 9)));
  assert.ok(!cameBefore(came("a", 9), came("b", 9)));
  assert.ok(cameBefore(came("b", 9, 9.2 * HOUR), came("a", 9, 9.5 * HOUR)));
  // One deploy says nothing about another release in the same hour.
  assert.ok(!cameBefore(came("b", 9), came("a", 9, 9.5 * HOUR)));
  // A later deploy of one that was counted before isn't its first.
  assert.ok(cameBefore(came("a", 5, 20 * HOUR), came("b", 9, 9.2 * HOUR)));
  for (const name of ["", "other"]) assert.ok(!cameBefore(came(name, 5), came("a", 9)));

  const { store, see, send } = await start(t);
  await send(many(60, "/a", { ms: 20 }), { "service.version": "b" });
  await send(many(60, "/a", { ms: 300 }), { "service.version": "a" });
  assert.doesNotMatch(await see("/endpoints/1"), /(?:slower|faster) than/);
  const deploy = (release: string, time: number) =>
    store.write(() =>
      store.deploy(1, { release, env: "Production", service: "shop", commits: [] }, time),
    );
  await deploy("b", NOW - 20 * 60_000);
  await deploy("a", NOW - 10 * 60_000);
  assert.match(rowsOf(await see("/endpoints/1"), "Releases")[0]!, /^a slower than b/);
});

test("a release is compared with the latest that surely came before it", async (t) => {
  const { store, see, send } = await start(t);
  for (const [release, ms] of [
    ["1.0", 20],
    ["1.1", 20],
    ["1.2", 300],
  ] as const)
    await send(many(60, "/a", { ms }), { "service.version": release });
  // All came in the same hour, and nobody told Hoofbeat about 1.1.
  for (const [release, ago] of [
    ["1.0", 20],
    ["1.2", 10],
  ] as const) {
    const deploy = { release, env: "Production", service: "shop", commits: [] };
    await store.write(() => store.deploy(1, deploy, NOW - ago * 60_000));
  }
  const rows = rowsOf(await see("/endpoints/1"), "Releases");
  assert.match(rows[0]!, /^1\.2 slower than 1\.0/);
  assert.equal(rows.filter((row) => /(?:slower|faster) than/.test(row)).length, 1);
});

test("of a huge trace, the last 10,000 spans are read, and the page says so", async (t) => {
  const { store, see, send } = await start(t);
  // Its number is a multiple of 100, so all of it is kept.
  const trace = "a".repeat(24) + "00000064";
  const add = (count: number) => send(many(count, "/a", { trace, status: 500 }));
  const read = async () => {
    await store.flush();
    const { spans, cut } = await store.trace(trace);
    return [spans.length, cut];
  };
  await add(5000);
  await add(5000);
  assert.deepEqual(await read(), [10_000, undefined]);
  let asked = 0;
  const nameOf = store.projectName.bind(store);
  store.projectName = (id) => {
    asked++;
    return nameOf(id);
  };
  assert.doesNotMatch(await see(`/traces/${trace}`), /reads at once/);
  assert.ok(asked < 10, `${asked} queries for the name of one project`);

  await add(1);
  assert.deepEqual(await read(), [10_000, true]);
  assert.match(await see(`/traces/${trace}`), /more spans than Hoofbeat keeps or reads at once/);
});

test("a trace with several requests failed when one of them did", async (t) => {
  const { store, see, send } = await start(t);
  const trace = newId(32);
  const time = NOW - 50_000;
  await send([request("/a", { trace }), request("/b", { trace, status: 500, time })]);
  const page = await see(`/traces/${trace}`);
  assert.match(page, /class="state bad"\s*>Failed</);
  assert.match(page, /<strong\s*>1 of the\s+2<\/strong\s*>\s+outermost requests here failed/);
  assert.match(page, /<h1>GET and 1 more<\/h1>/);
  assert.doesNotMatch(page, /other span/);

  const fine = newId(32);
  await send([request("/slow", { trace: fine, ms: 9 })]);
  assert.match(await see(`/traces/${fine}`), /class="state good"\s*>Fine</);
  const read = store.trace.bind(store);
  store.trace = async (id) => ({ ...(await read(id)), cut: true });
  assert.match(await see(`/traces/${fine}`), /class="state idle"\s*>Didn&#39;t fail</);
});

test("what is said about a trace is true of a part of it", async (t) => {
  const { see, send } = await start(t);
  const textOf = async (spans: object[]) => {
    await send(spans);
    const { traceId } = spans[0] as { traceId: string };
    const page = (await see(`/traces/${traceId}`))
      .replaceAll("&#39;", "'")
      .split("<h2>Timeline")[0]!;
    return page
      .split("<main")[1]!
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ");
  };
  const caller = { parentSpanId: "f".repeat(16) };
  const called = await textOf([{ ...request("/a", { ms: 6500 }), name: "GET /a", ...caller }]);
  assert.match(called, /For 6\.5 s of 6\.5 s of GET \/a , no span that is here says what ran\./);
  assert.match(called, /Didn't fail That is about GET \/a \. What called it isn't here\./);
  assert.doesNotMatch(called, /itself|Fine/);
  const failed = await textOf([{ ...request("/a", { status: 500 }), ...caller }]);
  assert.match(failed, /Failed That is about GET \. What called it isn't here\./);

  // What isn't a request ran for as long as it says. Without a request, nobody knows how it went.
  const root = request("/a", { ms: 100 });
  const inner = { ...root, parentSpanId: root.spanId, spanId: newId(16), name: "bank", kind: 1 };
  const bank = { ...inner, attributes: [] };
  assert.match(await textOf([root, bank]), /bank ran for 100 ms of 100 ms\..*Fine/);
  const trace = `${"b".repeat(24)}00000064`;
  assert.match(await textOf([{ ...bank, traceId: trace }]), /Not known/);
});

test("a request that failed inside of a page load or a job is what counts", async (t) => {
  const { see, send } = await start(t);
  const stateOf = async (job: object, status: number) => {
    const trace = newId(32);
    const root = {
      ...request("/", { trace, ms: 90 }),
      name: "job",
      kind: 1,
      attributes: [],
      ...job,
    };
    const inner = { ...request("/a", { trace, status }), parentSpanId: root.spanId };
    await send([root, inner]);
    const page = await see(`/traces/${trace}`);
    assert.match(page, /<h1>job<\/h1>/);
    return /class="state \w+"\s*>([^<]*)</.exec(page)![1];
  };
  assert.equal(await stateOf({}, 200), "Fine");
  assert.equal(await stateOf({}, 500), "Failed");
  // The job itself did, for a reason that no request says.
  assert.equal(await stateOf({ status: { code: 2 } }, 200), "Didn&#39;t fail");
});

test("a trace that can't be read now is a page that says so", async (t) => {
  const { store, ask } = await start(t);
  store.trace = async () => {
    throw new StoreError("Too many searches are waiting. Try again soon.");
  };
  const response = await ask(`/traces/${"b".repeat(32)}`);
  assert.equal(response.status, 503);
  assert.match(String(response.headers.get("content-type")), /^text\/html/);
  assert.match(await response.text(), /role="alert"[^]*Too many searches are waiting/);
});

test("a trace and its errors lead to each other", async (t) => {
  const { store, see, send } = await start(t);
  const [trace, other] = ["d".repeat(32), "e".repeat(32)];
  const root = request("/a", { ms: 1000, trace });
  const query = {
    ...request("/a", { ms: 90, trace }),
    parentSpanId: root.spanId,
    kind: 3,
    name: "pg.query",
    attributes: attributesOf({
      "db.system.name": "postgresql",
      "db.query.text": "SELECT a FROM b WHERE c < $1",
      "my.own": "x",
    }),
  };
  await send([root, ...Array.from({ length: 6 }, () => ({ ...query, spanId: newId(16) }))]);
  const event = { time: NOW, kind: "error", message: "it broke", data: {} } as const;
  await store.write(() =>
    store.addEvents(1, [
      { ...event, type: "Mine", trace: trace.toUpperCase() },
      { ...event, type: "Other", trace: other },
      { ...event, type: "Late", trace, time: NOW + 20 * HOUR },
    ]),
  );

  await store.flush();
  // An error at the end of a long job is hours after what its trace began with.
  const at = async (hours: number) =>
    (await store.keptTraces([{ trace, time: NOW + hours * HOUR }]))[0];
  assert.deepEqual([await at(20), await at(30), await at(-3)], [trace, undefined, undefined]);

  const page = await see(`/traces/${trace}`);
  assert.deepEqual(
    rowsOf(page, "Errors").map((row) => row.split(":")[0]),
    ["Mine", "Late"],
  );
  assert.match(page, /<strong>6 spans<\/strong>\s+here ran the same query, 540 ms in\s+total:/);
  assert.match(page, /SELECT a FROM b WHERE c &lt; /);
  assert.match(page, /It had 1 more value that/);
  const link = `href="/traces/${trace}"`;
  assert.ok((await see("/errors/1")).includes(link));
  const { seq } = (
    await store.query("SELECT seq::DOUBLE AS seq FROM events WHERE type = 'Mine'")
  )[0]!;
  assert.ok((await see(`/events/${Number(seq)}`)).includes(link));
  assert.ok(!(await see("/errors/2")).includes("/traces/"), "no link to one that wasn't kept");
});

test("a trace, its logs and the job run in it lead to each other", async (t) => {
  const { store, see, ask, send } = await start(t);
  const [trace, lost] = [newId(32), newId(32)];
  await send([request("/import", { ms: 90, trace })]);
  const log = { kind: "log", level: "info", data: {} } as const;
  // An ID in capitals is the same trace, and only small letters are found by its address.
  const record = { traceId: trace.toUpperCase(), body: { stringValue: "one" } };
  const logs = { resourceLogs: [{ scopeLogs: [{ logRecords: [record] }] }] };
  assert.equal(parseOtlpLogs(logs, NOW)[0]?.trace, trace);
  const { ping } = parsePing("import", { state: "ok", trace: trace.toUpperCase() });
  const isOfSentry = { status: "ok", contexts: { trace: { trace_id: trace } } };
  await store.write(() => {
    store.addEvents(1, [
      { ...log, time: NOW, message: "<b>read</b> 5 rows", trace: trace.toUpperCase() },
      { ...log, time: NOW - 2 * HOUR, message: "too early", trace },
      { ...log, time: NOW, message: "of another", trace: lost },
    ]);
    store.ping(1, ping, NOW - 1000);
    store.ping(1, parsePing("of Sentry", isOfSentry).ping, NOW - 2000);
    store.ping(1, parsePing("without", { trace: "<script>" }).ping, NOW);
    for (let n = 0; n < 120; n++)
      store.addEvents(1, [{ ...log, time: NOW + n, message: `n ${n}`, trace }]);
  });

  const page = await see(`/traces/${trace}`);
  const rows = rowsOf(page, "Events");
  assert.equal(rows.length, 100);
  assert.match(rows[0]!, / finished of Sentry .* The job$/);
  assert.match(rows[1]!, / finished import .* The job$/);
  assert.match(rows[2]!, / info &lt;b&gt;read&lt;\/b&gt; 5 rows/);
  assert.match(page, /There are more\./);
  assert.doesNotMatch(page, /too early|of another|without|Its trace/);

  const answer = (await (await ask(`/api/v1/traces/${trace}`)).json()) as Record<string, any>;
  assert.deepEqual([answer["events"].length, answer["events"][1].type], [100, "import"]);

  const all = rowsOf(await see("/events?text=rows"), "Events");
  assert.match(all[0]!, /Its trace$/);
  assert.doesNotMatch(rowsOf(await see("/events?text=another"), "Events")[0]!, /Its trace/);
  const [run] = await store.runs(store.find(1, "import", "production")!, 1);
  assert.equal(run?.trace, trace);
  assert.ok((await see(`/events/${run?.seq}`)).includes(`href="/traces/${trace}"`));
});

test("the trace of a ping isn't what the job printed, but a stack trace is", async () => {
  const read = (body: string, type: string) => parseBody(Buffer.from(body), type, "state", false);
  const sent = { state: "fail", trace: "a".repeat(32), message: "no" };
  const form = new URLSearchParams(sent).toString();
  for (const [body, type] of [
    [JSON.stringify(sent), "application/json"],
    [form, "application/x-www-form-urlencoded"],
  ] as const)
    assert.deepEqual(await read(body, type), { sent });
  const printed = { state: "fail", trace: "Error: no\n  at pay (pay.js:4:2)" };
  const { output } = await read(JSON.stringify(printed), "application/json");
  assert.deepEqual(output, printed);
});

test("a trace says when it has more errors than are listed, also with merged ones", async (t) => {
  const { store, see, send } = await start(t);
  const trace = "d".repeat(32);
  await send([request("/a", { trace })]);
  const add = (from: number, count: number) => {
    const error = { time: NOW, kind: "error", message: "it broke", trace, data: {} } as const;
    const all = Array.from({ length: count }, (_, n) => ({ ...error, type: `E${from + n}` }));
    return store.write(() => store.addEvents(1, all));
  };
  await add(0, 20);
  await store.write(() => store.merge([1, 2], NOW));
  const page = await see(`/traces/${trace}`);
  assert.equal(rowsOf(page, "Errors").length, 19);
  assert.doesNotMatch(page, /There can be more/);
  await add(20, 1);
  assert.match(await see(`/traces/${trace}`), /There can be more/);
});

test("a number got worse only when it says something", () => {
  const some = { requests: 100, failed: 0, p50: 10, p95: 100, total: 0 };
  const than = (now: Partial<Numbers>, what: "failed" | "p95", before: Partial<Numbers> = {}) =>
    change({ ...some, ...now }, { ...some, ...before }, what);
  assert.equal(than({ p95: 200 }, "p95"), 1);
  assert.equal(than({ p95: 50 }, "p95"), -1);
  // One step of 1.41 can be a tiny change.
  assert.equal(than({ p95: 142 }, "p95"), 0);
  assert.equal(than({ p95: 900, requests: 49 }, "p95"), 0);
  assert.equal(than({ p95: 900 }, "p95", { requests: 49 }), 0);
  assert.equal(than({ failed: 5 }, "failed"), 1);
  assert.equal(than({ failed: 4 }, "failed"), 0);
  assert.equal(than({ failed: 9 }, "failed", { failed: 5 }), 0);
  assert.equal(than({}, "failed", { failed: 5 }), -1);
});

/** A span from this millisecond to that one. */
const span = (
  id: string,
  parent: string | null,
  from: number,
  to: number,
  query?: string,
): TraceSpan => ({
  id,
  parent,
  time: from,
  ms: to - from,
  name: id,
  project: 1,
  env: null,
  service: null,
  release: null,
  attributes: query ? { "db.query.text": query } : {},
});
type Tree = [id: string, inside: Tree[]];
const treeOf = (rows: Row[]): Tree[] => rows.map((row) => [row.span.id, treeOf(row.inside)]);
const everyRow = (rows: Row[]): Row[] => rows.flatMap((row) => [row, ...everyRow(row.inside)]);

test("a timeline nests what is inside of what, whatever is sent", () => {
  const all = timelineOf([
    span("a", null, 0, 100),
    span("b", "a", 10, 60),
    span("b", "a", 10, 60), // Sent twice.
    span("c", "b", 20, 30),
    span("d", "gone", 70, 120),
  ]);
  assert.deepEqual(treeOf(all.rows), [
    ["a", [["b", [["c", []]]]]],
    ["d", []],
  ]);
  assert.deepEqual([all.count, all.lost, all.from, all.to], [4, 1, 0, 120]);
  assert.deepEqual([all.rows[0]!.count, all.rows[0]!.own], [2, 50]);

  const circle = timelineOf([span("a", "c", 0, 9), span("b", "a", 1, 8), span("c", "b", 2, 7)]);
  assert.deepEqual(treeOf(circle.rows), [["a", [["b", [["c", []]]]]]]);
  assert.deepEqual(treeOf(timelineOf([span("a", "a", 0, 9)]).rows), [["a", []]]);
});

test("the time of its own is when nothing inside of a span runs", () => {
  const { rows, busiest } = timelineOf([
    span("a", null, 0, 100),
    span("b", "a", 10, 50),
    span("c", "a", 30, 60), // At the same time as b.
    span("d", "a", 90, 500), // Goes on after a.
  ]);
  assert.equal(rows[0]!.own, 40);
  assert.equal(busiest?.span.id, "d");

  // A middleware that ended at once, but what it started went on, at any depth.
  const web = timelineOf([
    span("request", null, 0, 200),
    span("middleware", "request", 0, 1),
    span("inner", "middleware", 0, 1),
    span("query", "inner", 1, 190),
  ]);
  assert.deepEqual([web.rows[0]!.own, web.busiest?.span.id], [10, "query"]);
});

test("the time of its own is never too much", () => {
  let seed = 7;
  const random = (most: number) => (seed = (seed * 48271) % 2147483647) % most;
  for (let round = 0; round < 200; round++) {
    const spans = Array.from({ length: 12 }, (_, n) => {
      const from = random(100);
      return span(`${n}`, n ? `${random(n)}` : null, from, from + random(60));
    }).sort((a, b) => a.time - b.time);
    const isIn = (one: TraceSpan, id: string): boolean =>
      one.parent === id || spans.some((two) => two.id === one.parent && isIn(two, id));
    for (const { span: outer, own } of everyRow(timelineOf(spans).rows)) {
      const inner = spans.filter((one) => isIn(one, outer.id));
      const idle = Array.from({ length: outer.ms }, (_, n) => outer.time + n).filter((at) =>
        inner.every(({ time, ms }) => at < time || at >= time + ms),
      );
      assert.ok(own >= 0 && own <= idle.length, `${own} of ${idle.length}`);
    }
  }
});

test("queries that ran again and again are found, when they took a while", () => {
  const repeat = (count: number, ms: number, query: string) =>
    Array.from({ length: count }, (_, n) => span(`${query}${n}`, "a", n, n + ms, query));
  const root = span("a", null, 0, 1000);
  const { repeated } = timelineOf([
    root,
    ...repeat(48, 10, "SELECT 1"),
    ...repeat(4, 200, "SELECT 2"),
    ...repeat(10, 1, "SELECT 3"),
  ]);
  assert.deepEqual(
    repeated.map(({ what, times, ms }) => [what, times, ms]),
    [["SELECT 1", 48, 480]],
  );
});

test("only what surely is the same query or operation is told as that", () => {
  const all = (attributes: (n: number) => Record<string, string>, name = "mongodb.find") => {
    const spans = Array.from({ length: 6 }, (_, n) => ({
      ...span(`${n}`, "a", n * 10, n * 10 + 10),
      name,
      attributes: attributes(n),
    }));
    const { repeated } = timelineOf([span("a", null, 0, 100), ...spans]);
    return repeated.map(({ what, isQuery, times }) => [what, isQuery, times]);
  };
  const find = { "db.system": "mongodb", "db.operation": "find" };
  assert.deepEqual(
    all((n) => ({ ...find, "db.mongodb.collection": `c${n}` })),
    [],
  );
  assert.deepEqual(
    all(() => find),
    [],
  );
  assert.deepEqual(
    all(() => ({ "db.system": "postgresql" }), "pg-pool.connect"),
    [],
  );
  const users = { ...find, "db.mongodb.collection": "users" };
  assert.deepEqual(
    all(() => users),
    [["find on users", false, 6]],
  );
  assert.deepEqual(
    all((n) => ({ ...users, "db.namespace": `tenant${n}` })),
    [],
  );
  // All that is kept of one that begins with a comment.
  assert.deepEqual(
    all(() => ({ "db.statement": "…" })),
    [],
  );
  assert.deepEqual(
    all(() => ({ ...users, "db.statement": "…" })),
    [["find on users", false, 6]],
  );
  assert.deepEqual(
    all(() => ({ "db.statement": "SELECT 1" })),
    [["SELECT 1", true, 6]],
  );
});

test("a call that a library and its driver both have a span for is one", () => {
  const users = { "db.operation": "find", "db.mongodb.collection": "users" };
  for (const attributes of [users, { "db.statement": "SELECT 1" }]) {
    const calls = (count: number) =>
      Array.from({ length: count }, (_, n) => [
        { ...span(`library${n}`, "a", n * 10, n * 10 + 10), attributes },
        span(`pool${n}`, `library${n}`, n * 10 + 1, n * 10 + 9),
        { ...span(`driver${n}`, `pool${n}`, n * 10 + 2, n * 10 + 8), attributes },
      ]).flat();
    const root = span("a", null, 0, 100);
    assert.deepEqual(timelineOf([root, ...calls(4)]).repeated, []);
    const [found] = timelineOf([root, ...calls(5)]).repeated;
    assert.deepEqual([found!.times, found!.ms, found!.longest.span.id], [5, 50, "library0"]);
  }

  // However deep it is.
  const chain = Array.from({ length: 20_000 }, (_, n) =>
    span(`c${n}`, n ? `c${n - 1}` : null, n, 40_000 - n, n % 2 ? undefined : "SELECT 1"),
  );
  const started = performance.now();
  assert.deepEqual(timelineOf(chain).repeated, []);
  assert.ok(performance.now() - started < 2000);
});

test("what is said about a trace links only to spans that are shown", async (t) => {
  const { see, send } = await start(t);
  const trace = `${"a".repeat(24)}00000064`;
  const statement = attributesOf({ "db.system": "postgresql", "db.statement": "SELECT short" });
  const query = (ms: number) => ({
    ...request("/a", { trace, ms }),
    kind: 3,
    attributes: statement,
  });
  const fail = (name: string, ms: number, more: object = {}) => ({
    ...request("/a", { trace, ms, status: 500 }),
    name,
    ...more,
  });
  const inside = { parentSpanId: "b".repeat(16), kind: 3, attributes: [], status: { code: 2 } };
  const root = { ...request("/a", { trace, ms: 9 }), spanId: "b".repeat(16) };
  const short = [fail("bad-short", 1), fail("other-short", 1, inside)];
  await send([
    root,
    ...short,
    ...many(2100, "/a", { trace, ms: 5 }),
    ...Array.from({ length: 9 }, () => query(1)),
  ]);
  const said = async () => {
    const page = await see(`/traces/${trace}`);
    for (const [, id] of page.matchAll(/href="#(s[^"]+)"/g))
      assert.ok(page.includes(`id="${id}"`), `${id} isn't shown`);
    return page.split('<ul class="findings">')[1]!.split("</ul>")[0]!;
  };
  const plain = await said();
  for (const name of ["SELECT short", "bad-short", "other-short"]) {
    assert.ok(plain.includes(`<code>${name}</code>`), `${name} is said`);
    assert.ok(!plain.includes(`<code>${name}</code></a>`), `${name} has no link`);
  }

  // One that is shown is named instead.
  await send([fail("bad-long", 8), fail("other-long", 8, inside)]);
  const linked = await said();
  for (const name of ["bad-long", "other-long"])
    assert.ok(linked.includes(`<code>${name}</code></a>`));
});

test("a timeline of many failed spans without parents is quick", () => {
  const failed = Array.from({ length: 100_000 }, (_, n) => ({
    ...span(`f${n}`, null, 0, 1),
    failed: true as const,
  }));
  const started = performance.now();
  assert.equal(timelineOf(failed).outermost.length, 100_000);
  // With a search through all of them for each, it takes many seconds.
  assert.ok(performance.now() - started < 3000);
});

test("a timeline with too much shows the longest, opens a few, and is quick", () => {
  const root = span("root", null, 0, 1e6);
  const flat = Array.from({ length: 20_000 }, (_, n) => span(`f${n}`, "root", n, n + 1 + n / 1e5));
  const started = performance.now();
  const wide = timelineOf([root, ...flat]);
  assert.equal(everyRow(wide.rows).length, 2000);
  assert.deepEqual([wide.shorter, wide.rows[0]!.shorter], [18_001, 18_001]);

  const chain = Array.from({ length: 20_000 }, (_, n) =>
    span(`c${n}`, n ? `c${n - 1}` : null, n, 40_000 - n),
  );
  const deep = timelineOf(chain);
  assert.ok(performance.now() - started < 2000);
  const depthOf = ({ inside }: Row): number => 1 + Math.max(0, ...inside.map(depthOf));
  assert.equal(depthOf(deep.rows[0]!), 41);

  // Many groups: only as many are open as fit, and the way to the busiest.
  const groups = Array.from({ length: 10 }, (_, n) => [
    span(`g${n}`, "root", n * 1000, n * 1000 + 900 - n),
    ...Array.from({ length: 12 }, (__, m) =>
      span(
        `g${n}-${m}`,
        `g${n}`,
        n * 1000 + m * 50,
        n * 1000 + m * 50 + (n === 9 && m === 11 ? 700 : 40),
      ),
    ),
  ]).flat();
  const { rows } = timelineOf([span("root", null, 0, 10_000), ...groups]);
  const open = everyRow(rows).filter(({ isOpen }) => isOpen);
  assert.deepEqual(
    open.map(({ span: { id } }) => id),
    ["root", "g0"],
  );
});

test("no release is blamed for what one that isn't told may have done", async (t) => {
  const [old, now] = [{ release: "1", hour: 5 }, { release: "3", hour: 9 }]; // prettier-ignore
  const before = (hour: number, release = "2", deploys = new Map<string, number>()) =>
    releaseBefore(now, [now, old], new Map([["1", 5], ["3", 9], [release, hour]]), deploys)?.release; // prettier-ignore
  assert.deepEqual([4, 5, 7, 9, 10].map((hour) => before(hour)), ["1", undefined, undefined, undefined, "1"]); // prettier-ignore
  // Nobody knows when those without a name came, and one that is told is in the list.
  assert.deepEqual([before(7, ""), before(7, "other"), before(5, "1")], ["1", "1", "1"]);
  assert.equal(before(9, "2", new Map([["2", 4 * HOUR]])), "1", "its deploy was earlier");

  const { see, send } = await start(t);
  const load = (hours: number, version: string, ms: number) =>
    send(many(60, "/a", { ms }), { "service.version": version }, NOW - hours * HOUR);
  await load(40, "1", 20);
  await load(20, "1", 20);
  await load(0, "3", 300);
  assert.match(await see("/endpoints/1"), /slower than 1</);
  // It had no requests in the time that is shown.
  await load(30, "2", 300);
  assert.doesNotMatch(await see("/endpoints/1"), /slower than/);
});
