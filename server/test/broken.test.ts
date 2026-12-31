// Broken input for everything that others can send to, for a set time. Set BROKEN_SECONDS for a
// longer run, and BROKEN_SEED to a number that a failed run printed to repeat it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import { Store } from "../src/store.ts";

const SECONDS = Number(process.env["BROKEN_SECONDS"] ?? 3);
const SEED = Number(process.env["BROKEN_SEED"] ?? Date.now() % 1e9);

/** Numbers that are the same for the same seed (mulberry32). */
function dice(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (most: number) => Math.floor(next() * most);
  const one = <T>(items: readonly T[]) => items[below(items.length)] as T;
  return { below, one };
}

const TEXTS = `__proto__ constructor % %00 NaN 0x1f 1e9 '"\` -- ../../etc/passwd <script> \${x} 💥
9999-99-99T99:99:99Z Mars/Phobos`.split(/\s/);
const ODD: unknown[] = [
  TEXTS,
  [null, true, 0, -1, 1.5, 1e308, -1e21, 2 ** 53, "", " ", "\0", "\ud800"],
  ["* * * * *", "*/0 * * * *", "every 0 seconds", "x".repeat(5000), "(".repeat(500)],
  ["a@".repeat(500), [], {}, [[]], [null], { a: null }],
  // String() and Number() throw for these.
  [{ toString: 1 }, { valueOf: 1, toString: 1 }] as unknown[],
].flat();
type Dice = ReturnType<typeof dice>;

/** A copy with something else at one or two places. */
function changed(value: unknown, roll: Dice): unknown {
  if (typeof value !== "object" || value === null || roll.below(4) === 0) return roll.one(ODD);
  const copy = structuredClone(value) as Record<string, unknown>;
  const key = roll.one(Object.keys(copy));
  if (key === undefined) return roll.one(ODD);
  const what = roll.below(12);
  if (what === 0 && !Array.isArray(copy)) delete copy[key];
  else if (what === 1 && Array.isArray(copy)) copy.push(...(copy as unknown[]));
  else if (what === 2 && !Array.isArray(copy))
    // A plain copy[name] would set the prototype for "__proto__".
    return Object.fromEntries([...Object.entries(copy), [roll.one(TEXTS), copy[key]]]);
  else copy[key] = changed(copy[key], roll);
  return copy;
}

/** Bytes that are cut off, doubled or replaced. */
function damaged(body: Buffer, roll: Dice): Buffer {
  const at = roll.below(body.length + 1);
  const what = roll.below(4);
  if (what === 0) return body.subarray(0, at);
  if (what === 1) return Buffer.concat([body.subarray(0, at), body.subarray(roll.below(at + 1))]);
  const copy = Buffer.from(body);
  for (let i = 0; i <= roll.below(5); i++)
    if (copy.length) copy[roll.below(copy.length)] = roll.below(256);
  return copy;
}

/** As JSON, for each value inside of this one: the same with `odd` there, and with it as __proto__. */
function* everywhere(value: unknown, odd: string): Generator<string> {
  yield odd;
  if (typeof value !== "object" || value === null) return;
  const all = Object.entries(value).filter(([, one]) => one !== undefined);
  const isList = Array.isArray(value);
  const print = (parts: [string, string][]) =>
    isList
      ? `[${parts.map(([, one]) => one).join()}]`
      : `{${parts.map(([name, one]) => `${JSON.stringify(name)}:${one}`).join()}}`;
  const same = all.map(([name, one]): [string, string] => [name, JSON.stringify(one)]);
  for (const [at, [name, one]] of all.entries())
    for (const text of everywhere(one, odd)) yield print(same.with(at, [name, text]));
  if (!isList) yield print([...same, ["__proto__", odd]]);
}
/** JSON that is read into something that breaks whoever takes it for text or a number. */
const HOSTILE = [
  `{"toString":1} {"valueOf":1} {"toString":1,"valueOf":1} {"toString":{},"valueOf":null}`,
  `{"__proto__":1} {"__proto__":{"toString":1}} {"constructor":1} {"toJSON":1} {"length":1e9}`,
  `[[[[]]]] [[{"toString":1}]] [{"toString":1}] {"value":{"toString":1}} {"stringValue":{"toString":1}}`,
  `1e999 -1e999 1e308 -1e308 8.64e15 -1 0 null true "NaN" "Infinity" "-Infinity" "1e999" "-1" ""`,
  String.raw`"\u0000" "\ud800" "__proto__" ${"[".repeat(20_000)}${"]".repeat(20_000)}`,
  `${'{"arrayValue":{"values":['.repeat(20_000)}${"]}}".repeat(20_000)}`,
].flatMap((line) => line.split(" "));

const now = () => new Date().toISOString();
const EVENT = {
  event_id: "a".repeat(32),
  timestamp: now(),
  platform: "node",
  level: "error",
  release: "1.0.0",
  environment: "production",
  transaction: "GET /cart",
  fingerprint: ["{{ default }}", "x"],
  tags: { a: "b" },
  user: { id: "1", email: "sam@shop.example", ip_address: "203.0.113.9" },
  request: { url: "https://shop.example/?a=1", method: "GET", headers: [["Cookie", "a=1"]] },
  breadcrumbs: { values: [{ timestamp: 1, message: "x", data: { a: 1 } }] },
  contexts: { trace: { trace_id: "b".repeat(32), span_id: "c".repeat(16) } },
  exception: {
    values: [
      {
        type: "TypeError",
        value: "x is undefined",
        mechanism: { handled: false, type: "onerror" },
        stacktrace: {
          frames: [{ filename: "/app/a.js", function: "f", lineno: 1, colno: 2, in_app: true }],
        },
      },
    ],
  },
};
const ATTRS = { release: "1.0", environment: "production" };
const SESSION = {
  sid: "a",
  init: true,
  status: "ok",
  started: "2026-12-24T10:00:00Z",
  attrs: ATTRS,
};
const SESSIONS = {
  aggregates: [{ started: SESSION.started, exited: 5, crashed: 1 }],
  attrs: ATTRS,
};
const CHECK_IN = {
  check_in_id: "d".repeat(32),
  monitor_slug: "export",
  status: "in_progress",
  duration: 1.5,
  monitor_config: {
    schedule: { type: "crontab", value: "0 2 * * *", unit: "day" },
    checkin_margin: 3,
    max_runtime: 10,
    timezone: "Europe/Amsterdam",
  },
};
const LOGS = {
  resourceLogs: [
    {
      resource: { attributes: [{ key: "service.name", value: { stringValue: "shop" } }] },
      scopeLogs: [
        {
          logRecords: [
            {
              timeUnixNano: String(Date.now() * 1e6),
              severityNumber: 17,
              body: { stringValue: "failed" },
              attributes: [{ key: "exception.type", value: { stringValue: "TypeError" } }],
              traceId: "b".repeat(32),
            },
          ],
        },
      ],
    },
  ],
};
/** One of those whose details are always kept. */
const TRACE = "b".repeat(24) + "0".repeat(8);
const SPAN = {
  traceId: TRACE,
  spanId: "c".repeat(16),
  parentSpanId: "d".repeat(16),
  name: "GET",
  kind: 2,
  startTimeUnixNano: String(Date.now() * 1e6),
  endTimeUnixNano: String(Date.now() * 1e6 + 1e6),
  attributes: [
    { key: "http.request.method", value: { stringValue: "GET" } },
    { key: "http.route", value: { stringValue: "/a" } },
    { key: "db.statement", value: { stringValue: "SELECT 'a'" } },
  ],
  events: [
    {
      name: "exception",
      attributes: [{ key: "exception.type", value: { stringValue: "TypeError" } }],
    },
  ],
  status: { code: 2 },
};
const TRACES = {
  resourceSpans: [
    { ...LOGS.resourceLogs[0], scopeLogs: undefined, scopeSpans: [{ spans: [SPAN] }] },
  ],
};
const TRANSACTION = {
  ...EVENT,
  contexts: {
    trace: {
      trace_id: TRACE,
      span_id: "c".repeat(16),
      op: "http.server",
      status: "ok",
      data: { "http.route": "/a" },
    },
    response: { status_code: 200 },
  },
  start_timestamp: 1,
  timestamp: 2,
  transaction_info: { source: "route" },
  spans: [
    {
      span_id: "d".repeat(16),
      parent_span_id: "c".repeat(16),
      start_timestamp: 1,
      timestamp: "1970-01-01T00:00:02Z",
      description: "SELECT 1",
      op: "db.query",
      status: "ok",
      data: { "db.system": "postgresql", "db.collection.name": "a", "db.statement": "SELECT 1" },
    },
  ],
};
const SPANS = {
  items: [
    {
      trace_id: TRACE,
      span_id: "c".repeat(16),
      parent_span_id: "d".repeat(16),
      name: "GET /a",
      is_segment: true,
      status: "error",
      start_timestamp: 1,
      end_timestamp: 2,
      attributes: {
        "sentry.op": { value: "http.server" },
        "http.request.method": { value: "GET" },
        "http.response.status_code": { value: 500 },
        "sentry.segment.name.source": { value: "route" },
        "sentry.status.message": { value: "x" },
        "sentry.environment": { value: "production" },
        "sentry.release": { value: "1.0" },
        "db.system": { value: "mysql" },
        "db.query.text": { value: "SELECT 1" },
      },
    },
  ],
};
/** Each part that is read of an error in a browser. */
const PAGE = {
  ...EVENT,
  platform: "javascript",
  logentry: { message: "a %s", formatted: "a b", params: ["b"] },
  request: { url: "https://shop.example/", headers: { "User-Agent": "Mozilla/5.0" } },
};
const GITHUB = {
  deployment_status: {
    state: "success",
    log_url: "https://ci.example/7",
    created_at: "2026-12-24T10:00:00Z",
  },
  deployment: { sha: "abc", environment: "staging", creator: { login: "kim" } },
  repository: { html_url: "https://github.com/a/b" },
};
const MAP = {
  version: 3,
  file: "a.js",
  sources: ["a.ts"],
  names: ["f"],
  mappings: "AAAA,CAAC;AACD",
};
const DEPLOY = {
  release: "1.0.0",
  environment: "production",
  commits: [{ id: "abc", author: "Sam", message: "x", parents: ["abd"] }],
};
const CALLS = {
  search_events: { text: "x", kind: "error", env: "production", from: now(), limit: 5 },
  list_jobs: { status: "ok" },
  set_job: { name: "nightly", project: "test", schedule: "0 2 * * *", grace: 60, by: "Sam" },
};
const INCIDENT = { title: "x", text: "y", state: "resolved", affects: null };
const PING = { state: "ok", schedule: "0 2 * * *", timezone: "Europe/Amsterdam", grace: "60" };
const PLACE = { run: "1", metric: "rows:5", env: "production", series: "a" };

test("broken input is answered, and never as a fault of the server", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(join(folder, "default"));
  await store.write(() => store.addProject("test"));
  const key = store.projects()[0]!.keys[0]!.key;
  const alerts = new Alerts(store, []);
  const server = serve(store, alerts, "admin", new URL("http://localhost")).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  // What the server doesn't expect, it prints.
  const errors: unknown[] = [];
  t.mock.method(console, "error", (...all: unknown[]) => void errors.push(all));

  const project = { authorization: `Bearer ${key}` };
  const admin = { authorization: "Bearer admin", "content-type": "application/json" };
  const item = (type: string, value: unknown) =>
    [{ event_id: EVENT.event_id, sent_at: now() }, { type }, value]
      .map((one) => JSON.stringify(one))
      .join("\n");
  const roll = dice(SEED);
  const json = { "content-type": "application/json" };
  const agent = { ...json, authorization: `Bearer ${agentToken("admin", "setup")}` };
  const owner = store.deployKey(key);
  /** Where each thing goes, and what is right there. A list of lines isn't JSON as a whole. */
  const all: [string, Record<string, string>, unknown, ((value: unknown) => string)?][] = [
    [`/api/1/envelope/?sentry_key=${key}`, {}, EVENT, (value) => item("event", value)],
    [`/api/1/envelope/?sentry_key=${key}`, {}, CHECK_IN, (value) => item("check_in", value)],
    [`/api/1/envelope/?sentry_key=${key}`, {}, SESSION, (value) => item("session", value)],
    [`/api/1/envelope/?sentry_key=${key}`, {}, SESSIONS, (value) => item("sessions", value)],
    ["/v1/sessions", { authorization: `Bearer ${key}` }, { release: "1.0", crashed: true }],
    ["/v1/logs", { ...project, ...json }, LOGS],
    ["/v1/traces", { ...project, ...json }, TRACES],
    [`/api/1/envelope/?sentry_key=${key}`, {}, TRANSACTION, (value) => item("transaction", value)],
    [`/api/1/envelope/?sentry_key=${key}`, {}, SPANS, (value) => item("span", value)],
    [`/sourcemaps/${owner}/1.0.0?file=a.js`, {}, MAP],
    [`/deploy/${owner}/1.0.0`, {}, DEPLOY],
    ["/api/v1/incidents", admin, INCIDENT],
    ...Object.entries(CALLS).map(([name, given]): [string, Record<string, string>, unknown] => {
      const params = { name, arguments: given };
      return ["/mcp", agent, { jsonrpc: "2.0", id: 1, method: "tools/call", params }];
    }),
  ];
  const reads: [string, Record<string, string>][] = [
    [`/p/${key}/job`, PING],
    [`/p/${key}/job`, PLACE],
    ["/api/v1/events", { kind: "error", limit: "5" }],
    ["/api/v1/issues", { status: "open", limit: "5" }],
    ["/api/v1/activity", { before: "5", limit: "5" }],
    ["/api/v1/deploys", { env: "production", project: "test" }],
  ];
  const send = async (path: string, headers: Record<string, string>, body?: Buffer) => {
    const response = await fetch(origin + path, {
      headers,
      ...(body && { method: "POST", body: new Uint8Array(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, text: await response.text() };
  };
  // What is right is taken, so that what is broken gets as far.
  for (const [path, headers, value, print = JSON.stringify] of all) {
    const { status, text } = await send(path, headers, Buffer.from(print(value)));
    assert.ok(status < 300 && !text.includes('"isError":true'), `${path}: ${status} ${text}`);
  }
  for (const [path, query] of reads) {
    const { status, text } = await send(`${path}?${new URLSearchParams(query).toString()}`, admin);
    assert.ok(status < 300, `${path}: ${status} ${text}`);
  }

  const post = () => {
    const [path, headers, value, print = JSON.stringify] = roll.one(all);
    let body: Buffer = Buffer.from(print(changed(value, roll)) ?? "");
    if (roll.below(3) === 0) body = damaged(body, roll);
    if (!path.includes("envelope") || roll.below(3)) return [path, headers, body] as const;
    body = gzipSync(body);
    if (roll.below(3) === 0) body = damaged(body, roll);
    return [path, { ...headers, "content-encoding": "gzip" }, body] as const;
  };
  const read = () => {
    if (roll.below(8) === 0) return [`/p/${key}/${encode(roll.one(ODD))}/`, {}] as const;
    const [path, query] = roll.one(reads);
    const name = roll.one(Object.keys(query));
    const given = Object.entries(query).filter(([one]) => one !== name);
    return [
      `${path}?${new URLSearchParams(given).toString()}&${name}=${encode(roll.one(ODD))}`,
      admin,
    ] as const;
  };
  t.diagnostic(`Seed ${SEED}`);
  const until = Date.now() + SECONDS * 1000;
  let sent = 0;
  while (Date.now() < until) {
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const [path, headers, body] = roll.below(3) ? post() : read();
        const what = `${path} ${body?.toString("latin1").slice(0, 2000) ?? ""} (seed ${SEED})`;
        const { status } = await send(path, headers, body).catch((cause: unknown) => {
          throw new Error(`No answer for ${what}`, { cause });
        });
        sent++;
        assert.ok(status < 500, `${status} for ${what} ${String(errors.at(-1))}`);
      }),
    );
    await store.write(() => store.tick(Date.now()));
  }
  await store.flush();
  assert.deepEqual(errors, [], `seed ${SEED}`);
  t.diagnostic(`${sent} requests, seed ${SEED}, ${store.jobs().length} jobs`);
  // What is right still arrives, and pages show what came before.
  assert.equal((await send(`/p/${key}/last?state=ok`, {})).status, 202);
  for (const path of ["events", "issues", "deploys", "alerts", "incidents"]) {
    const { status, text } = await send(`/api/v1/${path}`, admin);
    assert.equal(status, 200, `${path}: ${text}`);
  }
});

const encode = (value: unknown) =>
  encodeURIComponent((typeof value === "string" ? value : JSON.stringify(value)).toWellFormed());

test("nothing that is sent costs what comes with it, whatever is in it", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(join(folder, "default"));
  await store.write(() => store.addProject("test"));
  const key = store.projects()[0]!.keys[0]!.key;
  const alerts = new Alerts(store, []);
  const server = serve(store, alerts, "admin", new URL("http://localhost")).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const printed: unknown[] = [];
  t.mock.method(console, "error", (...all: unknown[]) => void printed.push(all));

  const headers = { "content-type": "application/json", authorization: `Bearer ${key}` };
  const post = async (path: string, body: string, isRefusable = false, more = {}) => {
    const all = { ...headers, ...more };
    const response = await fetch(origin + path, { method: "POST", headers: all, body });
    const text = await response.text();
    const isFine = response.status < (isRefusable ? 500 : 300);
    assert.ok(isFine, `${path}: ${response.status} ${text} for ${body.slice(0, 3000)}`);
    return text;
  };
  const beside = `{"type":"event"}\n${JSON.stringify({ ...EVENT, exception: { values: [{ type: "Beside" }] } })}`;
  let errors = 0;
  const envelope = (head: string, payload: string) => {
    const parts = [`${head}\n${payload}`, beside];
    if (errors++ % 2) parts.reverse();
    return post(`/api/1/envelope/?sentry_key=${key}`, ["{}", ...parts].join("\n"));
  };
  await envelope("{}", "{}");
  const all: (() => Promise<unknown>)[] = [];
  const items = Object.entries({
    transaction: TRANSACTION,
    span: SPANS,
    event: PAGE,
    check_in: CHECK_IN,
    session: SESSION,
    sessions: SESSIONS,
  });
  const [group] = LOGS.resourceLogs;
  const [log] = group!.scopeLogs[0]!.logRecords;
  const said = [{ key: "exception.type", value: { stringValue: "Beside" } }];
  const near = JSON.stringify({ ...log, attributes: said });
  const owner = store.deployKey(key);
  const github = { "x-github-event": "deployment_status" };
  const places = { ...PING, numbers: { rows: 5 }, rules: ["rows > 1"], run: "1", message: "x" };
  const others: [string, unknown, object?][] = [
    ["/v1/traces", TRACES],
    ["/v1/logs", LOGS],
    ["/v1/sessions", { release: "1.0", env: "a", crashed: true }],
    [`/p/${key}/job`, places],
    [`/deploy/${owner}`, DEPLOY],
    [`/deploy/${owner}`, GITHUB, github],
    [`/sourcemaps/${owner}/1.0.0?file=a.js`, { ...MAP, sourceRoot: "a" }],
  ];
  for (const odd of HOSTILE) {
    for (const [type, value] of items)
      for (const payload of everywhere(value, odd))
        all.push(async () => {
          const answer = await envelope(JSON.stringify({ type }), payload);
          // These need nothing, so they are always stored.
          if (type.startsWith("event") || type.startsWith("session")) assert.equal(answer, "{}");
        });
    for (const [path, value, more] of others)
      for (const body of everywhere(value, odd)) all.push(() => post(path, body, true, more));
    for (const record of everywhere(log, odd)) {
      errors++;
      const body = `{"resourceLogs":[{"scopeLogs":[{"logRecords":[${record},${near}]}]}]}`;
      all.push(() => post("/v1/logs", body));
    }
  }
  // An item that says a wrong length can't be told from the next one, but these are no length.
  for (const odd of HOSTILE.filter((one) => /^[[{]/.test(one)))
    for (const head of [`{"type":"span","length":${odd}}`, `{"type":${odd}}`])
      all.push(() => envelope(head, JSON.stringify(SPANS)));
  const cases = all.length;
  // A failed one stops the others, as the server is closed after it.
  const failed: unknown[] = [];
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      for (let next = all.pop(); next && !failed.length; next = all.pop())
        await next().catch((error: unknown) => failed.push(error));
    }),
  );
  if (failed.length) throw failed[0];
  assert.deepEqual(printed, []);
  const counts = () =>
    store.issues("open", { text: "Beside" }).reduce((sum, { count }) => sum + count, 0);
  assert.equal(counts(), errors);
  await store.flush();
  const [stored] = await store.query("SELECT count(*)::INT AS n FROM events WHERE type = 'Beside'");
  assert.equal(stored?.["n"], errors);
  t.diagnostic(`${cases} cases, ${errors} of them with an error`);
  // One that can't be read is named, and says why. By itself, it is refused.
  const answerOf = async (path: string, body: string) => {
    const response = await fetch(origin + path, { method: "POST", headers, body });
    return [response.status, await response.json()];
  };
  const to = `/api/1/envelope/?sentry_key=${key}`;
  for (const [type, payload, why] of [
    ["event", "{", "The body is not valid JSON."],
    ["session", "{", "The body is not valid JSON."],
    [
      "check_in",
      '{"monitor_slug":"a","status":"what sam@example.com"}',
      'Unknown state "what [email]". Use run, ok, fail or log.',
    ],
  ] as const) {
    const head = JSON.stringify({ type });
    const { warnings, ignored } = JSON.parse(await envelope(head, payload)) as Record<string, any>;
    assert.deepEqual(ignored, [type]);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].replace(/\[email \w+\]/, "[email]"), why);
    const [status, { error }] = (await answerOf(to, `{}\n${head}\n${payload}`)) as [number, any];
    assert.equal(status, 400);
    assert.equal(error, why.replace("[email]", "sam@example.com"));
  }

  // Also when the fault is in the store itself.
  const add = store.traces.add.bind(store.traces);
  t.mock.method(store.traces, "add", (...given: Parameters<typeof add>) => {
    add(...given);
    throw new Error("a fault");
  });
  const counted = async () =>
    (await store.traces.endpoints(0, {})).reduce((sum, { requests }) => sum + requests, 0);
  const before = await counted();
  assert.ok(before > 0);
  const spans = JSON.stringify(SPANS);
  assert.deepEqual(JSON.parse(await envelope('{"type":"span"}', spans)), {
    warnings: ["Hoofbeat could not store a part of this."],
    ignored: ["span"],
  });
  const fault = [500, { error: "Hoofbeat could not handle this request." }];
  assert.deepEqual(await answerOf(to, `{}\n{"type":"span"}\n${spans}`), fault);
  assert.deepEqual(await answerOf("/v1/traces", JSON.stringify(TRACES)), fault);
  // A refusal beside it doesn't hide it.
  const bad = '{"type":"check_in"}\n{"monitor_slug":"a","status":"what"}';
  assert.deepEqual(await answerOf(to, `{}\n${bad}\n{"type":"span"}\n${spans}`), fault);
  assert.equal(counts(), errors);
  assert.equal(await counted(), before);
  assert.equal(printed.length, 4);

  // A project can have 50 environments, and new jobs in those.
  const inEnv = (job: string, env: string) =>
    store.write(() => store.ping(2, { job, env, state: "ok" }, Date.now()));
  await store.write(() => store.addProject("other"));
  for (let n = 0; n < 50; n++) await inEnv("a", `e${n}`);
  await assert.rejects(inEnv("a", "e50"), /already has 50 environments/);
  await inEnv("b", "e3");

  // Beyond the most jobs, a hundred new names don't read all that are there.
  const { length } = store.jobs().filter(({ project }) => project === 1);
  await store.write(() => {
    for (let n = length; n < 1000; n++)
      store.ping(1, { job: `n${n}`, env: "production", state: "ok" }, Date.now());
  });
  const rows = store.rows.bind(store);
  let read = 0;
  t.mock.method(store, "rows", (...given: Parameters<typeof rows>) => {
    const found = rows(...given);
    read += found.length;
    return found;
  });
  const many = Array.from(
    { length: 100 },
    (_, n) => `{"type":"check_in"}\n{"monitor_slug":"new ${n}","status":"ok"}`,
  );
  const [status, { error }] = (await answerOf(to, ["{}", ...many].join("\n"))) as [number, any];
  assert.equal(status, 400);
  assert.match(error, /already has 1000 jobs/);
  assert.ok(read < 1000, `${read} rows`);
});
