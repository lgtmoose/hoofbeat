import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { Checker } from "../src/checks.ts";
import { serve } from "../src/http.ts";
import { check, save, SHAPES, type Fields } from "../src/setup.ts";
import { Store } from "../src/store.ts";
import { measure } from "../src/watch.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** In the middle of an hour, so that no test runs over the end of one. */
const NOW = Math.floor(Date.now() / HOUR) * HOUR - HOUR / 2;

const nanos = (time: number) => `${Math.round(time)}000000`;
const attributes = (all: Record<string, unknown>) =>
  Object.entries(all).map(([key, value]) => ({ key, value: { stringValue: value } }));
/** The metrics as a message of one sender. */
const from = (metrics: unknown, resource: Record<string, string> = {}) => ({
  resourceMetrics: [
    {
      resource: { attributes: attributes({ "service.name": "web", ...resource }) },
      scopeMetrics: [{ scope: { name: "shop" }, metrics }],
    },
  ],
});
const point = (time: number, value: number, labels = {}, start = time - MINUTE) => ({
  timeUnixNano: nanos(time),
  startTimeUnixNano: nanos(start),
  asDouble: value,
  attributes: attributes(labels),
});
/** What no test can write as JSON itself. */
const DEEP = "[".repeat(20_000) + "]".repeat(20_000);
const gauge = (...dataPoints: unknown[]) => ({ name: "queue.size", gauge: { dataPoints } });
const sum = (...dataPoints: unknown[]) => ({
  name: "orders",
  sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints },
});

async function start(t: TestContext) {
  const time = { now: NOW };
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(join(folder, "default"));
  await store.write(() => store.addProject("test"));
  const key = store.projects()[0]!.keys[0]!.key;
  const url = new URL("http://localhost");
  const server = serve(store, new Alerts(store, []), "admin", url, () => time.now);
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const send = async (body: unknown, as = key) => {
    const response = await fetch(`${origin}/v1/metrics`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${as}` },
      body: JSON.stringify(body).replaceAll('"DEEP"', DEEP),
    });
    const text = await response.text();
    return [response.status, response.ok ? JSON.parse(text).partialSuccess : text];
  };
  const read = async (query = "") => {
    const response = await fetch(`${origin}/api/v1/metrics${query}`, {
      headers: { authorization: "Bearer admin" },
    });
    return ((await response.json()) as Record<string, any>)["metrics"] as Record<string, any>[];
  };
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ token: "admin", name: "Sam" }),
  });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  const see = async (path: string) => {
    const response = await fetch(`${origin}${path}`, { headers: { cookie } });
    assert.equal(response.status, 200, path);
    return response.text();
  };
  return { store, time, send, read, see, origin };
}

test("counters, gauges and histograms are stored, and can be split by a label", async (t) => {
  const { send, read } = await start(t);
  const histogram = (buckets: unknown[], total: number, labels = {}) => ({
    ...point(NOW, 0, labels),
    sum: total,
    // Python sends these as text.
    bucketCounts: buckets.map(String),
    explicitBounds: [10, 100],
  });
  const answer = await send(
    from([
      { ...gauge(point(NOW, 4, { queue: "mail" }), point(NOW, 10, { queue: "jobs" })), unit: "1" },
      {
        name: "orders",
        sum: {
          aggregationTemporality: 1,
          isMonotonic: true,
          dataPoints: [
            { ...point(NOW, 0), asDouble: undefined, asInt: "3" },
            point(NOW - 10 * MINUTE, 2),
          ],
        },
      },
      { name: "open", sum: { aggregationTemporality: 2, dataPoints: [point(NOW, -7)] } },
      {
        name: "time",
        unit: "ms",
        histogram: {
          aggregationTemporality: 1,
          dataPoints: [histogram([6, 3, 1], 400, { a: "x" }), histogram([0, 0, 0], 0, { a: "y" })],
        },
      },
    ]),
  );
  assert.deepEqual(answer, [200, {}]);
  const all = Object.fromEntries((await read()).map((one) => [one["name"], one]));
  const { avg, max, min, kind, service, env, labels } = all["queue.size"]!;
  assert.deepEqual([kind, service, env, labels], ["gauge", "web", "production", ["queue"]]);
  assert.deepEqual([avg, max, min], [7, 10, 4]);
  assert.deepEqual([all["orders"]!["kind"], all["orders"]!["sum"]], ["counter", 5]);
  // What goes up and down is a level, not an amount.
  assert.deepEqual([all["open"]!["kind"], all["open"]!["avg"]], ["gauge", -7]);
  // The last step has no end, so only the one before is known.
  const { p95, p50, count, ...time } = all["time"]!;
  assert.deepEqual([p95, p50, time["avg"], count, time["unit"]], [100, 10, 40, 10, "ms"]);

  const split = await read("?by=queue&name=queue.size");
  assert.deepEqual(
    split.map(({ value, avg }) => [value, avg]),
    [
      ["jobs", 10],
      ["mail", 4],
    ],
  );
  assert.equal(split[0]!["points"].length, 1);
  assert.equal((await read("?label=queue%3Dmail"))[0]!["max"], 4);
  assert.deepEqual(await read("?label=queue%3Dnone"), []);
  const [orders] = await read("?name=orders&hours=1");
  assert.deepEqual(
    orders!["points"].map((one: Fields) => one["sum"]),
    [2, 3],
  );
  assert.equal((await read("?env=staging")).length, 0);
});

test("a counter that counts from a start on is stored as what came since", async (t) => {
  const { send, read, time } = await start(t);
  const began = NOW - 5 * MINUTE;
  const total = async () => (await read("?name=orders"))[0]?.["sum"] ?? 0;
  const at = async (minutes: number, value: number, start = began, resource = {}) => {
    time.now = NOW + minutes * MINUTE;
    const sent = await send(from([sum(point(time.now, value, {}, start))], resource));
    assert.deepEqual(sent, [200, {}]);
    return total();
  };
  // It began a moment ago, so all of it is new.
  assert.equal(await at(0, 5), 5);
  assert.equal(await at(1, 8), 8);
  // The same again, and one that was overtaken.
  assert.equal(await at(1, 8), 8);
  await send(from([sum(point(NOW + MINUTE / 2, 6, {}, began))]));
  assert.equal(await total(), 8);
  // A restart.
  assert.equal(await at(3, 2, NOW + 2 * MINUTE), 10);
  // Two copies of an app that can't be told apart: only the one with more counts.
  assert.equal(await at(4, 1, NOW + 2 * MINUTE), 10);
  assert.equal(await at(4, 3, NOW + 2 * MINUTE), 11);
  // Two copies of an app count on their own.
  assert.equal(await at(5, 100, NOW, { "service.instance.id": "b" }), 111);
  assert.equal(await at(6, 101, NOW, { "service.instance.id": "b" }), 112);
  // It ran for a day before it was first heard of, so nobody knows when all of it came.
  const old = { "service.instance.id": "c" };
  assert.equal(await at(7, 9000, NOW - 24 * HOUR, old), 112);
  assert.equal(await at(8, 9001, NOW - 24 * HOUR, old), 113);
});

test("what was counted before it was heard of isn't counted now", async (t) => {
  const { send, read, time } = await start(t);
  const day = 24 * HOUR;
  const named = (name: string, value: number, start: number) => ({
    ...sum(point(time.now, value, {}, start)),
    name,
  });
  const total = async (name: string) => (await read(`?name=${name}`))[0]?.["sum"] ?? 0;
  // A Collector can split what one app sent into several messages.
  await send(from([named("a", 5, NOW - 30 * day)]));
  await send(from([named("b", 9_000_000, NOW - 30 * day)]));
  assert.equal(await total("b"), 0);
  time.now += MINUTE;
  await send(from([named("b", 9_000_002, NOW - 30 * day)]));
  assert.equal(await total("b"), 2);
  // Python says the start of the app also for what happens for the first time much later.
  const app = { "service.name": "py" };
  await send(from([named("c", 1, NOW)], app));
  time.now += 5 * HOUR;
  await send(from([named("c", 1, NOW), named("d", 3, NOW)], app));
  assert.equal(await total("d"), 3);
});

test("an old total isn't new because the clock of its sender is ahead", async (t) => {
  const { send, read } = await start(t);
  const ahead = NOW + 2 * HOUR;
  for (const [service, age, counted] of [
    ["old", 2.5 * HOUR, 0],
    ["new", 0.5 * HOUR, 9],
  ] as const) {
    await send(from([sum(point(ahead, 9, {}, ahead - age))], { "service.name": service }));
    const [found] = await read(`?name=orders&service=${service}`);
    assert.equal(found?.["sum"] ?? 0, counted);
  }
});

test("a counter goes on when there is room for its labels again, or its clock is right", async (t) => {
  const { send, read, time, store } = await start(t);
  const full = Array.from({ length: 20 }, (_, index) => ({
    ...gauge(...Array.from({ length: 100 }, (_, n) => point(NOW, 1, { a: `${n}` }))),
    name: `full${index}`,
  }));
  await send(from(full));
  const at = async (value: number, ahead = 0) => {
    await send(from([sum(point(time.now + ahead, value, {}, NOW - MINUTE))]));
    return (await read("?name=orders"))[0]?.["sum"];
  };
  assert.equal(await at(1000), undefined);
  await store.write(() => store.run("UPDATE series SET last = last - 30"));
  time.now += MINUTE;
  assert.equal(await at(1001), 1);
  time.now += MINUTE;
  assert.equal(await at(1002, 3 * HOUR), 2);
  time.now += MINUTE;
  assert.equal(await at(1005), 5);
  // Here the clock of Hoofbeat itself was ahead.
  await store.write(() => store.run("UPDATE streams SET time = time + 1e7"));
  time.now += MINUTE;
  assert.equal(await at(1006), 6);
});

test("without a known start, a count that falls is a restart, but not in an overtaken message", async (t) => {
  const { send, read, time } = await start(t);
  const began = 0;
  const at = async (metric: object) => {
    await send(from([metric]));
    const [one] = await read(`?name=${(metric as { name: string }).name}`);
    return [one?.["sum"] ?? Math.round(one?.["avg"] * one?.["count"]), one?.["count"]];
  };
  const change = (when: number, total: number, ...bucketCounts: number[]) => ({
    name: "change",
    histogram: {
      aggregationTemporality: 2,
      dataPoints: [{ ...point(when, 0, {}, began), sum: total, bucketCounts, explicitBounds: [0] }],
    },
  });
  await at(change(NOW - 1000, 0, 0, 0));
  assert.deepEqual(await at(change(NOW, 10, 0, 2)), [10, 2]);
  assert.deepEqual(await at(change(NOW + 1000, -20, 1, 2)), [-20, 3]);
  assert.deepEqual(await at(change(NOW + 2000, 5, 0, 1)), [-15, 4]);
  // The sender's clock is a little ahead.
  time.now += MINUTE;
  const ahead = time.now + 5000;
  const count = (when: number, value: number) => at(sum(point(when, value, {}, began)));
  await count(ahead - 9000, 0);
  assert.deepEqual((await count(ahead, 50))[0], 50);
  assert.deepEqual((await count(ahead - 2000, 40))[0], 50);
  assert.deepEqual((await count(ahead + 1000, 51))[0], 51);
});

test("the version and the attributes of a library tell its counters apart", async (t) => {
  const { send, read } = await start(t);
  const scope = (value: number, more: object) => ({
    scope: { name: "shop", ...more },
    metrics: [sum(point(NOW, value))],
  });
  const scopeMetrics = [
    scope(100, {}),
    scope(20, { version: "2" }),
    scope(3, { version: "2", attributes: attributes({ part: "a" }) }),
  ];
  await send({ resourceMetrics: [{ scopeMetrics }] });
  assert.equal((await read("?name=orders"))[0]!["sum"], 123);
});

test("labels with ever new names are all left out, and quickly", async (t) => {
  const { send, read, store, see } = await start(t);
  const points = Array.from({ length: 2500 }, (_, index) =>
    point(NOW, 1, { [`user-${index}-${"x".repeat(80)}`]: "1" }),
  );
  const before = performance.now();
  assert.deepEqual(await send(from([gauge(...points)])), [200, {}]);
  assert.ok(performance.now() - before < 10_000);
  const [one] = await read("?name=queue.size");
  assert.equal(one!["leftOut"].length, 11);
  assert.equal(one!["leftOut"].at(-1), "*");
  assert.match(await see("/metrics/1"), /every\s+other\s+label\s+had\s+too\s+many\s+values/);
  const sets = Number(store.rows("SELECT count(*) AS n FROM series")[0]!["n"]);
  assert.ok(sets < 520, String(sets));
});

test("other boundaries of a histogram are no other labels", async (t) => {
  const { send, read } = await start(t);
  const time = (bounds: number[]) => ({
    name: "payment.time",
    histogram: {
      aggregationTemporality: 1,
      dataPoints: Array.from({ length: 300 }, (_, index) => ({
        ...point(NOW, 0, { route: `/${index}` }),
        sum: 1,
        bucketCounts: [1, 0],
        explicitBounds: bounds,
      })),
    },
  });
  for (const bounds of [[1], [2], [3]])
    assert.deepEqual(await send(from([time(bounds)])), [200, {}]);
  assert.deepEqual((await read())[0]!["leftOut"], []);
});

test("the API lists the largest values of a label, and says that there are more", async (t) => {
  const { send, origin } = await start(t);
  const points = Array.from({ length: 150 }, (_, index) => point(NOW, index, { id: `v${index}` }));
  await send(from([gauge(...points)]));
  const ask = async (query: string) => {
    const headers = { authorization: "Bearer admin" };
    const response = await fetch(`${origin}/api/v1/metrics?${query}`, { headers });
    return (await response.json()) as { metrics: { value: string }[]; cut?: true };
  };
  const { metrics, cut } = await ask("by=id");
  assert.deepEqual(
    [metrics.length, metrics[0]!.value, metrics[99]!.value, cut],
    [100, "v149", "v50", true],
  );
  assert.equal((await ask("")).cut, undefined);
  await send(from([{ ...gauge(point(NOW, 1)), name: "another" }]));
  assert.equal((await ask("limit=1")).cut, true);
});

test("names that objects have too are labels as any other", async (t) => {
  const { send, read, see, store, time } = await start(t);
  for (const name of ["__proto__", "constructor", "toString"]) {
    const points = Array.from({ length: 501 }, (_, index) =>
      point(NOW, 1, Object.fromEntries([[name, `v${index}`]])),
    );
    const metric = { ...gauge(...points), name: `m.${name}` };
    assert.deepEqual(await send(from([metric])), [200, {}]);
    const [one] = await read(`?name=m.${name}&by=${name}`);
    assert.deepEqual(one!["leftOut"], [name]);
    const { id } = store.metrics.list(0, { name: `m.${name}` }, NOW)[0]!;
    assert.match(
      await see(`/metrics/${id}?by=${name}&label=${name}=v1`),
      /had\s+too\s+many\s+values/,
    );
  }
  // A clock that was ahead doesn't leave them out for longer.
  await store.write(() => store.run(`UPDATE series SET dropped = '{"constructor":9999999}'`));
  assert.deepEqual((await read("?name=m.constructor"))[0]!["leftOut"], []);
  time.now += MINUTE;
  await send(
    from([{ ...gauge(point(time.now, 1, { constructor: "v1" })), name: "m.constructor" }]),
  );
  assert.equal(store.metrics.list(0, { label: "constructor=v1" }, NOW)[0]!.sets.length, 1);
});

test("too many streams are told, and what was refused is not new later", async (t) => {
  const { send, read, store, time } = await start(t);
  const count = () => Number(store.rows("SELECT count(*) AS n FROM streams")[0]?.["n"]);
  const fill = (hour: number, start: number) =>
    store.write(() =>
      store.run(
        `INSERT INTO streams SELECT 1, 'x' || value, ?, ?, 0, '[1]' FROM (
           WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 20000)
           SELECT value FROM n)`,
        hour,
        start,
      ),
    );
  const began = NOW + HOUR;
  await send(from([{ ...sum(point(NOW, 1)), name: "known" }]));
  time.now += 5 * HOUR;
  await fill(Math.floor(time.now / HOUR), time.now);
  const [, answer] = await send(from([sum(point(time.now, 700, {}, began))]));
  assert.equal(answer.rejectedDataPoints, "1");
  const told = JSON.stringify(store.rows("SELECT title FROM issues"));
  assert.match(told, /More than 20000 counters and histograms.*such as orders of web/);
  // Nobody sent anything since, so they may all be late.
  const all = count();
  time.now += 50 * HOUR;
  await store.flush();
  await store.prune(90, time.now);
  assert.equal(count(), all);
  await store.write(() => store.run("DELETE FROM streams WHERE id LIKE 'x%'"));
  const total = async (value: number, start: number) => {
    await send(from([sum(point(time.now, value, {}, start))]));
    return (await read("?name=orders"))[0]!["sum"];
  };
  // What was refused isn't new once there is room, and what began later is.
  assert.equal(await total(5000, began), 0);
  assert.equal(await total(5, time.now - MINUTE), 5);
});

test("a total that may have been counted before isn't counted again", async (t) => {
  const { send, read, store, time } = await start(t);
  const at = async (name: string, value: number, start: number, resource = {}) => {
    const metric = { ...sum(point(time.now, value, {}, start)), name };
    await send(from([metric], resource));
    return (await read(`?name=${name}&hours=168`))[0]?.["sum"] ?? 0;
  };
  const prune = async () => {
    await store.flush();
    await store.prune(90, time.now);
  };
  // A job of a few minutes, and an app that sends from the same place as another one.
  const began = NOW - MINUTE;
  assert.equal(await at("job", 7, began), 7);
  for (let hours = 0; hours < 30; hours += 10) {
    time.now += 10 * HOUR;
    await at("other", 1, began);
    await prune();
  }
  assert.equal(await at("job", 8, began), 7);
  assert.equal(await at("job", 9, began), 8);
  // What is known to be gone stays known, and says nothing about what began later.
  await prune();
  assert.equal(await at("late", 3, began), 0);
  assert.equal(await at("late", 3, NOW + HOUR), 3);

  // An app that sent only gauges until now is known too, and one that wasn't heard of isn't.
  const app = { "service.name": "gauges" };
  const since = time.now - MINUTE;
  await send(from([gauge(point(time.now, 1))], app));
  time.now += 5 * HOUR;
  assert.equal(await at("first", 2, since, app), 2);
  assert.equal(await at("unheard", 2, since, { "service.name": "new" }), 0);
});

test("what can't be read is refused, and the rest is stored", async (t) => {
  const { send, read } = await start(t);
  const histogram = (fields: object) => ({
    name: "time",
    histogram: {
      aggregationTemporality: 1,
      dataPoints: [
        { ...point(NOW, 0), sum: 1, bucketCounts: [1, 0], explicitBounds: [1], ...fields },
      ],
    },
  });
  const [status, answer] = await send(
    from([
      gauge(
        point(NOW, 1),
        { ...point(NOW, 1), timeUnixNano: "x" },
        { ...point(NOW, 1), asDouble: 1e200 },
      ),
      // It says that there is no number. So it isn't wrong.
      gauge({ ...point(NOW, 0), asDouble: undefined, flags: 1 }),
      { name: "a", exponentialHistogram: { dataPoints: [{}, {}] } },
      { name: "b", summary: { dataPoints: [{}] } },
      { name: "c", sum: { dataPoints: [point(NOW, 1)] } },
      histogram({ bucketCounts: [1] }),
      histogram({ explicitBounds: [Number.MAX_VALUE * 2] }),
      histogram({ bucketCounts: [-1, 2] }),
      histogram({ sum: undefined }),
      histogram({
        explicitBounds: Array.from({ length: 31 }, (_, index) => index),
        bucketCounts: Array.from({ length: 32 }, () => 1),
      }),
      null,
      7,
    ]),
  );
  assert.equal(status, 200);
  assert.equal(answer.rejectedDataPoints, "11");
  assert.match(answer.errorMessage, /5 have no valid time, number or boundaries\./);
  assert.match(answer.errorMessage, /1 are of histograms without a sum/);
  assert.match(answer.errorMessage, /3 are of exponential histograms or summaries/);
  assert.match(answer.errorMessage, /1 have more than 30 boundaries/);
  assert.match(answer.errorMessage, /1 are of metrics without a name or a temporality/);
  assert.deepEqual(
    (await read()).map(({ name, avg }) => [name, avg]),
    [["queue.size", 1]],
  );
  assert.equal((await send({}, "wrong"))[0], 401);
  for (const odd of [{}, { resourceMetrics: 1 }, { resourceMetrics: [{ scopeMetrics: [3] }] }])
    assert.deepEqual(await send(odd), [200, {}]);
  const many = Array.from({ length: 5001 }, () => point(NOW, 1));
  assert.equal((await send(from([gauge(...many)])))[0], 413);
});

test("nothing odd in a number or a text loses the others of its message", async (t) => {
  const { send, read, see } = await start(t);
  const odd = [null, undefined, "", "x", "NaN", "\0", "\ud800", -5, "-5", 1e308, "1e999", true, {}];
  odd.push({ toString: 1 }, [], [1], "DEEP");
  const histogram = { ...point(NOW, 0), sum: 1, bucketCounts: [1, 0], explicitBounds: [1] };
  const attribute = (value: unknown) => [{ key: "a", value: { stringValue: value } }];
  let sent = 0;
  const good = () => {
    sent++;
    const sum = { aggregationTemporality: 1, isMonotonic: true, dataPoints: [point(NOW, 1)] };
    return { name: "good", sum };
  };
  const all: [object, string[], (one: object) => unknown][] = [
    [
      { ...point(NOW, 1) },
      ["timeUnixNano", "startTimeUnixNano", "asDouble", "asInt", "attributes", "flags"],
      (one) => from([sum(one), gauge(one), good()]),
    ],
    [
      histogram,
      ["startTimeUnixNano", "sum", "count", "bucketCounts", "explicitBounds"],
      (one) =>
        from(
          [1, 2]
            .map((aggregationTemporality) => ({
              name: "time",
              histogram: { aggregationTemporality, dataPoints: [one] },
            }))
            .concat(good() as never),
        ),
    ],
    [sum(point(NOW, 1)), ["name", "unit", "sum"], (one) => from([one, good()])],
    [
      { name: "shop" },
      ["name", "version", "attributes"],
      (scope) => ({
        resourceMetrics: [{ scopeMetrics: [{ scope, metrics: [sum(point(NOW, 1)), good()] }] }],
      }),
    ],
  ];
  for (const [one, names, wrap] of all)
    for (const name of names)
      for (const value of odd) {
        const [status] = await send(wrap({ ...one, [name]: value }));
        assert.equal(status, 200, `${name}: ${typeof value}`);
      }
  for (const value of odd) {
    const point1 = { ...point(NOW, 1), attributes: attribute(value) };
    const message = from([sum(point1), good()]);
    message.resourceMetrics[0]!.resource.attributes.push(
      ...["service.name", "deployment.environment.name"].map((key) => ({
        key,
        value: { stringValue: value },
      })),
    );
    assert.equal((await send(message))[0], 200);
  }
  const counted = (await read()).filter(({ name }) => name === "good");
  assert.equal(
    counted.reduce((all, { sum }) => all + sum, 0),
    sent,
  );
  await see("/metrics");
});

test("numbers of any size can be read again", async (t) => {
  const { send, read, see } = await start(t);
  const dataPoints = Array.from({ length: 20 }, () => ({
    ...point(NOW, 0),
    sum: 1e100,
    bucketCounts: [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
    explicitBounds: [-1e300],
  }));
  const histogram = { name: "a", histogram: { aggregationTemporality: 1, dataPoints } };
  await send(from([histogram, { ...gauge(point(NOW, -1e100), point(NOW, 1e100)), unit: "s" }]));
  assert.ok((await read())[0]!["count"] > Number.MAX_SAFE_INTEGER);
  for (const path of ["/metrics", "/metrics/1", "/metrics/2"]) await see(path);
});

test("a label with too many values is left out, and named", async (t) => {
  const { send, read, see, store, time } = await start(t);
  const many = (first: number) =>
    from([
      gauge(
        ...Array.from({ length: 300 }, (_, index) =>
          point(time.now, 1, { queue: index % 2 ? "mail" : "jobs", user: `u${first + index}` }),
        ),
      ),
    ]);
  assert.deepEqual(await send(many(0)), [200, {}]);
  assert.deepEqual((await read())[0]!["leftOut"], []);
  assert.deepEqual(await send(many(300)), [200, {}]);
  const sets = () => store.metrics.list(0, {}, time.now)[0]!.sets.length;
  assert.deepEqual((await read())[0]!["leftOut"], ["user"]);
  // Nothing is lost, and what has no such label still tells them apart.
  const split = await read("?by=queue&name=queue.size");
  assert.deepEqual(
    split.map(({ value, points }) => [value, points.length]),
    [
      ["jobs", 1],
      ["mail", 1],
    ],
  );
  assert.equal(sets(), 502);
  await send(many(600));
  assert.equal(sets(), 502);
  assert.match(
    await see("/metrics/1"),
    /user\s+had\s+too\s+many\s+values,\s+so\s+this\s+label\s+is\s+left\s+out/,
  );
  const warnings = store.rows("SELECT title FROM issues");
  assert.match(
    JSON.stringify(warnings),
    /The metric queue\.size had more than 500 sets.*label user/,
  );
  // A week later it may come again.
  time.now += 169 * HOUR;
  await send(many(900));
  assert.deepEqual((await read())[0]!["leftOut"], []);
});

test("a project has room for 2,000 sets of labels", async (t) => {
  const { send, store } = await start(t);
  const metrics = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, index) => ({
      ...gauge(...Array.from({ length: 100 }, (_, n) => point(NOW, 1, { [prefix]: `${n}` }))),
      name: `${prefix}${index}`,
    }));
  assert.deepEqual(await send(from(metrics(20, "a"))), [200, {}]);
  const [, answer] = await send(from([...metrics(1, "b"), ...metrics(1, "a")]));
  assert.equal(answer.rejectedDataPoints, "100");
  assert.match(answer.errorMessage, /^100 are of more than 2000 sets of labels/);
  const warnings = store.rows("SELECT title FROM issues");
  assert.match(
    JSON.stringify(warnings),
    /More than 2000 sets of labels.*most are of a\d+, where the label a has/,
  );
});

test("what replaces the sets of a label that is left out has room in a full project", async (t) => {
  const { send, read } = await start(t);
  const metric = (name: string, from: number, count: number) => ({
    ...gauge(
      ...Array.from({ length: count }, (_, n) =>
        point(NOW, 1, { id: `${from + n}`, plan: n % 2 ? "pro" : "free" }),
      ),
    ),
    name,
  });
  const names = ["a", "b", "c", "d"];
  assert.deepEqual(await send(from(names.map((name) => metric(name, 0, 500)))), [200, {}]);
  assert.deepEqual(await send(from([metric("a", 500, 10)])), [200, {}]);
  const [one] = await read("?name=a");
  assert.deepEqual([one!["leftOut"], one!["points"].at(-1)["avg"]], [["id"], 1]);
  const [, answer] = await send(from([metric("new", 0, 1)]));
  assert.equal(answer.rejectedDataPoints, "1");
});

test("secrets in labels are removed, and labels are short", async (t) => {
  const { send, store } = await start(t);
  const address = `https://${"u".repeat(60)}:hunter2${"x".repeat(60)}@shop.example/`;
  const labels = { password: "hunter2hunter2", address, long: "x".repeat(300), "": "y", none: "" };
  await send(from([gauge(point(NOW, 1, labels))]));
  const [set] = store.metrics.list(0, {}, NOW)[0]!.sets;
  assert.doesNotMatch(JSON.stringify(set), /hunter2/);
  assert.equal(set!.labels["long"]!.length, 100);
  assert.deepEqual(Object.keys(set!.labels), ["address", "long", "password"]);
  await send(from([{ ...gauge(point(NOW, 1)), name: "login.jane@shop.example.count" }]));
  const crossing = `${"x ".repeat(95)}jane@shop.example`;
  await send(from([{ ...gauge(point(NOW, 1)), name: crossing }]));
  assert.doesNotMatch(JSON.stringify(store.metrics.list(0, {}, NOW)), /jane/);
});

test("5 minutes are kept two days, and hours as long as other counts", async (t) => {
  const { store, send, time, read } = await start(t);
  const now = Date.now();
  const rows = (table: string) =>
    Number(store.rows(`SELECT count(*) AS n FROM ${table}`)[0]?.["n"]);
  time.now = now - 72 * HOUR;
  await send(from([gauge(point(time.now, 3)), sum(point(time.now, 3))]));
  assert.deepEqual([rows("points"), rows("streams")], [4, 2]);
  await store.traces.prune();
  assert.equal(rows("points"), 2);
  time.now = now;
  assert.equal((await read("?hours=168&name=queue.size"))[0]!["avg"], 3);
  assert.equal((await read("?hours=24")).length, 0);
  await store.traces.prune(now - HOUR);
  assert.deepEqual([rows("points"), rows("series")], [0, 0]);
});

test("the pages show a metric over time, by a label and in another place", async (t) => {
  const { send, see, time } = await start(t);
  const evil = "<img src=x>";
  for (const env of ["production", "staging"])
    await send(
      from(
        [
          { ...gauge(point(NOW, 2048, { queue: evil }), point(NOW, 10)), unit: "By" },
          { ...sum(point(NOW, 3, { plan: "pro" })), unit: "{order}" },
        ],
        { "deployment.environment.name": env },
      ),
    );
  const list = await see("/metrics?env=production");
  assert.match(list, /href="\/metrics\/1\?env=production&amp;hours=24">queue\.size</);
  assert.match(list, /1\.03 kB/);
  assert.match(list, />\s+3 <small class="sub">In all</);
  assert.match(await see("/metrics?text=ORD"), /orders/);
  assert.match(await see("/metrics?text=%3Cb%3E"), /No metric has “&lt;b&gt;”/);
  const one = await see("/metrics/1");
  assert.equal(one.split('class="chart"').length - 1, 3);
  assert.match(one, /staging · web/);
  assert.match(one, /href="\/checks\?kind=metric&amp;url=metric%3A%3Fname%3Dqueue\.size/);
  const split = await see("/metrics/1?by=queue&stat=max");
  assert.match(split, /&lt;img src=x&gt;/);
  assert.match(split, /Not said/);
  assert.ok(!split.includes(evil));
  assert.match(await see(`/metrics/1?label=${encodeURIComponent(`queue=${evil}`)}`), /2\.05 kB/);
  assert.match(await see("/metrics/1?label=queue=none"), /Nothing came in this time/);
  const link = /href="(\/checks\?kind=metric[^"#]*)/.exec(one)![1]!.replaceAll("&amp;", "&");
  const address = new URLSearchParams(link.split("?")[1]).get("url");
  assert.equal(address, "metric:?name=queue.size&service=web&kind=gauge&unit=By&stat=avg");
  // A counter that stands still is sent too, and somebody can want to hear when it moves.
  time.now += 26 * HOUR;
  await send(
    from([{ ...sum(point(time.now, 3, { plan: "pro" }, NOW - MINUTE)), unit: "{order}" }]),
  );
  const still = await see("/metrics/3");
  assert.match(still, /: 0/);
  assert.doesNotMatch(still, /not sent|Nothing came/);
  assert.match(still, /Tell me when it is too high/);
  // One service can send it in two units.
  await send(from([{ ...sum(point(time.now, 3)), unit: "{cart}" }]));
  const both = await see("/metrics/3");
  assert.match(both, /aria-current="true"\s*>production · web · counter in \{order\}</);
  assert.match(both, /<a[^>]*metrics\/\d[^>]*>production · web · counter in \{cart\}</);
  assert.doesNotMatch(both, /aria-current="true"\s*>[^<]*cart/);
  // What nobody knows is ignored.
  await see("/metrics/2?by=toString&stat=constructor&hours=x");
});

test("the pages are right about negative numbers, gaps and what is above the last step", async (t) => {
  const { send, see, time } = await start(t);
  const at = (hours: number, value: number) => point(NOW + hours * HOUR, value, { a: "x", b: "y" });
  await send(from([gauge(at(0, -10))]));
  time.now = NOW + 2 * HOUR;
  const dataPoints = [{ ...at(2, 0), sum: 90, bucketCounts: [1, 9], explicitBounds: [5] }];
  const histogram = { name: "time", histogram: { aggregationTemporality: 1, dataPoints } };
  await send(from([gauge(at(2, -5)), histogram]));
  const list = await see("/metrics");
  assert.match(list, /Average, up to -5 at a time/);
  // The lowest is the shortest, and the higher one goes up half way.
  assert.match(list, /class="ok" d="[^"]*v-8h[^"]*v-28h/);
  assert.match(list, /over 5 <small class="sub">95% within/);
  time.now += 65 * MINUTE;
  assert.match(await see("/metrics?hours=1"), /aria-label="Nothing to show"/);
  // What is above the last boundary of one is not above that of another.
  const mixed = [
    { ...at(3, 0), sum: 120, bucketCounts: [0, 10], explicitBounds: [10] },
    { ...at(3, 0), sum: 5, bucketCounts: [5, 0], explicitBounds: [1000] },
  ];
  const both = { name: "mixed", histogram: { aggregationTemporality: 1, dataPoints: mixed } };
  await send(from([both]));
  assert.match(await see("/metrics?text=mixed"), /over 10 <small class="sub">95% within/);
  // With a label chosen, a link on another one would show other numbers.
  assert.match(await see("/metrics/1?by=b"), /label=b%3Dy">y</);
  assert.doesNotMatch(await see("/metrics/1?by=b&label=a%3Dx"), /label=b%3Dy/);
});

test("the list says the same as the page of a metric, and as the API", async (t) => {
  const { send, read, see, time } = await start(t);
  const sold = (value: number) => ({
    name: "orders",
    sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [point(time.now, value)] },
  });
  // One in each hour, so that any other start of the time has another sum.
  for (const until = NOW + 180 * HOUR; time.now < until; time.now += HOUR)
    await send(from([sold(1)]));
  for (const hours of [1, 24, 168]) {
    const inAll = (await read(`?hours=${hours}`))[0]!["sum"] as number;
    assert.match(await see(`/metrics?hours=${hours}`), new RegExp(`>\\s+${inAll} <small`));
    assert.match(await see(`/metrics/1?hours=${hours}`), new RegExp(`>${inAll} in`));
  }
});

test("a check alerts when a metric is too high, too low or gone", async (t) => {
  const { store, send, time } = await start(t);
  const checker = new Checker(store);
  const add = async (given: Fields) => {
    const all = check(SHAPES.check, ["name"], { kind: "metric", url: "queue.size", ...given });
    return (await save(store, "check", all, { by: "Sam", now: Date.now() })).job.id;
  };
  const look = async (id: number) => {
    const before = store.job(id)!;
    await store.write(() =>
      store.update(before, before.config, { ...before.state, due: Date.now() - 1 }, Date.now()),
    );
    for (let tries = 0; (store.job(id)?.state.due ?? 0) <= Date.now(); tries++) {
      if (tries > 1000) assert.fail("It never ran.");
      await checker.run(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const { status, reason } = store.job(id)!.state;
    return [status, status === "ok" ? "" : reason.replace(/\.( Last good run.*)?$/, "")];
  };
  for (const [wrong, why] of [
    [{}, /Give the least or the most that is right/],
    [{ most: 5, minutes: 6 }, /5 goes into/],
    [{ most: 5, expect: "usual" }, /needs limits/],
    [{ most: 5, url: "metric:?name=a&stat=p99" }, /The stat is one of/],
    [{ most: 5, url: "metric:?label=a" }, /A metric has a name/],
    [{ most: 5, url: "metric:?name=a&label=b=1&label=c=2" }, /each once/],
    [{ most: 1, least: 2 }, /Give the least/],
  ] as const)
    await assert.rejects(add({ name: "wrong", ...wrong }), why);

  const own = "metric:?name=queue.size&service=&kind=gauge&unit=&stat=avg";
  const exact = await add({ name: "exact", most: 9.5, url: own });
  const high = await add({ name: "high", most: 9.5 });
  const mail = await add({
    name: "mail",
    most: 9.5,
    url: "metric:?name=queue.size&label=queue=mail",
  });
  const low = await add({ name: "low", least: -2.5, url: "metric:?name=queue.size&stat=min" });
  const odd = await add({ name: "odd", most: 1, url: "metric:?name=queue.size&stat=sum" });
  // It was never heard of.
  for (const id of [high, low])
    assert.deepEqual(await look(id), ["failing", "No numbers of queue.size came in a week"]);
  // One of those that are sent once a day got lost.
  const nightly = await add({ name: "nightly", most: 9, url: "nightly" });
  time.now = Date.now() - 30 * HOUR;
  await send(from([{ ...gauge(point(time.now, 1)), name: "nightly" }]));
  assert.deepEqual(await look(nightly), ["ok", ""]);
  // It is silent now, and was of another kind before.
  const was = { name: "another kind", most: 9, url: "metric:?name=nightly&stat=p95" };
  assert.deepEqual(await look(await add(was)), ["ok", ""]);
  // Nothing now is never too high, and always too low.
  time.now = Date.now() - 2 * HOUR;
  const labels = { queue: "mail", ip: "10.1.2.3" };
  await send(from([gauge(point(time.now, 99, labels))]));
  assert.deepEqual(await look(high), ["ok", ""]);
  assert.deepEqual(await look(low), [
    "failing",
    "No value of queue.size in 10 minutes, expected at least -2.5",
  ]);
  for (const [more, isKnown] of [
    ["label=queue=mail", true],
    ["label=queue=male", false],
    ["label=queue", false],
    ["kind=gaugee", false],
    ["service=shop", false],
    // It is stored without its last part.
    ["label=ip=10.1.2.3", true],
  ] as const) {
    const url = `metric:?name=queue.size&${more}`;
    const [status, why] = await look(await add({ name: more, most: 1, url }));
    assert.equal(status, isKnown ? "ok" : "failing", more);
    if (!isKnown) assert.match(why!, /^No numbers of queue\.size, .* came in a week/);
  }
  time.now = Date.now();
  // The last whole 5 minutes that are over for a minute.
  const then = (Math.floor((time.now - MINUTE) / (5 * MINUTE)) - 1) * 5 * MINUTE + 1000;
  await send(from([gauge(point(then, 20, { queue: "jobs" }), point(then, 1, { queue: "mail" }))]));
  assert.deepEqual(await look(high), [
    "failing",
    "10.5 for the avg of queue.size in 10 minutes, expected at most 9.5",
  ]);
  // From the end of these minutes, as what caused it is mostly near.
  assert.ok(Number(store.job(high)?.state.broke) > then);
  assert.deepEqual(await look(mail), ["ok", ""]);
  assert.deepEqual(await look(low), ["ok", ""]);
  assert.match((await look(odd))[1]!, /queue\.size is a gauge, which has no sum/);
  await send(from([gauge(point(then, -3))]));
  assert.deepEqual(await look(low), [
    "failing",
    "Only -3 for the min of queue.size in 10 minutes, expected at least -2.5",
  ]);
  assert.deepEqual(await look(high), ["ok", ""]);

  // Three times 0.1 is a little more than 0.3, and a large number isn't that of a card.
  const named = (name: string, ...values: number[]) => ({
    ...gauge(...values.map((value, at) => point(then, value, { at: String(at) }))),
    name,
  });
  const disk = [4_111_111_111_111_111, 4_111_111_111_111_111];
  await send(from([named("ratio", 0.1, 0.1, 0.1), named("disk", ...disk)]));
  assert.deepEqual(await look(await add({ name: "ratio", most: 0.1, url: "ratio" })), ["ok", ""]);
  const full = await add({ name: "disk", most: 3e12, url: "disk" });
  const tooFull = "4.11111e+15 for the avg of disk in 10 minutes, expected at most 3e+12";
  for (let run = 0; run < 2; run++) assert.deepEqual(await look(full), ["failing", tooFull]);

  // What is said is on the same side of the limit, and a label can have any name.
  await send(
    from([
      named("memory", 1_000_003.4),
      { ...gauge(point(then, 5, { "a=b": "c=d" })), name: "odd" },
    ]),
  );
  assert.deepEqual(await look(await add({ name: "memory", most: 1_000_003, url: "memory" })), [
    "failing",
    "1000003.4 for the avg of memory in 10 minutes, expected at most 1000003",
  ]);
  const url = "metric:?name=odd&label=a=b=c=d";
  assert.match((await look(await add({ name: "odd label", most: 1, url })))[1]!, /^5 for the avg/);
  // No run says how long the counting took.
  await store.flush();
  for (const id of [high, exact])
    for (const { seconds } of await store.runs(store.job(id)!, 9)) assert.equal(seconds, null);

  // Only what its page shows, and never two units together.
  assert.match((await look(exact))[1]!, /^No numbers of queue\.size, gauge came/);
  const none = { "service.name": "" };
  await send(from([gauge(point(then, 11))], none));
  // It isn't gone any more. What is wrong now is another trouble, told by the next look.
  assert.deepEqual(await look(exact), ["ok", ""]);
  assert.match((await look(exact))[1]!, /^11 for the avg/);
  await send(from([{ ...gauge(point(then, 11)), unit: "ms" }]));
  assert.match((await look(exact))[1]!, /^11 for the avg/);
  assert.match((await look(high))[1]!, /queue\.size is sent with several kinds or units/);

  // What was counted while Hoofbeat was down comes at once.
  await send(from([sum(point(then, 500, {}, then - 1000))]));
  const sold = await add({ name: "sold", most: 9.5, url: "orders" });
  const outage = (time: number) => store.write(() => store.meta("outage", String(time)));
  await outage(then - MINUTE);
  assert.equal((await look(sold))[0], "new");
  // It looks again once 10 whole minutes are over since then, and not every second until then.
  const since = (await measure(store, store.job(sold)!)).again! - 11 * MINUTE;
  assert.ok(since % (5 * MINUTE) === 0 && since > then);
  await outage(then - 30 * MINUTE);
  assert.match((await look(sold))[1]!, /^500 for the sum of orders/);
  // What came long after it isn't from then, also when its minutes began before.
  const daily = await add({ name: "daily", most: 9.5, minutes: 1440, url: "orders" });
  assert.match((await look(daily))[1]!, /^500 for the sum of orders/);

  // Deleted events say nothing about metrics.
  const gone = await add({ name: "gone", least: 1, url: "nothing" });
  await outage(0);
  await store.write(() => store.meta("cut 1", String(Date.now())));
  assert.match((await look(gone))[1]!, /^No numbers of nothing/);

  // After a long outage, there is a day for the first number.
  await outage(Date.now() - 20 * HOUR);
  const late = await add({ name: "late", most: 1, url: "late" });
  assert.equal((await look(late))[0], "new");
  await outage(Date.now() - 25 * HOUR);
  assert.match((await look(late))[1]!, /^No numbers of late came in a week/);
  await outage(0);
  // Nothing is too little, also where the sum of it is 0.
  const unused = "metric:?name=orders&label=plan=none";
  await send(from([sum({ ...point(then - 2 * HOUR, 5, { plan: "none" }) })]));
  const never = await add({ name: "never", least: 0, url: unused });
  assert.match((await look(never))[1]!, /^No value of orders .* at least 0/);

  // Above the last boundary, nobody knows how high it is.
  const histogram = (name: string, bounds: number[], bucketCounts: number[]) => ({
    name,
    histogram: {
      aggregationTemporality: 1,
      dataPoints: [{ ...point(then, 0), sum: 1, bucketCounts, explicitBounds: bounds }],
    },
  });
  await send(from([histogram("time", [1, 10], [1, 0, 9]), histogram("plain", [], [5])]));
  const slow = await add({ name: "slow", most: 20, url: "time" });
  assert.match((await look(slow))[1]!, /^Over 10 for the p95 of time .* at most 20/);
  assert.deepEqual(await look(await add({ name: "fast", least: 20, url: "time" })), ["ok", ""]);
  const plain = await add({ name: "plain", most: 20, url: "plain" });
  assert.match((await look(plain))[1]!, /^plain has no boundaries, so nobody knows its p95/);

  // A label that is left out can't be looked at.
  const many = Array.from({ length: 501 }, (_, index) => point(then, 1, { queue: `q${index}` }));
  await send(from([gauge(...many)]));
  assert.match((await look(mail))[1]!, /^The label queue had too many values/);
});
