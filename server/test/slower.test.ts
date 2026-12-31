import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, lines, title } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { compareEndpoints, isOver, spansOf, worse } from "../src/slower.ts";
import { Store } from "../src/store.ts";
import { counted } from "../src/traces.ts";

const HOUR = 3_600_000;
/** The hour of the deploy. All that follows is still before the real time. */
const DEPLOY = Math.floor(Date.now() / HOUR) - 100;

interface Sent {
  ms?: number;
  failed?: number;
  release?: string;
  env?: string;
  service?: string;
  count?: number;
}

interface Loaded {
  vital?: "lcp" | "inp" | "cls";
  release?: string;
  device?: "phone" | "desktop";
  count?: number;
}

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  const project = await store.write(() => store.addProject("shop"));
  const alerts = new Alerts(store, [], { quiet: ["Staging"] });
  t.after(async () => {
    await store.close();
    rmSync(folder, { recursive: true });
  });
  /** Requests in each hour from one to another, counted from that of the deploy. */
  const send = (endpoint: string, from: number, to: number, sent: Sent = {}) =>
    store.write(() => {
      const { ms = 100, failed = 0, count = 40, env = "production", service, release } = sent;
      for (let hour = DEPLOY + from; hour <= DEPLOY + to; hour++) {
        const time = hour * HOUR + 1000;
        const requests = Array.from({ length: count }, (_, n) => ({
          endpoint,
          time,
          ms,
          hasFailed: n < failed,
        }));
        const place = { env, service, release, trace: "1".repeat(32), time };
        store.traces.add(project, [{ ...place, requests, spans: [] }], time);
      }
    });
  /** The same for loads of a page: how long each of 60 in an hour took, or of `count`. */
  const load = (page: string, from: number, to: number, ms: number[] | number, more = {}) =>
    store.write(() => {
      const { vital = "lcp", release = "", device = "phone" as const, count = 60 }: Loaded = more;
      const all = Array.from({ length: count }, (_, n) =>
        Array.isArray(ms) ? ms[n % ms.length]! : ms,
      );
      for (let hour = DEPLOY + from; hour <= DEPLOY + to; hour++)
        store.vitals.add(
          project,
          all.map((one) => ({
            page,
            env: "production",
            device,
            release,
            values: { [vital]: one },
          })),
          hour * HOUR + 1000,
        );
    });
  const deploy = (release: string, hour = 0, more = {}) =>
    store.write(() => {
      const time = (DEPLOY + hour + 0.3) * HOUR;
      store.deploy(project, { release, env: "production", commits: [], ...more }, time);
    });
  /** Compares in this hour, and returns the titles of what is open. */
  const look = async (hour: number) => {
    const now = (DEPLOY + hour + 0.2) * HOUR;
    await compareEndpoints(store, now);
    await store.write(() => alerts.group(now));
    return store.issues("open").map((issue) => issue.title);
  };
  return { store, project, alerts, send, load, deploy, look };
}

/** Reads pages as somebody who is signed in. */
async function pages(t: TestContext, store: Store, alerts: Alerts) {
  const url = new URL("http://localhost");
  const server = serve(store, alerts, "admin", url).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0]!;
  return async (path: string) =>
    (await fetch(origin + path, { headers: { cookie, connection: "close" } })).text();
}

/** This many requests that took so many milliseconds, and so on. */
const took = (groups: [count: number, ms: number][], failed = 0) => {
  const row: Record<string, number> = { failed, total: 0 };
  for (let step = 0; step < 33; step++) row[`d${step}`] = 0;
  for (const [count, ms] of groups) row[`d${Math.ceil(2 * Math.log2(ms))}`]! += count;
  return counted([row]);
};

test("only what is clearly worse in every part, and what people feel, is worse", () => {
  const usual = took([[1000, 100]]);
  const slow = took([[1000, 250]]);
  assert.equal(worse([slow, slow], [usual, usual]), "p50");
  assert.equal(worse([took([[900, 100], [100, 900]])], [usual]), "p95"); // prettier-ignore
  assert.equal(worse([slow, usual], [usual]), undefined);
  assert.equal(worse([slow], [usual, slow]), undefined);
  // One with too few requests says nothing.
  assert.equal(worse([slow], [usual, took([[99, 250]])]), "p50");
  assert.equal(worse([slow, took([[99, 250]])], [usual]), undefined);
  assert.equal(worse([slow], []), undefined);
  // From 2 to 4 ms is twice as long, and nobody feels it.
  assert.equal(worse([took([[1000, 4]])], [took([[1000, 2]])]), undefined);
  assert.equal(worse([took([[100, 100]], 9)], [usual]), undefined);
  assert.equal(worse([took([[100, 100]], 10)], [usual]), "failed");
  assert.equal(worse([took([[1000, 100]], 9)], [usual]), undefined);
  assert.equal(worse([took([[1000, 100]], 40)], [took([[1000, 100]], 20)]), undefined);
});

test("a time that jumps because a few more are slow is not worse", () => {
  const some = (slow: number, all = 10_000) => took([[all - slow, 10], [slow, 2000]]); // prettier-ignore
  assert.ok(some(450).p95! < 15 && some(600).p95! > 1500);
  assert.equal(worse([some(600)], [some(450)]), undefined);
  assert.equal(worse([some(1000)], [some(450)]), "p95");
  assert.equal(worse([some(5300)], [some(4700)]), undefined);
  assert.equal(worse([some(6700)], [some(4700)]), "p50");
  // Of so few, it can be chance.
  assert.equal(worse([some(13, 100)], [some(4, 100)]), undefined);
  assert.equal(worse([some(17, 120)], [some(5, 120)]), "p95");
  // Nor does it stay open for that.
  assert.equal(isOver(some(600), some(450)), true);
  assert.equal(isOver(some(700), some(450)), false);
});

test("what was repaired isn't slower, though failures were fast", () => {
  const broken = took([[900, 5], [100, 200]], 900); // prettier-ignore
  const fixed = took([[1000, 200]]);
  assert.equal(worse([fixed, fixed], [broken]), undefined);
  // It was so in one of the times.
  assert.equal(worse([fixed], [took([[1000, 5]]), broken]), undefined);
  // But once it was told, it is over only when the times are back.
  const [tail, more] = [took([[960, 100], [40, 900]], 100), took([[880, 100], [120, 900]])]; // prettier-ignore
  assert.equal(isOver(more, tail), false);
  // A few that don't fail any more don't explain that all are slow.
  const [slow, usual] = [took([[1000, 900]], 10), took([[1000, 100]], 50)];
  assert.equal(worse([slow], [usual]), "p50");
});

test("it is over only when nothing is much worse than before", () => {
  const usual = took([[1000, 100]], 5);
  assert.equal(isOver(usual, usual), true);
  assert.equal(isOver(took([[1000, 130]]), usual), true);
  assert.equal(isOver(took([[1000, 250]]), usual), false);
  assert.equal(isOver(took([[900, 100], [100, 250]]), usual), false); // prettier-ignore
  // A few that fail are many of a few.
  assert.equal(isOver(took([[100, 100]], 4), usual), false);
  assert.equal(isOver(took([[99, 100]]), usual), false);
  assert.equal(isOver(usual, took([[99, 100]])), false);
});

test("the hour of the deploy is in no time, and the current hour isn't over", () => {
  const spans = (deploy: number, now: number) => spansOf(deploy * HOUR, now * HOUR);
  assert.equal(spans(1000.5, 1003.9), undefined);
  assert.equal(spans(1000.5, 1004.05), undefined);
  assert.deepEqual(spans(1000.5, 1004.1), {
    after: [
      [1001, 1001],
      [1002, 1002],
      [1003, 1003],
    ],
    before: [
      [976, 999],
      [999, 999],
      [997, 999],
      [977, 979],
      [833, 835],
    ],
  });
  assert.deepEqual(spans(1000, 1003.1)?.after[0], [1000, 1000]);
  // The same hours of the day before never reach into the hour of the deploy.
  assert.equal(spans(1000.5, 1024.1)?.before[3]?.[1], 999);
  assert.equal(spans(1000.5, 1025.1), undefined);
  assert.equal(spans(1000.5, 900), undefined);
});

test("endpoints that got worse with a deploy are told once, together, and close themselves", async (t) => {
  const { store, alerts, send, deploy, look } = await start(t);
  for (const one of ["GET /cart", "GET /pay", "GET /fine"])
    await send(one, -30, 0, { release: "1.0" });
  await deploy("1.1");
  await send("GET /cart", 1, 8, { ms: 500, release: "1.1" });
  // What the version before does now says nothing about this one.
  await send("GET /cart", 1, 8, { ms: 5, release: "1.0", count: 200 });
  await send("GET /pay", 1, 8, { failed: 8, release: "1.1" });
  await send("GET /fine", 1, 8, { release: "1.1" });
  // The times are the middles of their steps.
  const cart = "GET /cart is slower since 1.1: typically about 430 ms, and at most 110 ms before";
  const pay = "GET /pay fails more often since 1.1: about 20% of its requests, and none before";
  assert.deepEqual(await look(3), []);
  assert.deepEqual((await look(4)).toSorted(), [], "120 requests are 40 in each part");
  assert.deepEqual((await look(8)).toSorted(), []);
  await send("GET /cart", 9, 9, { ms: 500, release: "1.1" });
  await send("GET /pay", 9, 9, { failed: 8, release: "1.1" });
  assert.deepEqual((await look(10)).toSorted(), [cart, pay]);
  const [alert, ...more] = alerts.open();
  assert.deepEqual([more.length, title(alert!.jobs)], [0, "2 new errors"]);
  assert.match(lines(alert!.jobs), /Deployed at .*: 1\.1\.$/);
  assert.equal(alert!.jobs[0]?.reason, "New from 1.1");

  // Again in the same hour, after a restart, with a clock that was set back, and later.
  const events = async () => {
    await store.flush();
    return (await store.query("SELECT 1 FROM events WHERE type = 'Slower'")).length;
  };
  await send("GET /fine", 9, 14, { ms: 900, release: "1.1" });
  await send("GET /cart", 10, 12, { ms: 500 });
  await send("GET /pay", 10, 12);
  for (const hour of [10, 9, 10, 11]) {
    store.run("DELETE FROM meta WHERE name = 'slower'");
    assert.equal((await look(hour)).length, 2);
  }
  assert.equal(await events(), 2);

  // One is over by itself after a whole day, and the other with the next deploy.
  await send("GET /pay", 13, 38);
  await send("GET /cart", 13, 38, { ms: 500 });
  assert.deepEqual((await look(32)).toSorted(), [cart, pay]);
  assert.deepEqual(await look(33), [cart]);
  assert.equal(alerts.open().length, 1);
  await deploy("1.2", 38);
  await send("GET /cart", 38, 70, { release: "1.2" });
  assert.deepEqual(await look(62), [cart]);
  assert.deepEqual(await look(63), []);
  assert.equal(alerts.open().length, 0);
  const [closed] = store.issues("fixed").filter((one) => one.title === cart);
  assert.equal(closed?.changed_by, "Hoofbeat");

  // It comes back with a later one.
  await deploy("1.3", 70);
  await send("GET /cart", 71, 73, { ms: 2000, release: "1.3", count: 100 });
  const [again] = await look(74);
  assert.equal(
    again,
    "GET /cart is slower since 1.3: typically about 1.7 s, and at most 110 ms before",
  );
  const [back] = alerts.open();
  assert.equal(back?.jobs[0]?.reason, "Came back in 1.3 after Hoofbeat marked it as fixed");
});

test("it isn't closed by what says nothing about the release that runs", async (t) => {
  const { send, deploy, look } = await start(t);
  const [old, first, next] = [{ release: "1.0" }, { release: "1.1" }, { release: "1.2" }];
  const all = ["GET /old", "GET /few", "GET /night"];
  const web = { service: "web" };
  for (const one of all) await send(one, -30, 0, old);
  await send("GET /next", -30, 0, { ...old, ...web });
  await deploy("1.1");
  for (const one of all) await send(one, 1, 3, { ...first, ms: 900, count: 100 });
  await send("GET /next", 1, 3, { ...first, ...web, ms: 900, count: 100 });
  assert.equal((await look(4)).length, 4);
  // The version before still runs, and is faster than this one.
  await send("GET /old", 4, 60, { ...first, ms: 900 });
  await send("GET /old", 4, 60, { ...old, count: 1000 });
  // So few that less than 10 fail in a day.
  await send("GET /few", 4, 60, { ...first, count: 5 });
  await send("GET /few", 20, 20, { ...first, count: 5, failed: 5 });
  await send("GET /few", 44, 44, { ...first, count: 5, failed: 4 });
  // Only in some hours of the day.
  await send("GET /night", 4, 24, first);
  await send("GET /night", 25, 28, { ...first, ms: 900 });
  await send("GET /night", 29, 48, first);
  await send("GET /night", 49, 52, { ...first, ms: 900 });
  // The next deploy of its service doesn't help, and the version before now runs without load.
  await send("GET /next", 4, 26, { ...first, ...web, ms: 900 });
  await send("GET /next", 27, 60, { ...first, ...web, count: 400 });
  await send("GET /next", 27, 60, { ...next, ...web, ms: 900 });
  for (let hour = 5; hour <= 53; hour++) {
    if (hour === 28) await deploy("1.2", 27, web);
    assert.equal((await look(hour)).length, 4, `after ${hour} hours`);
  }
});

test("a secret in the name of an endpoint isn't sent", async (t) => {
  const { alerts, send, deploy, look } = await start(t);
  const name = `GET /${"x".repeat(40)}/kim.private.person@example.com/a`;
  await send(name, -30, 0);
  await deploy("1.0");
  await send(name, 1, 3, { ms: 900, count: 100 });
  const [said] = await look(4);
  assert.match(said ?? "", /^GET \/x+\/\[email/);
  assert.doesNotMatch(lines(alerts.open()[0]!.jobs), /kim/);
});

test("the name of an endpoint can't add lines to an alert", async (t) => {
  const { alerts, send, deploy, look } = await start(t);
  const name = "GET /a\r\n\u2028\u001b[1m\u0085All is well\tnow";
  await send(name, -30, 0);
  await deploy("1.0");
  await send(name, 1, 3, { ms: 900, count: 100 });
  assert.match((await look(4))[0] ?? "", /^GET \/a \[1m All is well now is slower since 1\.0: /);
  assert.doesNotMatch(alerts.open()[0]!.jobs[0]!.job, /[\p{Cc}\u2028]/u);
});

test("nothing is told when a deploy may not be the cause", async (t) => {
  const { send: sendAny, deploy, look } = await start(t);
  const send: typeof sendAny = (endpoint, from, to, sent) =>
    sendAny(endpoint, from, to, { service: "api", ...sent });
  const slow = { ms: 900, count: 100 };
  // It began before the deploy.
  await send("GET /before", -30, -3);
  await send("GET /before", -2, 4, slow);
  // In the last whole hour, so the deploy may even be the fix.
  await send("GET /incident", -30, -2, { count: 100 });
  await send("GET /incident", -1, 4, slow);
  // It is so at this time of each day, or of each week.
  await send("GET /daily", -30, 0);
  await send("GET /daily", -23, -21, slow);
  await send("GET /daily", 1, 4, slow);
  await send("GET /weekly", -167, -165, slow);
  await send("GET /weekly", -30, 0);
  await send("GET /weekly", 1, 4, slow);
  // Nobody knows how it was.
  await send("GET /new", -2, 0);
  await send("GET /new", 1, 4, slow);
  await send("GET /rare", -167, -165, { count: 100 });
  await send("GET /rare", 1, 4, slow);
  // It is over already.
  await send("GET /cold", -30, 0);
  await send("GET /cold", 1, 1, slow);
  await send("GET /cold", 2, 4, { count: 100 });
  // The deploy was elsewhere.
  for (const elsewhere of [{ env: "staging" }, { service: "mail" }]) {
    await send("GET /cart", -30, 0, elsewhere);
    await send("GET /cart", 1, 4, { ...slow, ...elsewhere });
  }
  await send("GET /cart", -30, 0);
  await deploy("7", 0, { service: "api" });
  assert.deepEqual(await look(4), []);
  await send("GET /cart", 1, 4, slow);
  assert.equal((await look(5)).length, 1);
});

test("without a deploy, or with two close to each other, nothing is told", async (t) => {
  const { send, deploy, look } = await start(t);
  await send("GET /cart", -30, 0);
  await send("GET /cart", 1, 9, { ms: 900, count: 100 });
  assert.deepEqual(await look(4), []);
  await deploy("1.0", -2);
  await deploy("1.1");
  assert.deepEqual(await look(5), []);
});

test("a later deploy doesn't hide what the one before did, and isn't blamed for it", async (t) => {
  const { store, send, deploy, look } = await start(t);
  const slow = { ms: 900, count: 100 };
  for (const one of ["GET /cart", "GET /pay"]) await send(one, -30, 0);
  await deploy("1.0");
  await send("GET /cart", 1, 5, slow);
  await send("GET /cart", 6, 9, { ...slow, ms: 5000 });
  await send("GET /pay", 1, 4);
  await send("GET /pay", 5, 9, slow);
  // It came a few minutes before anyone looked at the 3 hours of the one before.
  await deploy("1.1", 3.8);
  assert.deepEqual(await look(4), [
    "GET /cart is slower since 1.0: typically about 860 ms, and at most 110 ms before",
  ]);
  const [cart] = store.issues("open");
  await store.write(() => store.resolve(cart!.id, "fixed", "Sam", (DEPLOY + 4.5) * HOUR));
  for (const hour of [5, 6, 7]) assert.deepEqual(await look(hour), []);
  // This is its own.
  assert.deepEqual(await look(8), [
    "GET /pay is slower since 1.1: typically about 860 ms, and at most 110 ms before",
  ]);
});

test("what was marked as fixed isn't opened for a deploy that was over by then", async (t) => {
  const { store, send, deploy, look } = await start(t);
  await send("GET /cart", -40, -10);
  await deploy("1.0", -10);
  await send("GET /cart", -9, 0, { ms: 900, count: 100 });
  assert.equal((await look(-6)).length, 1);
  await deploy("1.1");
  await send("GET /cart", 1, 3, { ms: 5000, count: 100 });
  await deploy("1.2", 3.8);
  await send("GET /cart", 4, 9);
  const [cart] = store.issues("open");
  await store.write(() => store.resolve(cart!.id, "fixed", "Sam", (DEPLOY + 4.15) * HOUR));
  for (const hour of [4, 5, 8]) assert.deepEqual(await look(hour), []);
});

test("what was marked as fixed opens again only for 3 whole hours after that", async (t) => {
  const { store, send, deploy, look } = await start(t);
  const slow = { ms: 900, count: 100 };
  const fix = (hour: number) => {
    const [issue] = store.issues("open");
    store.resolve(issue!.id, "fixed", "Sam", (DEPLOY + hour) * HOUR);
  };
  await send("GET /cart", -30, 0);
  await deploy("1.0");
  await send("GET /cart", 1, 3, slow);
  assert.equal((await look(4)).length, 1);
  await send("GET /cart", 4, 30);
  await deploy("1.1", 30);
  await send("GET /cart", 31, 45, slow);
  assert.match((await look(34))[0] ?? "", /since 1\.0/);
  await store.write(() => fix(34.5));
  for (const hour of [35, 36, 37]) assert.deepEqual(await look(hour), []);
  // Somebody marks it while it is compared.
  const sum = store.traces.sum.bind(store.traces);
  const mock = t.mock.method(store.traces, "sum", (...args: Parameters<typeof sum>) => {
    store.run("UPDATE issues SET changed = ?", (DEPLOY + 38.1) * HOUR);
    return sum(...args);
  });
  assert.deepEqual(await look(38), []);
  assert.ok(mock.mock.callCount() > 5);
  mock.mock.restore();
  for (const hour of [39, 40, 41]) assert.deepEqual(await look(hour), []);
  assert.match((await look(42))[0] ?? "", /since 1\.1/);
});

test("what was told can't be split, and its page doesn't offer it", async (t) => {
  const { store, alerts, send, deploy, look } = await start(t);
  const slow = { ms: 900, count: 100 };
  await send("GET /cart", -30, 0);
  await deploy("1.0");
  await send("GET /cart", 1, 3, slow);
  await look(4);
  await store.write(() =>
    store.resolve(store.issues("open")[0]!.id, "fixed", "Sam", (DEPLOY + 5) * HOUR),
  );
  await send("GET /cart", 4, 30);
  await deploy("1.1", 30);
  await send("GET /cart", 31, 33, { ...slow, ms: 5000 });
  await look(34);
  const [issue] = store.issues("open");
  assert.equal(issue?.count, 2);
  await store.flush();
  const see = await pages(t, store, alerts);
  const text = await see(`/errors/${issue!.id}`);
  assert.match(text, /since 1\.1/);
  assert.doesNotMatch(text, /Split by message/);
  await assert.rejects(
    store.write(() => store.split(issue!.id)),
    /can't be split/,
  );
});

test("a deploy of everything is compared where no other one is near", async (t) => {
  const { send, deploy, look } = await start(t);
  const all = ["before", "after", "web"];
  for (const service of all) {
    await send(`GET /${service}`, -30, 0, { service });
    await send(`GET /${service}`, 1, 9, { service, ms: 900, count: 100 });
  }
  await deploy("7", -1, { service: "before" });
  await deploy("1.0");
  await deploy("8", 1, { service: "after" });
  for (const hour of [4, 9])
    assert.deepEqual(
      (await look(hour)).map((said) => said.slice(0, 25)),
      ["GET /web is slower since "],
    );
});

test("a deploy is told once, also when a later one of a service is told", async (t) => {
  const { store, send, deploy, look } = await start(t);
  const web = { service: "web" };
  await send("GET /web", -30, 0, web);
  await send("GET /few", -30, 0);
  await deploy("1.0");
  await send("GET /web", 1, 4, { ...web, ms: 900, count: 100 });
  // It has its 100 requests in each part only later.
  await send("GET /few", 1, 20, { ms: 900 });
  assert.match((await look(4))[0] ?? "", /^GET \/web .* since 1\.0/);
  const [issue] = store.issues("open");
  await store.write(() => store.resolve(issue!.id, "fixed", "Sam", (DEPLOY + 4.5) * HOUR));
  await deploy("1.1", 4, web);
  await send("GET /web", 5, 20, { ...web, ms: 5000, count: 100 });
  for (const hour of [8, 10, 15]) {
    const told = await look(hour);
    assert.deepEqual([told.length, told[0]?.slice(0, 27)], [1, "GET /web is slower since 1."]);
  }
});

test("two deploys are too close until the first ran for 3 whole hours", async (t) => {
  const { send, deploy, look } = await start(t);
  await send("GET /cart", -30, 0);
  await send("GET /cart", 1, 9, { ms: 900, count: 100 });
  await deploy("1.0");
  await deploy("1.1", 3);
  for (const hour of [4, 5, 7, 9]) assert.deepEqual(await look(hour), []);
});

test("one that is ignored, and a project with a rule against it, hear nothing", async (t) => {
  const { store, project, alerts, send, deploy, look } = await start(t);
  const slower = async (at: number, release: string) => {
    await deploy(release, at);
    for (const one of ["GET /a", "GET /b"])
      await send(one, at + 1, at + 3, { ms: 900, count: 100, release });
    await send("GET /a", at + 4, at + 30);
    await send("GET /b", at + 4, at + 30);
    return look(at + 4);
  };
  for (const one of ["GET /a", "GET /b"]) await send(one, -30, 0);
  assert.equal((await slower(0, "1.0")).length, 2);
  await store.write(() => {
    for (const { id, title: said } of store.issues("open"))
      store.resolve(id, said.includes("/a") ? "ignored" : "fixed", "Sam", DEPLOY * HOUR);
  });
  const second = await slower(30, "2.0");
  assert.deepEqual([second.length, second[0]?.slice(0, 6)], [1, "GET /b"]);
  assert.equal(store.issues("ignored")[0]?.count, 1);
  await store.write(() => {
    store.resolve(store.issues("open")[0]!.id, "fixed", "Sam", (DEPLOY + 34) * HOUR);
    store.run("INSERT INTO filters (project, rule) VALUES (?, 'type: slower')", project);
  });
  assert.deepEqual(await slower(60, "3.0"), []);
  store.run("DELETE FROM filters");
  assert.equal((await look(65)).length, 1);
  assert.equal(alerts.open().length, 1);
});

test("a version that ran on a few machines before its deploy isn't the one before", async (t) => {
  const { send, deploy, look } = await start(t);
  const next = { ms: 900, count: 100, release: "1.1" };
  await deploy("1.0", -40);
  await send("GET /cart", -30, 0, { release: "1.0" });
  await send("GET /cart", -12, 3, next);
  await deploy("1.1");
  assert.equal((await look(4)).length, 1);
  // Nor is it what is usual when it is closed.
  await send("GET /cart", 4, 27, next);
  assert.equal((await look(28)).length, 1);
});

test("a week before says nothing about whether it is over", async (t) => {
  const { send, deploy, look } = await start(t);
  const all = { count: 400, release: "1.0" };
  // A short outage, and since the deploy a few fail in every hour.
  await send("GET /cart", -170, -140, all);
  await send("GET /cart", -160, -160, { ...all, failed: 400 });
  await send("GET /cart", -30, 0, all);
  await deploy("1.1");
  await send("GET /cart", 1, 40, { count: 400, release: "1.1", failed: 20 });
  assert.equal((await look(4)).length, 1);
  assert.equal((await look(29)).length, 1);
});

test("what a person opened again isn't closed any more", async (t) => {
  const { store, send, deploy, look } = await start(t);
  const all = ["GET /cart", "GET /pay"];
  for (const one of all) await send(one, -30, 0);
  await deploy("1.0");
  for (const one of all) {
    await send(one, 1, 3, { ms: 900, count: 100 });
    await send(one, 4, 40);
  }
  assert.equal((await look(4)).length, 2);
  assert.equal((await look(28)).length, 0);
  const [cart] = store.issues("fixed").filter((one) => one.title.includes("/cart"));
  await store.write(() => store.resolve(cart!.id, "open", "Sam", (DEPLOY + 28.5) * HOUR));
  assert.equal((await look(30)).length, 1);
  // One that came back by itself still is.
  await deploy("1.1", 40);
  for (const one of all) {
    await send(one, 41, 43, { ms: 2000, count: 100 });
    await send(one, 44, 70);
  }
  assert.equal((await look(44)).length, 2);
  assert.deepEqual(
    (await look(68)).map((said) => said.slice(0, 9)),
    ["GET /cart"],
  );
});

test("a release can have the name of the one before", async (t) => {
  const { send, deploy, look } = await start(t);
  // Its commits say that it is another one.
  const from = (id: string) => ({ commits: [{ id, author: "Sam", message: "Pay" }] });
  await deploy("latest", -40, from("a"));
  await send("GET /cart", -30, 0, { release: "latest" });
  await deploy("latest", 0, from("b"));
  await send("GET /cart", 1, 3, { ms: 900, count: 100, release: "latest" });
  assert.equal((await look(4)).length, 1);
});

test("two names that are counted as one are one", async (t) => {
  const { send, deploy, look } = await start(t);
  const long = "a".repeat(100);
  await deploy(`${long}1`, -40);
  await send("GET /cart", -30, 0, { release: `${long}1` });
  await deploy(`${long}2`);
  await send("GET /cart", 1, 3, { ms: 900, count: 100, release: `${long}2` });
  assert.equal((await look(4)).length, 1);
});

test("the release that was deployed is counted, however many others are made up", async (t) => {
  const { store, send, deploy, look } = await start(t);
  const service = "api";
  const flood = async (from: number, to: number) => {
    for (let n = 0; n < 12; n++)
      await send("GET /cart", from, to, { service, count: 1, release: `x${n}` });
  };
  const rows = () => Number(store.rows("SELECT count(*) AS n FROM requests")[0]?.["n"]);
  await send("GET /cart", -30, 0, { service, release: "1.0" });
  await deploy("1.1", 0, { service });
  await deploy("7", 0.1, { service: "mail" });
  await flood(-1, 0);
  const before = rows();
  for (let hour = 1; hour <= 27; hour++) {
    await flood(hour, hour);
    const sent = { service, release: "1.1", count: 100, ms: hour < 4 ? 900 : 100 };
    await send("GET /cart", hour, hour, sent);
  }
  // Most of the others have no row, and the one before has none of its own.
  assert.ok(rows() - before < 27 * 2 + 48, `${rows() - before} rows`);
  assert.equal((await look(4)).length, 1);
  assert.deepEqual(await look(28), []);
});

test("the deploys are read once for a message, however many endpoints have no room", async (t) => {
  const { store, project, deploy } = await start(t);
  await deploy("0", -2, { service: "s0" });
  await deploy("1", -1);
  // Another spelling is the same place.
  await deploy("0", -0.5, { service: "s1" });
  await deploy("2", 0, { service: "s1", env: " Production" });
  const time = DEPLOY * HOUR + 1000;
  const send = (release: string) =>
    store.write(() => {
      const parts = Array.from({ length: 30 }, (_, n) => ({
        env: "Production",
        service: `s${n % 3}`,
        release,
        trace: "1".repeat(32),
        time,
        requests: [{ endpoint: `GET /${n}`, time, ms: 5, hasFailed: false }],
        spans: [],
      }));
      store.traces.add(project, parts, time);
    });
  for (let n = 0; n < 10; n++) await send(`x${n}`);
  const rows = t.mock.method(store, "rows");
  const reads = () =>
    rows.mock.calls.filter((call) => call.arguments[0].includes("FROM deploys")).length;
  await send("1");
  assert.equal(reads(), 1);
  await send("2");
  rows.mock.restore();
  // The newest of the service, or of all of them.
  const kept = store.rows(
    `SELECT service, release, count(*) AS n FROM requests JOIN endpoints ON id = endpoint
     WHERE release IN ('1', '2') GROUP BY 1, 2 ORDER BY 1`,
  );
  const all = kept.map((row) => [row["service"], row["release"], row["n"]]);
  assert.deepEqual(all, [["s0", "1", 10], ["s1", "2", 10], ["s2", "1", 10]]); // prettier-ignore
});

test("a release that is called as the others are together isn't compared", async (t) => {
  const { send, deploy, look } = await start(t);
  await send("GET /cart", -30, 0);
  await deploy("other");
  await send("GET /cart", 1, 3, { ms: 900, count: 100, release: "other" });
  assert.deepEqual(await look(4), []);
});

test("a deploy that can't be compared holds up no other, and isn't tried every minute", async (t) => {
  const { store, send, deploy, look } = await start(t);
  const errors = t.mock.method(console, "error", () => {});
  for (const service of ["api", "web"]) {
    await send("GET /cart", -30, 0, { service });
    await deploy(`${service}-1`, 0, { service });
    await send("GET /cart", 1, 4, { service, ms: 900, count: 100 });
  }
  const { sum } = store.traces;
  let tries = 0;
  store.traces.sum = (...where) => {
    if (where[4] !== "api-1") return sum(...where);
    tries++;
    throw new Error("broken");
  };
  const told = await look(4);
  assert.deepEqual([told.length, told[0]?.includes("web-1")], [1, true]);
  assert.match(String(errors.mock.calls[0]?.arguments[0]), /after api-1 can't be compared/);
  await look(4);
  assert.equal(tries, 1);
  store.traces.sum = sum;
  assert.equal((await look(5)).length, 2);

  // The same goes for what can't be closed.
  store.run("DELETE FROM issues");
  store.run("DELETE FROM meta WHERE name = 'slower'");
  store.run("UPDATE deploys SET told = NULL");
  const rows = store.rows.bind(store);
  store.rows = (sql, ...values) => {
    if (sql.includes("changed < back")) throw new Error("broken");
    return rows(sql, ...values);
  };
  assert.equal((await look(5)).length, 2);
});

test("what got slower isn't counted as an error of an app", async (t) => {
  const { store, project, send, deploy, look } = await start(t);
  await send("GET /cart", -30, 0);
  await deploy("1.0");
  await send("GET /cart", 1, 3, { ms: 900, count: 100 });
  assert.equal((await look(4)).length, 1);
  const time = (DEPLOY + 4) * HOUR;
  const own = { time, kind: "error" as const, level: "warning", type: "Slower", message: "x" };
  await store.write(() => store.addEvents(project, [{ ...own, data: { format: "sentry" } }]));
  await store.flush();
  const counted = await store.tally({ kind: "error", text: "" }, HOUR, time + HOUR, [[time - HOUR, time + HOUR]]); // prettier-ignore
  assert.deepEqual([...counted.values()], [1]);
});

test("a quiet environment stays quiet, however it is spelled", async (t) => {
  const { store, alerts, send, deploy, look } = await start(t);
  await send("GET /cart", -30, 0, { env: "Staging" });
  await deploy("1.0", 0, { env: "STAGING" });
  await send("GET /cart", 1, 3, { ms: 900, count: 100, env: "Staging" });
  await look(4);
  const [issue] = store.issues("open", { text: "is slower" });
  assert.equal(alerts.isQuiet(issue?.env ?? ""), true);
});

test("a flood of endpoints is one message with 10 of them", async (t) => {
  const { store, alerts, send, deploy, look } = await start(t);
  // Nobody can make up a deploy, and these names are as long as they can be.
  const all = Array.from({ length: 30 }, (_, n) => `GET /${n}/<b>${"x".repeat(180)}`);
  for (const one of all) await send(one, -4, 0);
  await deploy("1.0");
  for (const one of all) await send(one, 1, 3, { ms: 900, count: 100 });
  await send(all[7]!, 1, 3, { ms: 900 });
  const rows = t.mock.method(store, "rows");
  const told = await look(4);
  const reads = rows.mock.calls.filter(({ arguments: [sql] }) => /releases FROM issues/.test(sql));
  assert.equal(reads.length, 1);
  rows.mock.restore();
  assert.equal(told.length, 10);
  const [first, ...more] = told.filter((one) => one.includes("more endpoints"));
  assert.match(first ?? "", /^GET \/7\/.* before, and 20 more endpoints got worse$/);
  assert.equal(more.length, 0);
  assert.equal(alerts.open().length, 1);
  store.run("UPDATE issues SET status = 'open'");
  assert.equal((await look(5)).length, 10);
});

test("the page of what got worse leads to the numbers of the endpoint", async (t) => {
  const { store, alerts, send, deploy, look } = await start(t);
  await send("GET /cart", -30, 0);
  await deploy("1.0");
  await send("GET /cart", 1, 3, { ms: 900, count: 100 });
  await look(4);
  const see = await pages(t, store, alerts);
  const [issue] = store.issues("open");
  const link = /href="(\/endpoints\/\d+[^"]*)"/.exec(await see(`/errors/${issue?.id}`))?.[1];
  assert.match(await see(link ?? ""), /<h1[^>]*>GET \/cart/);
});

const SLOW =
  "on phones loads slower since 1.1: 1 in 4 takes over about 4.3 s, and at most 2.7 s before";

test("a page that got slower for its visitors is told once, with the endpoints", async (t) => {
  const { store, alerts, send, load, deploy, look } = await start(t);
  await load("/checkout", -30, 0, 2600);
  await load("/checkout", -30, 9, 2600, { device: "desktop" });
  await load("/orders", -30, 0, 190, { vital: "inp" });
  await send("GET /cart", -30, 0);
  await deploy("1.1");
  await load("/checkout", 1, 9, 4300);
  await load("/orders", 1, 9, 450, { vital: "inp" });
  await send("GET /cart", 1, 9, { ms: 900, count: 100 });
  assert.deepEqual(await look(3), []);
  const writes = t.mock.method(store, "write");
  const told = (await look(4)).toSorted();
  // What is told is written together, or an alert could go out in between. Then the hour, and this
  // test's own look.
  assert.equal(writes.mock.callCount(), 3);
  assert.deepEqual(
    [told.length, told[0], told[1]?.slice(0, 13)],
    [3, `/checkout ${SLOW}`, "/orders on ph"],
  );
  assert.match(
    told[1]!,
    /answers slower since 1\.1: 1 in 4 waits over about 4\d0 ms, and at most \d+ ms/,
  );
  assert.equal(alerts.open().length, 1);
  assert.equal((await look(8)).length, 3);
  const [issue] = store.issues("open", { text: "/checkout" });
  assert.equal(issue?.count, 1);
  const see = await pages(t, store, alerts);
  const link = /href="(\/speed\/\d+)"/.exec(await see(`/errors/${issue?.id}`))?.[1];
  assert.match(await see(link ?? ""), /<h1[^>]*>\/checkout/);
  // As with all that Hoofbeat found itself.
  const [other] = store.issues("open", { text: "/orders" });
  await assert.rejects(store.write(() => store.merge([issue!.id, other!.id], Date.now())));
  await assert.rejects(store.write(() => store.split(issue!.id)));
});

test("an endpoint that is told early doesn't hide a page that has its loads later", async (t) => {
  const { send, load, deploy, look } = await start(t);
  await send("GET /cart", -30, 0);
  await load("/checkout", -30, 0, 2600);
  await deploy("1.1");
  await send("GET /cart", 1, 9, { ms: 900, count: 100 });
  await load("/checkout", 4, 13, 4300);
  assert.equal((await look(4)).length, 1);
  const told = await look(14);
  assert.deepEqual(told.toSorted()[0], `/checkout ${SLOW}`);
  assert.equal(told.length, 2);
});

test("only the loads of the new release count, where they say theirs", async (t) => {
  const { load, deploy, look } = await start(t);
  const [old, next] = [{ release: "1.0" }, { release: "1.1" }];
  for (const page of ["/slow", "/old", "/other"]) await load(page, -30, 0, 2600, old);
  await deploy("1.0", -40);
  // It ran for a few of them before it was deployed for all.
  await load("/slow", -9, 0, 4300, next);
  await deploy("1.1");
  // Many still have the page open, or come back to it, with what they loaded before.
  await load("/slow", 1, 4, 2600, old);
  await load("/slow", 1, 4, 4300, next);
  // What is slow is the old one.
  await load("/old", 1, 4, 9000, old);
  await load("/old", 1, 4, 2600, next);
  // Somebody made up many releases, but nobody can make up a deploy.
  for (let n = 0; n < 10; n++) await load("/other", 1, 4, 9000, { release: `made-up-${n}` });
  await load("/other", 1, 4, 9000, next);
  const told = await look(5);
  assert.deepEqual(told.map((one) => String(one.split(" ")[0])).toSorted(), ["/other", "/slow"]);
});

test("the release that was deployed last is told apart, however many are open", async (t) => {
  const { load, deploy, look } = await start(t);
  const others = async (from: number, to: number, ms: number, all: string[]) => {
    for (const release of all) await load("/checkout", from, to, ms, { release, count: 20 });
  };
  await others(-30, 0, 2600, ["0.8", "0.9", "1.0"]);
  await deploy("1.1", 0, { service: "web" });
  await others(1, 9, 2600, ["0.8", "0.9", "1.0"]);
  await load("/checkout", 1, 9, 4300, { release: "1.1" });
  assert.equal((await look(4)).length, 1);
  await deploy("1.2", 10, { service: "web" });
  // Another service has names of its own.
  await deploy("7", 10.1, { service: "api" });
  for (let hour = 11; hour <= 35; hour++) {
    await others(hour, hour, 4300, ["0.8", "1.1"]);
    await load("/checkout", hour, hour, 2600, { release: "1.2" });
  }
  assert.deepEqual(await look(36), []);
});

test("a page isn't told for what nobody feels, or what isn't sure", async (t) => {
  const { load, deploy, look } = await start(t);
  const often = (slow: number) => Array.from({ length: 20 }, (_, n) => (n < slow ? 9000 : 1500));
  const all: Record<string, [before: number[] | number, after: number[] | number, more?: Loaded]> =
    {
      "/still-good": [1000, 2400],
      "/half-more": [2600, 3600],
      "/one-more": [often(4), often(6)],
      "/moves": [0.05, 0.9, { vital: "cls" }],
      "/sure": [often(4), often(9)],
    };
  for (const [page, [before, , more]] of Object.entries(all))
    await load(page, -30, 0, before, more);
  await load("/part", -30, 0, 2600);
  await load("/last-week", -167, -159, 2600);
  // Its loads are only slow at first, and its clicks have nothing to be compared with but last week.
  await load("/clicks", -30, 0, 2600);
  await load("/clicks", -167, -159, 190, { vital: "inp" });
  await load("/began", -30, -4, 2600);
  await load("/began", -3, 0, 9000);
  await deploy("1.1");
  for (const [page, [, after, more]] of Object.entries(all)) await load(page, 1, 9, after, more);
  for (const page of ["/last-week", "/began"]) await load(page, 1, 9, 9000);
  await load("/part", 1, 6, 9000);
  await load("/part", 7, 9, 2600);
  await load("/clicks", 1, 6, 9000);
  await load("/clicks", 7, 9, 2600);
  await load("/clicks", 1, 9, 450, { vital: "inp" });
  const told = await look(10);
  assert.deepEqual(
    told.map((one) => one.split(" ")[0]),
    ["/sure"],
  );
});

test("a page is told only when no other release was deployed near it", async (t) => {
  for (const [release, hour, count] of [
    ["2.0", 1, 0],
    ["2.0", -2, 0],
    // The same one, for another service.
    ["1.1", 1, 1],
    ["2.0", -4, 1],
  ] as const) {
    const { load, deploy, look } = await start(t);
    await load("/checkout", -30, 0, 2600);
    if (hour < 0) await deploy(release, hour, { service: "api" });
    await deploy("1.1", 0, { service: "web" });
    if (hour > 0) await deploy(release, hour, { service: "api" });
    await load("/checkout", 1, 9, 4300);
    assert.equal((await look(9)).length, count, `${release} at ${hour}`);
  }
});

test("pages that can't be read hide no endpoint, and the other way round", async (t) => {
  const { store, send, load, deploy, look } = await start(t);
  t.mock.method(console, "error", () => {});
  await send("GET /cart", -30, 0);
  await load("/checkout", -30, 0, 2600);
  await deploy("1.1");
  await send("GET /cart", 1, 9, { ms: 900, count: 100 });
  await load("/checkout", 1, 9, 4300);
  const broken = () => {
    throw new Error("broken");
  };
  const vitals = t.mock.method(store.vitals, "sum", broken);
  const [one, ...none] = await look(4);
  assert.match(one ?? "", /^GET \/cart is slower/);
  assert.deepEqual(none, []);
  vitals.mock.restore();
  // Endpoints that can't be read, when they would be told and when they would be closed.
  await store.write(() => store.run("UPDATE deploys SET told = NULL"));
  await store.write(() => store.run("DELETE FROM issues"));
  const traces = t.mock.method(store.traces, "sum", broken);
  assert.deepEqual(await look(5), [`/checkout ${SLOW}`]);
  traces.mock.restore();
  assert.equal((await look(6)).length, 2);
  await deploy("1.2", 10);
  await load("/checkout", 11, 40, 2600);
  t.mock.method(store.traces, "sum", broken);
  assert.match((await look(36)).join("|"), /^GET \/cart is slower[^|]+$/);
});

test("what was told of a page closes a day after the fix, also with deploys of others", async (t) => {
  const { store, load, deploy, look } = await start(t);
  // Longer than what is kept of it with the loads, and not cut in the middle of an emoji.
  const next = `${"9".repeat(91)}${"🚀".repeat(20)}`;
  for (const page of ["/fixed", "/slow", "/ignored"]) {
    await load(page, -30, 0, 2600, { release: "1.0" });
    await load(page, 1, 9, 4300, { release: "1.1" });
  }
  await deploy("1.1", 0, { service: "web" });
  assert.equal((await look(4)).length, 3);
  const [ignored] = store.issues("open", { text: "/ignored" });
  await store.write(() => store.resolve(ignored!.id, "ignored", "Sam", (DEPLOY + 5) * HOUR));
  await deploy(next, 10, { service: "web" });
  await deploy("7", 14, { service: "api" });
  await load("/fixed", 11, 40, 2600, { release: next });
  for (const page of ["/slow", "/ignored"]) await load(page, 11, 40, 4300, { release: next });
  // Some still have the slow one open.
  await load("/fixed", 11, 40, 9000, { release: "1.1", count: 50 });
  assert.equal((await look(34)).length, 2);
  assert.deepEqual(await look(36), [`/slow ${SLOW}`]);
});

test("a rollout is told once for pages, however many services it is for", async (t) => {
  const { load, deploy, look } = await start(t);
  const all = Array.from({ length: 12 }, (_, n) => `/page-${n}`);
  for (const page of all) await load(page, -30, 0, 2600);
  for (const [n, service] of ["web", "api", "worker"].entries())
    await deploy("1.1", n / 10, { service });
  for (const page of all) await load(page, 1, 4, 4300);
  for (const hour of [4, 5]) assert.equal((await look(hour)).length, 10);
});

test("a deploy is compared for pages only when its release has a new name", async (t) => {
  const { load, deploy, look } = await start(t);
  await deploy("1.1", -48, { service: "web" });
  // It was slow already since then, but most still have the version before open.
  await load("/checkout", -47, 0, 2600, { release: "1.0", count: 200 });
  await load("/checkout", -47, 9, 4300, { release: "1.1" });
  await deploy("1.1", 0, { service: "api" });
  assert.deepEqual(await look(4), []);
});

test("loads that don't say their release count only when none of the page do", async (t) => {
  const { load, deploy, look } = await start(t);
  const [old, next] = [{ release: "1.0" }, { release: "1.1" }];
  await load("/none", -30, 0, 2600);
  await load("/none", 1, 9, 4300);
  // Of another app that has the same address, and only after the deploy.
  await load("/after", -30, 9, 2600, old);
  await load("/after", 1, 9, 4300);
  // It was there before too, and hides that the app with a release was as slow.
  await load("/before", -30, 9, 2600, { count: 200 });
  await load("/before", -30, 0, 4300, old);
  await load("/before", 1, 9, 4300, next);
  // The same with so many releases that they are counted together with these.
  await deploy("1.0", -40);
  await deploy("1.1");
  for (let hour = -20; hour <= 9; hour++) {
    for (const release of ["0.8", "0.9"])
      await load("/many", hour, hour, 4300, { release, count: 5 });
    await load("/many", hour, hour, 4300, hour > 0 ? next : old);
    await load("/many", hour, hour, 2600, { count: 900 });
  }
  assert.deepEqual(await look(4), [`/none ${SLOW}`]);
});

test("what was told of a page is closed only by the release that most visitors have", async (t) => {
  const { store, load, deploy, look } = await start(t);
  const [old, next] = [{ release: "1.0" }, { release: "1.1" }];
  await deploy("1.0", -60, { service: "web" });
  await load("/slow", -30, 0, 2600, old);
  await deploy("1.1", 0, { service: "web" });
  await load("/slow", 1, 4, 4300, next);
  assert.equal((await look(4)).length, 1);
  // Most of the last day was before the deploy.
  assert.equal((await look(5)).length, 1);
  // Another service gets the name that the pages had, and somebody still has them open.
  await deploy("1.0", 8, { service: "api" });
  await load("/slow", 5, 35, 2600, { ...old, count: 50 });
  await load("/slow", 5, 35, 4300, next);
  assert.equal((await look(36)).length, 1);
  // When most have one of those that are counted together, nobody knows how it is.
  await deploy("1.2", 37, { service: "web" });
  await load("/slow", 38, 62, 2600, { release: "1.2" });
  await load("/slow", 38, 62, 4300, { release: "x", count: 90 });
  await store.write(() => store.run("UPDATE vitals SET release = 'other' WHERE release = 'x'"));
  assert.equal((await look(63)).length, 1);
});

test("a number with few loads keeps no page open, unless it is the one that was told", async (t) => {
  const { load, deploy, look } = await start(t);
  const clicks = { vital: "inp" } as const;
  for (const page of ["/fixed", "/clicks", "/both"]) {
    await load(page, -30, 0, 2600);
    await load(page, -30, 0, 190, clicks);
    if (page !== "/clicks") await load(page, 1, 3, 4300);
    await load(page, 1, 3, page === "/clicks" ? 450 : 190, clicks);
  }
  await deploy("1.1");
  assert.equal((await look(4)).length, 3);
  for (const page of ["/fixed", "/clicks", "/both"]) await load(page, 4, 30, 2600);
  // Of the first two, hardly anybody clicks any more, and now that is slow in the last one.
  for (const page of ["/fixed", "/clicks"]) await load(page, 20, 20, 190, { ...clicks, count: 9 });
  await load("/both", 4, 30, 900, clicks);
  const open = (await look(28)).map((one) => String(one.split(" ")[0]));
  assert.deepEqual(open.toSorted(), ["/both", "/clicks"]);
});
