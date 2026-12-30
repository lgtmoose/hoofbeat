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
    schedule: { type: "crontab", value: "0 2 * * *" },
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
const SPAN = {
  traceId: "b".repeat(32),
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
  events: [{ name: "exception", attributes: [] }],
  status: { code: 2 },
};
const TRACES = {
  resourceSpans: [
    { ...LOGS.resourceLogs[0], scopeLogs: undefined, scopeSpans: [{ spans: [SPAN] }] },
  ],
};
const TRANSACTION = {
  ...EVENT,
  contexts: { trace: { ...EVENT.contexts.trace, op: "http.server", status: "ok", data: {} } },
  start_timestamp: 1,
  timestamp: 2,
  transaction_info: { source: "route" },
  spans: [{ span_id: "d".repeat(16), start_timestamp: 1, timestamp: 2, description: "x" }],
};
const SPANS = {
  items: [
    {
      trace_id: "b".repeat(32),
      span_id: "c".repeat(16),
      name: "GET /a",
      status: "error",
      start_timestamp: 1,
      end_timestamp: 2,
      attributes: {
        "sentry.op": { value: "http.server" },
        "http.request.method": { value: "GET" },
      },
    },
  ],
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
  commits: [{ id: "abc", message: "x" }],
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
