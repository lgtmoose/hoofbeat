import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { withoutValues } from "../src/ingest.ts";
import { Store } from "../src/store.ts";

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
  const send = async (spans: object[], resource = {}, type = "application/json") => {
    const attributes = attributesOf({ "service.name": "shop", ...resource });
    const response = await fetch(`${origin}/v1/traces`, {
      method: "POST",
      headers: { "content-type": type, authorization: `Bearer ${key}` },
      body: JSON.stringify({
        resourceSpans: [{ resource: { attributes }, scopeSpans: [{ spans }] }],
      }),
    });
    return [response.status, (await response.json()) as any] as const;
  };
  const envelope = async (type: string, item: object) => {
    const response = await fetch(`${origin}/api/1/envelope/?sentry_key=${key}`, {
      method: "POST",
      body: [{}, { type }, item].map((one) => JSON.stringify(one)).join("\n"),
    });
    return response.json();
  };
  const read = async (path: string) => {
    await store.flush();
    const response = await fetch(`${origin}/api/v1${path}`, {
      headers: { authorization: "Bearer admin" },
    });
    return (await response.json()) as Record<string, any>;
  };
  const traces = async () =>
    (await store.query("SELECT DISTINCT trace FROM events WHERE kind = 'trace'")).length;
  return { store, send, envelope, read, traces };
}

const attributesOf = (all: Record<string, unknown>) =>
  Object.entries(all).map(([key, value]) => ({
    key,
    value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value },
  }));

let last = 0;
/** One that isn't in the share of traces that is always kept. */
const newTrace = (end = ++last * 100 + 1) => `ab${end.toString(16).padStart(30, "0")}`;
const ID = "4111111111111111"; // Only digits, and the sum of a card number.
/** A request as OpenTelemetry sends it. */
const request = (
  route: string | undefined,
  { ms = 5, status = 200, trace = newTrace(), ...more }: Record<string, any> = {},
) => ({
  traceId: trace,
  spanId: ID,
  name: "GET",
  kind: 2,
  startTimeUnixNano: `${NOW - 60_000}000000`,
  endTimeUnixNano: `${NOW - 60_000 + ms}000000`,
  attributes: attributesOf({
    "http.request.method": "GET",
    "http.response.status_code": status,
    "url.path": "/orders/1234",
    ...(route && { "http.route": route }),
    ...more,
  }),
});

test("requests are counted by endpoint, with their failures and how long they took", async (t) => {
  const { send, read } = await start(t);
  const place = { "service.version": "1.0", "deployment.environment.name": "Staging" };
  const all = Array.from({ length: 100 }, (_, n) =>
    request("/orders/:id", { ms: n + 1, status: n < 7 ? 500 : 404 }),
  );
  assert.deepEqual(await send(all, place), [200, { partialSuccess: {} }]);
  await send([request("/orders/:id?token=a")], { ...place, "service.version": "2.0" });
  // Without a pattern, the address says nothing, or each order would be an endpoint.
  await send([request(undefined), request(undefined, { "url.path": "/orders/2" })]);
  // Calls to others, and what isn't HTTP.
  await send([
    { ...request("/x"), kind: 3 },
    { ...request("/x"), attributes: [] },
  ]);

  const { endpoints } = await read("/endpoints");
  const [orders, others] = endpoints;
  assert.equal(endpoints.length, 2);
  assert.deepEqual(
    [orders.env, orders.service, orders.endpoint, orders.requests, orders.failed],
    ["staging", "shop", "GET /orders/:id", 101, 7],
  );
  assert.ok(Math.abs(orders.p50 / 50 - 1) < 0.19, `${orders.p50} is close to 50`);
  assert.ok(Math.abs(orders.p95 / 95 - 1) < 0.19, `${orders.p95} is close to 95`);
  assert.deepEqual([others.endpoint, others.requests], ["GET without a route", 2]);
  // Anyone can send a request with a method of their own.
  await send(["AAAB", "AAAC", "query"].map((one) => request("/m", { "http.request.method": one })));
  assert.deepEqual(
    (await read("/endpoints"))["endpoints"]
      .map((one: any) => [one.endpoint, one.requests])
      .filter(([name]: [string]) => name.endsWith("/m")),
    [
      ["OTHER /m", 2],
      ["QUERY /m", 1],
    ],
  );
  await send([request("/blank")], { "deployment.environment.name": "  " });
  const { endpoints: inProduction } = await read("/endpoints?env=production");
  const blank = inProduction.find((one: { endpoint: string }) => one.endpoint === "GET /blank");
  assert.equal(blank.env, "production");
  const one = await read("/endpoints?release=2.0&env=STAGING&project=test");
  assert.deepEqual(
    one["endpoints"].map((found: { requests: number }) => found.requests),
    [1],
  );
});

test("the details of slow, failed and a few other requests are kept", async (t) => {
  const { store, send, read, traces } = await start(t);
  const many = (count: number, more = {}) =>
    Array.from({ length: count }, () => request("/a", more));
  await send(many(200));
  await store.flush();
  assert.equal(await traces(), 3, "the first ones of an endpoint");
  // What is slow is said by the others, and one that is always slow isn't.
  const [slow, child] = [newTrace(), { ...request("/a"), kind: 1, name: "query" }];
  await send([
    { ...child, traceId: slow, parentSpanId: ID },
    request("/a", { ms: 90, trace: slow }),
  ]);
  const spans = (await read(`/traces/${slow}`))["spans"];
  assert.deepEqual(
    spans.map((span: Record<string, any>) => [
      span["id"],
      span["parent"],
      span["name"],
      span["ms"],
    ]),
    [
      [ID, ID, "query", 5],
      [ID, null, "GET", 90],
    ],
  );
  assert.deepEqual([spans[0].time, spans[0].service], [NOW - 60_000, "shop"]);

  await send(many(150, { status: 503 }));
  await store.flush();
  assert.equal(await traces(), 3 + 1 + 100, "not all of them while everything fails");
  await send([request("/a", { trace: newTrace(500) })]);
  assert.equal(
    (await read(`/traces/${newTrace(500)}`))["spans"].length,
    1,
    "one in 100, by its ID",
  );
  assert.match((await read(`/traces/${newTrace()}`))["error"], /No span of this trace/);
  assert.equal((await read("/endpoints"))["endpoints"][0].requests, 352, "all are counted");
});

test("a trace with an error or a job run in it is kept, up to a limit", async (t) => {
  const { store, send, read, traces } = await start(t);
  await send([request("/a"), request("/a"), request("/a")]);
  const [error, run, log, late, failed] = Array.from({ length: 5 }, () => newTrace());
  const event = { time: NOW, message: "x", data: {} } as const;
  const tell = (kind: "error" | "log", ids: string[]) =>
    store.write(() =>
      store.addEvents(
        1,
        ids.map((trace) => ({ ...event, kind, trace })),
      ),
    );
  await tell("error", [error!.toUpperCase(), failed!]);
  await tell("log", [log!]);
  const ping = { job: "import", env: "production", state: "run", trace: run! } as const;
  await store.write(() => store.ping(1, ping, NOW));
  await send([error, run, log, late].map((trace) => request("/a", { trace })));
  await tell("error", [late!]);
  assert.equal(await traces(), 0, "nothing is written yet");
  const isKept = async (trace?: string) => !(await read(`/traces/${trace}`))["error"];
  assert.deepEqual(await Promise.all([error, run, log, late].map(isKept)), [
    true,
    true,
    false,
    false,
  ]);

  // A failed one is kept anyway, so it takes nobody's place.
  await send([request("/a", { trace: failed, status: 500 })]);
  const loop = Array.from({ length: 510 }, () => newTrace());
  await tell("error", loop);
  await send(loop.slice(0, 300).map((trace) => request("/a", { trace })));
  await send(loop.slice(300).map((trace) => request("/a", { trace })));
  // The failed ones have a limit of their own.
  await send([request("/a", { status: 500 })]);
  const [{ requests, failed: count }] = (await read("/endpoints"))["endpoints"];
  assert.equal(await traces(), 3 + 1 + 2 + 500 + 11, "with a note for each of the others");
  const [kept, left] = [loop[0]!, loop.at(-1)!];
  const linked = await store.keptTraces([kept, left].map((trace) => ({ trace, time: NOW })));
  assert.deepEqual(linked, [kept], "a note alone is no trace");
  assert.deepEqual([requests, count], [3 + 4 + 1 + 510 + 1, 2]);
});

/** A job that runs for long in one trace, which comes in many parts. */
async function startJobs(t: Parameters<typeof start>[0]) {
  const { store, send, read } = await start(t);
  const tell = (kind: "error" | "ping", trace: string, level: string, data = {}) =>
    store.write(() => store.addEvents(1, [{ time: NOW, kind, level, message: "x", data, trace }]));
  const part = (trace: string, name = "step") =>
    send([{ ...request("/a", { trace }), name, kind: 1, attributes: [] }]);
  const run = async (count: number) => {
    const trace = newTrace();
    await tell("ping", trace, "run");
    for (let n = 0; n < count; n++) await part(trace);
    return trace;
  };
  const see = async (trace: string) => {
    await store.flush();
    const { spans = [], cut } = await read(`/traces/${trace}`);
    return { names: spans.map((span: { name: string }) => span.name) as string[], cut };
  };
  return { store, tell, part, run, see };
}

test("long job runs don't take the place of errors", async (t) => {
  const { tell, part, run, see } = await startJobs(t);
  for (let n = 0; n < 2; n++) await run(200);
  const last = await run(110);
  const { names, cut } = await see(last);
  assert.deepEqual([names.length, cut], [100, true], "500 in an hour");
  const error = newTrace();
  await tell("error", error, "error");
  await part(error);
  assert.deepEqual(await see(error), { names: ["step"], cut: undefined });
});

test("a job with an error has the room of a job when errors used up theirs", async (t) => {
  const { tell, part, see } = await startJobs(t);
  for (let n = 0; n < 3; n++) {
    const trace = newTrace();
    await tell("error", trace, "error");
    for (let count = 0; count < 170; count++) await part(trace);
  }
  const [job, error] = [newTrace(), newTrace()];
  await tell("ping", job, "run");
  for (const trace of [job, error]) {
    await tell("error", trace, "error");
    await part(trace);
  }
  assert.deepEqual((await see(job)).names, ["step"]);
  assert.deepEqual((await see(error)).names, []);
});

test("the end of a long job that fails is kept, and its trace says that it is cut", async (t) => {
  for (const [kind, level, data] of [
    ["error", "error"],
    ["ping", "fail"],
    ["ping", "ok", { broke: "rows > 0" }],
  ] as const) {
    const { tell, part, run, see } = await startJobs(t);
    const trace = await run(199);
    assert.equal((await see(trace)).cut, undefined);
    for (let n = 0; n < 5; n++) await part(trace, "late");
    assert.equal((await see(trace)).cut, true);
    await tell(kind, trace, level, data);
    await part(trace, "the job");
    const { names, cut } = await see(trace);
    assert.ok(names.includes("the job"));
    assert.equal(names.filter((name) => name === "late").length, 1);
    assert.deepEqual([names.length, cut], [200, true]);
    // It did that before the end too.
    for (let n = 0; n < 205; n++) await part(trace);
    await tell(kind, trace, level, data);
    await part(trace, "the end");
    assert.ok((await see(trace)).names.includes("the end"));
  }
});

test("a trace that is too long to read whole still has what came at its beginning", async (t) => {
  const { store, tell } = await startJobs(t);
  const trace = newTrace();
  const day = (n: number) => NOW - 3 * 86_400_000 + n * 60_000;
  await store.write(() =>
    store.addEvents(1, [
      { time: day(0), kind: "log", level: "info", message: "it began", data: {}, trace },
      ...Array.from({ length: 205 }, (_, n) => ({
        time: day(n < 5 ? 0 : 2000),
        kind: "trace" as const,
        trace,
        data: { format: "trace", spans: [{ ids: `${ID}-`, at: 0, ms: 1, name: "step" }] },
      })),
      // Where more was left out.
      ...Array.from({ length: 30 }, (_, n) => ({
        time: day(2000 + n * 60),
        kind: "trace" as const,
        level: "cut",
        trace,
      })),
    ]),
  );
  await tell("ping", trace, "ok");
  await store.flush();
  const { spans, cut } = await store.trace(trace);
  assert.deepEqual([spans.length, cut], [200, true]);
  const { events } = await store.belongingTo(trace, spans);
  assert.deepEqual(
    events.map((event) => event.message),
    ["it began", "x"],
  );
});

test("the traces of the latest 10,000 errors of a project are remembered", async (t) => {
  const { store, send, traces } = await start(t);
  await send([request("/a"), request("/a"), request("/a")]);
  const [again, old, last] = [newTrace(), newTrace(), newTrace()];
  for (const trace of [again, old]) store.traces.name(1, trace, true);
  for (let n = 0; n < 9_998; n++) store.traces.name(1, newTrace(), true);
  for (const trace of [again, last, "x".repeat(200)]) store.traces.name(1, trace, true);
  const other = newTrace();
  for (const trace of [other, ...Array.from({ length: 10_001 }, () => newTrace())])
    store.traces.name(2, trace, true);
  await send([again, old, last, other].map((trace) => request("/a", { trace })));
  await store.flush();
  assert.equal(await traces(), 3 + 2);
});

test("the transactions and the spans of Sentry's SDKs count too", async (t) => {
  const { envelope, read } = await start(t);
  const [first, second] = [newTrace(), newTrace()];
  const seconds = NOW / 1000 - 60;
  // As @sentry/node 11.30 sends them, with `traceLifecycle: "static"`.
  const transaction = {
    contexts: {
      trace: { trace_id: first, span_id: ID, op: "http.server", status: "internal_error" },
      response: { status_code: 500 },
    },
    spans: [
      {
        trace_id: first,
        span_id: "a".repeat(16),
        parent_span_id: ID,
        op: "db.query",
        description: `SELECT * FROM users WHERE name = 'Sam Vimes' AND age > 42`,
        start_timestamp: seconds + 0.01,
        timestamp: seconds + 0.02,
        data: { "db.system": "postgresql" },
      },
    ],
    start_timestamp: seconds,
    timestamp: seconds + 0.05,
    type: "transaction",
    transaction: "GET /orders/:id",
    transaction_info: { source: "route" },
    request: { method: "GET" },
    release: "1.0",
    server_name: "pod-1",
    environment: "Test",
  };
  assert.deepEqual(await envelope("transaction", transaction), {});
  await envelope("transaction", {
    ...transaction,
    start_timestamp: seconds + 9,
    timestamp: seconds + 9.05,
    transaction: "/orders/17",
    transaction_info: { source: "url" },
  });
  // And as it sends them otherwise, like version 3 of the Python SDK.
  const values = (all: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(all).map(([name, value]) => [name, { value }]));
  const span = {
    trace_id: second,
    span_id: ID,
    name: "/orders/:id",
    is_segment: true,
    status: "error",
    start_timestamp: seconds,
    end_timestamp: seconds + 0.05,
    attributes: values({
      "sentry.op": "http.server",
      "sentry.segment.name.source": "route",
      "http.request.method": "GET",
      "http.response.status_code": 404,
      "sentry.release": "1.0",
      "sentry.environment": "Test",
      "sentry.sdk.name": "x",
    }),
  };
  assert.deepEqual(await envelope("span", { version: 2, items: [span] }), {});
  assert.deepEqual(await envelope("span", { items: [span, {}] }), { ignored: ["span"] });
  // What it says of the segment's name isn't about the names of others.
  const { is_segment, ...inside } = span;
  assert.ok(is_segment);
  await envelope("span", { items: [{ ...inside, name: "/orders/17" }] });
  // Only what Sentry calls the fault of a caller is none of the server's.
  const failing = (message: string) => ({
    ...span,
    name: "/status",
    attributes: {
      ...span.attributes,
      ...values({ "http.response.status_code": undefined, "sentry.status.message": message }),
    },
  });
  await envelope("span", { items: ["connection refused", "not_found"].map(failing) });
  // Older browser SDKs send one by itself.
  assert.deepEqual(await envelope("span", { ...span, op: "ui.click" }), { ignored: ["span"] });

  const { endpoints } = await read("/endpoints?release=1.0");
  assert.deepEqual(
    endpoints.map((one: Record<string, any>) => [one["endpoint"], one["requests"], one["failed"]]),
    [
      ["GET /orders/:id", 3, 1],
      ["GET without a route", 2, 1],
      ["GET /status", 2, 1],
    ],
  );
  assert.deepEqual([endpoints[0].env, endpoints[0].service], ["test", null]);
  const { spans } = await read(`/traces/${first}`);
  assert.equal(spans[1].name, "SELECT * FROM users WHERE name = ? AND age > ?");
  assert.deepEqual([spans[1].parent, spans[1].ms, spans[0].failed], [ID, 10, true]);
  assert.deepEqual((await read(`/traces/${second}`))["spans"][0].attributes, {
    "sentry.op": "http.server",
    "http.request.method": "GET",
    "http.response.status_code": 404,
  });
});

test("what is kept of a span is short and has no secrets", async (t) => {
  const { store, send, read } = await start(t);
  const trace = newTrace();
  const thrown = attributesOf({
    "exception.type": "TypeError",
    "exception.message": "x",
    "exception.stacktrace": "at y",
  });
  const many = Object.fromEntries(
    Array.from({ length: 99 }, (_, n) => [`n${n}`, "x".repeat(9999)]),
  );
  await send([
    {
      ...request("/a", {
        trace,
        "url.full": "https://shop.example/a?email=hunter2",
        "url.query": "email=hunter2",
        "http.request.header.x-mine": "hunter2",
        password: "hunter2",
        "rpc.method": "to sam@example.com",
        "code.namespace": "x".repeat(9999),
        ...many,
      }),
      name: "GET /a?code=hunter2",
      events: [{ name: "exception", attributes: thrown }],
    },
    request("/a", {
      trace,
      "db.system": "mysql",
      "db.statement": "SELECT 1 FROM a WHERE b = 'hunter2'",
    }),
  ]);
  const [span, query] = (await read(`/traces/${trace}`))["spans"];
  assert.doesNotMatch(JSON.stringify(await store.query("FROM events")), /hunter2|sam@|at y/);
  assert.equal(span.name, "GET /a");
  assert.equal(span.attributes["url.full"], "https://shop.example/a");
  assert.equal(query.attributes["db.statement"], "SELECT ? FROM a WHERE b = ?");
  assert.equal(span.attributes["exception.type"], "TypeError");
  assert.equal(span.leftOut, 103);
  assert.equal(span.attributes["code.namespace"].length, 1000);

  for (const [system, sql, clean] of [
    ["postgresql", `SELECT "a"."b1", c::text FROM t2 WHERE d = $1 AND e = 'x' AND f = -1.5 LIMIT %s`, `SELECT "a"."b1", c::text FROM t2 WHERE d = $1 AND e = ? AND f = -? LIMIT %s`], // prettier-ignore
    ["mysql", "SELECT `a` FROM b WHERE c = 'x' AND d IN (?, :name, @name, 1e5)", "SELECT `a` FROM b WHERE c = ? AND d IN (?, :name, @name, ?)"], // prettier-ignore
    ["microsoft.sql_server", "SELECT [a] FROM b WHERE c = 0x1F", "SELECT [a] FROM b WHERE c = ?"],
    // From here on, what ends a text depends on the database, or it can be one.
    ["postgresql", `SELECT a = 'it''s hunter2'`, "SELECT a = …"],
    ["postgresql", String.raw`SELECT a = E'it\'s hunter2'`, "SELECT a = …"],
    ["postgresql", "SELECT a = $$it's hunter2$$", "SELECT a = …"],
    ["postgresql", `SELECT a = 'hunter2`, "SELECT a = …"],
    ["postgresql", `SELECT a = "it's hunter2"`, "SELECT a = …"],
    ["postgresql", "SELECT a -- it's\n = 'hunter2'", "SELECT a …"],
    ["mysql", String.raw`SELECT a = 'it\'s hunter2'`, "SELECT a = …"],
    ["mysql", `SELECT a = "hunter2"`, "SELECT a = …"],
    ["mysql", "SELECT a # it's\n = 'hunter2'", "SELECT a …"],
    ["mysql", "SELECT `it's` = 'hunter2'", "SELECT …"],
    ["mysql", "SELECT a /* it's */ = 'hunter2'", "SELECT a …"],
    ["oracle", "SELECT a = q'[it's hunter2]'", "SELECT a = …"],
    ["sqlite", `SELECT a = "hunter2"`, "SELECT a = …"],
    ["mssql", "SELECT [it's] = 'hunter2'", "SELECT …"],
    ["mssql", "SELECT [a ' b] = ' hunter2 '", "SELECT …"],
    ["mssql", "SELECT a = $4111", "SELECT a = …"],
    // A secret can stand there without quotes.
    ["mysql", "ALTER USER app IDENTIFIED BY hunter2", "ALTER…"],
    ["postgresql", " set role hunter2", "set…"],
    ["postgresql", "COMMIT", "COMMIT"],
    ["postgresql", "'hunter2'", "…"],
    ["mysql", "SELECT a; ALTER USER app IDENTIFIED BY hunter2", "SELECT a…"],
    ["postgresql", "SELECT a; ", "SELECT a; "],
    ["postgresql", "pg.query:SELECT shop", "pg.query:SELECT shop"],
    // Not SQL, or not known to be.
    ["mongodb", '{"find":"users","filter":{"pin":4111}}', undefined],
    ["redis", "SET a hunter2", undefined],
    ["", "SELECT 1", undefined],
  ] as const)
    assert.equal(withoutValues(sql, system), clean, sql);

  // Nor does the name of a span have what isn't SQL.
  const other = newTrace();
  const commands = [
    { "db.system": "redis", "db.statement": "SET a hunter2" },
    { "db.system": "mongodb", "db.operation": "find", "db.mongodb.collection": "users" },
    { "db.system": "mysql" },
    { "db.query.text": "SELECT hunter2" },
  ].map((more) => ({ ...request("/a", { trace: other, ...more }), name: "SET a 'hunter2'" }));
  await send(commands);
  const { spans } = await read(`/traces/${other}`);
  assert.deepEqual(
    spans.map((one: { name: string }) => one.name),
    ["database", "find users", "SET…", "database"],
  );
  assert.doesNotMatch(JSON.stringify(spans), /hunter2/);

  // Half a key at the end of a long name can't be recognised.
  const third = newTrace();
  const key = `${"x".repeat(185)} AKIA${"ABCDEFGH".repeat(2)}`;
  const long = { trace: third, "db.system": "redis", "db.collection.name": key };
  await send([{ ...request("/long", long), name: "SET a" }]);
  const [cut] = (await read(`/traces/${third}`))["spans"];
  assert.match(cut.name, /^x{185} /);
  assert.doesNotMatch(cut.name, /AKIA/);
});

test("of a span, only attributes that are known are kept, and no address with a query", async (t) => {
  const { store, send, envelope, read } = await start(t);
  const trace = newTrace();
  const long = `${"x".repeat(985)} AKIA${"ABCDEFGH".repeat(2)}`;
  const span = request("/:lang?/about?a=hunter2", {
    trace,
    "code.function.name": long,
    "exception.message": "user?.load is not a function: postgres://app:hunter?2secret@db/shop",
    "url.full": "https://shop.example/a#hunter2",
    "http.target": "/a?hunter2 b",
    "db.name": "shop",
    // These are left out.
    "db.query.parameter.0": "hunter2",
    "cache.key": "session:hunter2",
    "app.count": 1,
  });
  const nested = { kvlistValue: { values: attributesOf({ password: "hunter2" }) } };
  await send([
    {
      ...span,
      name: "GET https://app:hunter?2secret@shop.example/a?hunter2 b",
      attributes: [
        { key: "form", value: nested },
        { key: "rpc.service", value: nested },
        ...span.attributes,
      ],
    },
  ]);
  const [{ name, attributes, leftOut }] = (await read(`/traces/${trace}`))["spans"];
  assert.doesNotMatch(JSON.stringify(await store.query("FROM events")), /hunter|2secret|AKIA/);
  assert.equal(name, "GET https://app:[password removed]@shop.example/a");
  assert.equal(leftOut, 5);
  delete attributes["code.function.name"];
  assert.deepEqual(attributes, {
    "http.request.method": "GET",
    "http.response.status_code": "200",
    "http.route": "/:lang?/about",
    "url.path": "/orders/1234",
    "url.full": "https://shop.example/a",
    "http.target": "/a",
    "exception.message": "user?.load is not a function: postgres://app:[password removed]@db/shop",
    "db.name": "shop",
  });

  const second = newTrace();
  const seconds = NOW / 1000 - 60;
  const spans = [
    ["cache.get", "session:abc123"],
    ["function", "Cart.total"],
    ["middleware.express", "/shop/:id"],
    [undefined, "render the cart"],
    ["http.client", "GET https://a.example/b?c"],
  ].map(([op, description], n) => ({
    span_id: `${n + 1}`.repeat(16),
    op,
    description,
    start_timestamp: seconds + n,
    timestamp: seconds + n + 0.5,
  }));
  await envelope("transaction", {
    contexts: { trace: { trace_id: second, span_id: ID, op: "http.server" } },
    request: { method: "GET" },
    transaction: "/shop/:id",
    start_timestamp: seconds - 1,
    timestamp: seconds + 9,
    spans,
  });
  assert.deepEqual(
    (await read(`/traces/${second}`))["spans"].map((one: { name: string }) => one.name),
    [
      "/shop/:id",
      "cache.get",
      "Cart.total",
      "/shop/:id",
      "render the cart",
      "GET https://a.example/b",
    ],
  );
});

test("a clock that was ahead leaves no counts in the future", async (t) => {
  const { store, read } = await start(t);
  const add = (now: number, endpoint: string) => {
    const one = { trace: newTrace(), env: "production", time: now, spans: [] };
    const requests = [{ endpoint, time: now, ms: 1, hasFailed: false }];
    return store.write(() => store.traces.add(1, [{ ...one, requests }], now));
  };
  await add(NOW, "GET /a");
  await add(NOW + 90 * HOUR, "GET /a");
  await add(NOW + 90 * HOUR, "GET /b");
  await store.write(() => store.tick(NOW + 90 * HOUR));
  // One that comes before the correction is noticed.
  await add(NOW, "GET /a");
  // An hour ahead, which is usual around the end of one, stays.
  await add(NOW + HOUR, "GET /c");
  await store.write(() => store.tick(NOW));
  const { endpoints } = await read("/endpoints");
  assert.deepEqual(endpoints.map((one: any) => [one.endpoint, one.requests]).toSorted(), [
    ["GET /a", 2],
    ["GET /c", 1],
  ]);
  const [ahead] = store.rows("SELECT max(last) AS last FROM endpoints");
  assert.equal(ahead?.["last"], Math.floor(NOW / HOUR) + 1);
  assert.match((await read("/endpoints?hours=169"))["error"], /hours/);
});

test("nobody can fill the disk with counts", async (t) => {
  const { store } = await start(t);
  const add = (now: number, time: number, names: string[], releases: number) =>
    store.write(() =>
      store.traces.add(
        1,
        names.flatMap((endpoint) =>
          Array.from({ length: releases }, (_, n) => ({
            trace: newTrace(),
            env: "production",
            release: `v${n}-`.padEnd(300, "x"),
            time,
            requests: [{ endpoint, time, ms: 1, hasFailed: false }],
            spans: [],
          })),
        ),
        now,
      ),
    );
  const rows = () => Number(store.rows("SELECT count(*) AS n FROM requests")[0]?.["n"]);
  // The hours of the last week, all at once.
  for (let n = 0; n < 168; n++) await add(NOW, NOW - n * HOUR, ["GET /a"], 1);
  assert.equal(rows(), 2);
  assert.equal(store.rows("SELECT max(length(release)) AS n FROM requests")[0]?.["n"], 100);
  for (let n = 1; n <= 24; n++) await add(NOW + n * HOUR, NOW + n * HOUR, ["GET /b"], 2);
  assert.equal((await store.traces.endpoints(NOW - HOUR, {}))[0]?.requests, 168);
  const others = () =>
    store.rows("SELECT count(*) AS n FROM requests WHERE release = 'other'")[0]?.["n"];
  assert.equal(others(), 0);
  // 48 rows in a day are enough for 2 releases in each hour. Then an hour adds one.
  for (let n = 1; n <= 24; n++) await add(NOW + n * HOUR, NOW + n * HOUR, ["GET /c"], 30);
  assert.ok(rows() <= 2 + 48 + 48 + 24, `${rows()} rows`);

  // One that was used long ago is new again.
  const old = Array.from({ length: 1000 }, (_, n) => `GET /old-${n}`);
  await add(NOW, NOW, old, 1);
  const later = NOW + 50 * HOUR;
  await add(later, later, old.map((name) => `${name}-new`), 1); // prettier-ignore
  let counts = 0;
  const real = store.rows.bind(store);
  store.rows = (sql, ...values) => {
    if (sql.includes("FROM endpoints WHERE project = ? AND last")) counts++;
    return real(sql, ...values);
  };
  await add(later, later, old, 1);
  assert.equal(counts, 1, "they are counted once for a message");
  const [found] = await store.traces.endpoints(later, {});
  assert.deepEqual([found?.endpoint, found?.requests], ["other endpoints", 1000]);
});

test("counts from before their total time was kept stay when Hoofbeat is updated", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  t.after(() => rmSync(folder, { recursive: true }));
  let store = await Store.open(folder);
  const request = { endpoint: "GET /a", time: NOW, ms: 100, hasFailed: false };
  const part = { trace: newTrace(), time: NOW, env: "production", requests: [request], spans: [] };
  const read = async () => {
    const [found] = await store.traces.endpoints(NOW - HOUR, {});
    return [found!.requests, found!.total];
  };
  await store.write(() => {
    store.addProject("a");
    store.traces.add(1, [part], NOW);
  });
  assert.deepEqual(await read(), [1, 100]);
  await store.close();
  const old = new DatabaseSync(join(folder, "state.db"));
  const version = Number(old.prepare("PRAGMA user_version").get()?.["user_version"]);
  old.exec(`DROP TABLE vitals; DROP TABLE pages; DROP TABLE points; DROP TABLE series; DROP TABLE streams; ALTER TABLE requests DROP COLUMN ms;
    ALTER TABLE deploys DROP COLUMN told; PRAGMA user_version = ${version - 4}`);
  old.close();
  store = await Store.open(folder);
  assert.deepEqual(await read(), [1, 108]);
  await store.close();
});

test("counts are deleted in steps, so that others get their turn", async (t) => {
  const { store } = await start(t);
  const zeros = Array.from({ length: 33 }, () => 0).join();
  const hour = NOW / HOUR;
  const fill = (project: number, hour: number) =>
    store.write(() => {
      const sql =
        "INSERT INTO endpoints (project, env, service, name, last) VALUES (?, 'x', '', ?, ?)";
      for (let n = 0; n < 40; n++) {
        const id = store.run(sql, project, `GET /${last++}`, Math.floor(hour)).lastInsertRowid;
        store.run(
          `INSERT INTO requests WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
           SELECT ?, ? - i, 'a', 0, ${zeros}, 0 FROM n`,
          id,
          Math.floor(hour),
        );
      }
    });
  const rows = () => Number(store.rows("SELECT count(*) AS n FROM requests")[0]?.["n"]);
  /** The most rows that go between two turns of others. */
  const most = async (work: Promise<unknown>) => {
    let [before, largest, isDone] = [rows(), 0, false];
    void work.finally(() => (isDone = true));
    while (!isDone) {
      await store.write(() => {
        largest = Math.max(largest, before - rows());
        before = rows();
      });
    }
    await work;
    return largest;
  };
  await store.write(() => store.addProject("other"));
  await fill(1, hour);
  await fill(2, hour);
  const old = await most(store.prune(90, NOW + 90 * 24 * HOUR - 500 * HOUR));
  assert.equal(rows(), 2 * 40 * 500);
  assert.ok(old < 60_000, `${old} at once`);
  await fill(1, hour);
  assert.ok((await most(store.removeEnvironment(1, "x"))) < 60_000);
  assert.equal(rows(), 40 * 500, "of the other project");
  await fill(1, hour);
  assert.ok((await most(store.removeProject(1))) < 60_000);
  assert.equal(rows(), 40 * 500);
});

test("what OpenTelemetry's Node SDK sends for Express and pg has good names", async (t) => {
  const { send, read } = await start(t);
  const trace = newTrace();
  const root = { "url.path": "/", "url.query": "q=1", "url.scheme": "http" };
  const query = (spanId: string, name: string, text: string) => ({
    ...request(undefined, { trace }),
    spanId,
    name: `pg.query:${name} postgres`,
    kind: 3,
    attributes: attributesOf({ "db.system.name": "postgresql", "db.query.text": text }),
  });
  await send([
    // Express has no route for "/" when there is a query.
    { ...request(undefined, { trace, status: 500, ...root }), name: "GET" },
    query("1".repeat(16), "BEGIN", "BEGIN"),
    query("2".repeat(16), "SELECT", "SELECT name FROM orders WHERE id = $1"),
    query("3".repeat(16), "SET", "SET app.key = 'hunter2'"),
  ]);
  // Older ones have the query in the address, and a route that is known is the better name.
  await send([
    request(undefined, { "url.path": undefined, "http.target": "/?token=hunter2" }),
    request("/:lang?", root),
    request(undefined, { "url.path": "//", "http.target": "/" }),
  ]);
  const { endpoints } = await read("/endpoints");
  assert.deepEqual(endpoints.map((one: any) => [one.endpoint, one.requests]).toSorted(), [
    ["GET /", 2],
    ["GET /:lang?", 1],
    ["GET without a route", 1],
  ]);
  const { spans } = await read(`/traces/${trace}`);
  assert.deepEqual(
    spans.map((one: { name: string }) => one.name),
    ["GET", "pg.query:BEGIN…", "pg.query:SELECT postgres", "pg.query:SET…"],
  );
});

test("the pattern of an address is kept as it is", async (t) => {
  const { send, read } = await start(t);
  const routes = [
    "/:lang?/about",
    "PostsController#index",
    "^(?P<token>[^/]+)/$",
    "/reset/<token>/new",
    "/reset/{token:str}/new",
  ];
  await send(routes.map((route) => request(route)));
  const { endpoints } = await read("/endpoints");
  assert.deepEqual(
    endpoints.map((one: { endpoint: string }) => one.endpoint).toSorted(),
    routes.map((route) => `GET ${route}`).toSorted(),
  );
});

test("a framework's span inside that of the server is the same request", async (t) => {
  const { send, read } = await start(t);
  const trace = newTrace();
  const [outer, inner, call] = ["a", "b", "c"].map((id) => id.repeat(16));
  const own = (route: string | undefined, spanId: unknown, parentSpanId?: unknown) => ({
    ...request(route, { trace, status: route ? 500 : 200 }),
    spanId,
    parentSpanId,
  });
  await send([
    own("/shop/[id]", inner, outer),
    own(undefined, outer),
    // The app calls itself, which is another request.
    { ...own(undefined, call, inner), kind: 3 },
    own("/api", "d".repeat(16), call),
    // Those of middleware are in between.
    own("/deep", "1".repeat(16), "2".repeat(16)),
    { ...own(undefined, "2".repeat(16), "3".repeat(16)), kind: 1 },
    { ...own(undefined, "3".repeat(16), "4".repeat(16)), kind: 1 },
    own(undefined, "4".repeat(16)),
    // These go round in a circle.
    own("/circle", "5".repeat(16), "6".repeat(16)),
    { ...own(undefined, "6".repeat(16), "7".repeat(16)), kind: 1 },
    { ...own(undefined, "7".repeat(16), "6".repeat(16)), kind: 1 },
  ]);
  const { endpoints } = await read("/endpoints");
  assert.deepEqual(
    endpoints.map((one: any) => [one.endpoint, one.requests, one.failed]).toSorted(),
    [
      ["GET /api", 1, 1],
      ["GET /circle", 1, 1],
      ["GET /deep", 1, 0],
      ["GET /shop/[id]", 1, 0],
    ],
  );
});

test("a long trace is kept in several events, and a very long one says that it is cut", async (t) => {
  const { store, send, read } = await start(t);
  const trace = newTrace();
  const names = "code.namespace code.filepath code.function rpc.service rpc.method thread.name";
  const long = Object.fromEntries(names.split(" ").map((name) => [name, "é".repeat(999)]));
  await send(Array.from({ length: 30 }, () => request("/a", { trace, ...long })));
  const { spans, cut } = await read(`/traces/${trace}`);
  assert.deepEqual([spans.length, cut], [30, undefined]);
  for (const { attributes } of spans)
    for (const [name, value] of Object.entries(long)) assert.equal(attributes[name], value);

  const other = newTrace();
  const event = { time: NOW, kind: "trace" as const, trace: other };
  const data = { spans: [{ ids: `${ID}-`, at: 0, name: "x", ms: 1, attributes: {} }] };
  const add = (count: number) =>
    store.write(() => store.addEvents(1, Array(count).fill({ ...event, data })));
  await add(200);
  assert.equal((await read(`/traces/${other}`))["cut"], undefined);
  await add(1);
  const most = await read(`/traces/${other}`);
  assert.deepEqual([most["spans"].length, most["cut"]], [200, true]);
});

test("bad and too many spans are refused, and names have a limit", async (t) => {
  const { store, send, read, traces } = await start(t);
  const [status, { error }] = await send([], {}, "application/x-protobuf");
  assert.equal(status, 415);
  assert.match(error, /OTEL_EXPORTER_OTLP_PROTOCOL=http\/json, or in Python .*=otlp_json_http/);
  const good = request("/a");
  const [, answer] = await send([
    good,
    ...[{ traceId: "x" }, { spanId: "0".repeat(16) }, { endTimeUnixNano: "1" }].map((bad) => ({
      ...good,
      ...bad,
    })),
  ]);
  assert.equal(answer.partialSuccess.rejectedSpans, "3");
  assert.match(answer.partialSuccess.errorMessage, /3 spans have no valid IDs or times/);
  assert.equal((await send(Array.from({ length: 10_001 }, () => ({}))))[0], 413);

  for (let n = 0; n < 12; n++) await send([request("/a")], { "service.version": `v${n}` });
  assert.equal((await read("/endpoints?release=other"))["endpoints"][0].requests, 3);

  const names = (from: number) =>
    Array.from({ length: 1000 }, (_, n) => request(`/user-${from + n}/x`));
  await send(names(0));
  await send(names(1000));
  await send([request("/a")]);
  const { endpoints } = await read("/endpoints?limit=1000");
  assert.equal(endpoints.length, 1000, "the last 1 is behind the limit of the answer");
  assert.deepEqual([endpoints[0].endpoint, endpoints[0].requests], ["other endpoints", 1001]);
  assert.equal(endpoints[0].env, null);
  assert.deepEqual(store.environments(1), ["production"]);
  const { endpoints: here } = await read("/endpoints?env=production&limit=1");
  assert.equal(here[0].endpoint, "other endpoints", "they can be from this one");
  assert.deepEqual([endpoints[1].endpoint, endpoints[1].requests], ["GET /a", 14]);
  assert.equal(await traces(), 3 + 999 + 3, "a flood of names doesn't fill the disk");
  const told = store.issues("open");
  assert.deepEqual([told.length, told[0]?.count], [1, 1]);
  assert.match(told[0]?.title ?? "", /More than 1000 endpoints were used in a day/);
  // Marked as fixed, it is tried again in an hour, but not with each request.
  await store.write(() => {
    store.run("UPDATE issues SET status = 'fixed', changed = ?", NOW);
    store.run("DELETE FROM meta WHERE name LIKE 'told endpoints%'");
  });
  const before = store.pending();
  for (let n = 0; n < 5; n++) await send([request(`/late-${n}`)]);
  const written = store.pending() - before;
  assert.equal(written, 1, "only the warning");
});

test("traces go when they are old, and never cost an error its place", async (t) => {
  const { store, send, read, traces } = await start(t);
  const add = (count: number, kind: "trace" | "error", seconds = 0) =>
    store.write(() =>
      store.addEvents(
        1,
        Array.from({ length: count }, () => ({
          time: NOW + seconds,
          kind,
          trace: newTrace(),
          type: kind,
          data: { spans: [], x: Array.from({ length: 300 }, () => Math.random()) },
        })),
      ),
    );
  await add(4000, "error");
  await add(3000, "trace", 1);
  await store.flush();
  await store.query("CHECKPOINT");
  const count = async (kind: string) =>
    Number(
      (await store.query("SELECT count(*) AS n FROM events WHERE kind = $1", [kind]))[0]?.["n"],
    );
  const [size] = await store.query(
    "SELECT used_blocks * block_size AS n FROM pragma_database_size()",
  );
  await store.makeRoom(NOW, Number(size?.["n"]) * 0.7);
  await store.flush();
  assert.ok((await count("trace")) < 3000);
  assert.equal(await count("error"), 4001, "with the one that says it, though they hold the most");
  assert.equal(store.cutUntil(1), 0, "no error is missing from what is usual");
  await store.query(
    "DELETE FROM events WHERE kind = 'trace' AND seq < (SELECT max(seq) - 20 FROM events WHERE kind = 'trace')",
  );
  await store.makeRoom(NOW, 1);
  const left = await count("error");
  assert.ok(left < 4001, "a few traces don't save a flood of errors");
  // Each project has less than 1% in traces, but not all of them together, and one round cuts all.
  await add(40, "trace");
  await store.write(() => ["b", "c", "d", "e", "f", "g", "h"].map((one) => store.addProject(one)));
  await store.flush();
  await store.query("UPDATE events SET project = 1 + seq % 8 WHERE kind = 'trace'");
  const had = await count("trace");
  await store.makeRoom(NOW, 1);
  assert.ok((await count("trace")) <= had / 2 + 1, `${await count("trace")} of ${had}`);
  assert.equal(await count("error"), left);

  await send([request("/a")]);
  await store.flush();
  const wanted = { from: 0, to: NOW + HOUR };
  const found = await store.search(wanted, 5000);
  assert.ok(found.length && found.every(({ kind }) => kind !== "trace"));
  const near = await store.around({ ...found.at(-1)!, time: NOW + 1 }, HOUR);
  assert.ok(near.length && near.every(({ kind }) => kind !== "trace"));

  await send([request("/b")], { "deployment.environment": "Preview" });
  assert.deepEqual(store.environments(1), ["preview", "production"]);
  await store.removeEnvironment(1, "preview");
  const names = async () =>
    (await read("/endpoints"))["endpoints"].map((one: { endpoint: string }) => one.endpoint);
  assert.deepEqual(await names(), ["GET /a"]);
  await store.prune(1, NOW + 26 * HOUR);
  assert.deepEqual([await names(), await traces()], [[], 0]);
  assert.deepEqual(store.rows("SELECT 1 FROM endpoints UNION SELECT 1 FROM requests"), []);
});
