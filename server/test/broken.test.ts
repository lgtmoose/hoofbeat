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
  else if (what === 2 && !Array.isArray(copy)) copy[roll.one(TEXTS)] = copy[key];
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
const CALL = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "search_events", arguments: { query: "level:error", limit: 5 } },
};
const INCIDENT = { title: "x", message: "y", state: "investigating", jobs: ["x"] };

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
    [{ event_id: EVENT.event_id, sent_at: now() }, { type }, value].map((one) =>
      JSON.stringify(one),
    );
  const roll = dice(SEED);
  const makers: (() => [string, string, Record<string, string>, unknown])[] = [
    () => ["POST", `/api/1/envelope/?sentry_key=${key}`, {}, item("event", changed(EVENT, roll))],
    () => [
      "POST",
      `/api/1/envelope/?sentry_key=${key}`,
      {},
      item("check_in", changed(CHECK_IN, roll)),
    ],
    () => [
      "POST",
      "/v1/logs",
      { ...project, "content-type": "application/json" },
      changed(LOGS, roll),
    ],
    () => ["POST", `/sourcemaps/${key}/1.0.0?file=a.js`, {}, changed(MAP, roll)],
    () => ["POST", `/deploy/${key}/1.0.0`, {}, changed(DEPLOY, roll)],
    () => ["POST", "/mcp", admin, changed(CALL, roll)],
    () => ["POST", "/api/v1/incidents", admin, changed(INCIDENT, roll)],
    ...["state", "schedule", "timezone", "grace", "run", "metric", "env", "at", "rules"].map(
      (name) => () =>
        ["GET", `/p/${key}/job?state=ok&${name}=${encode(roll.one(ODD))}`, {}, undefined] as [
          string,
          string,
          Record<string, string>,
          undefined,
        ],
    ),
    () => ["GET", `/p/${key}/${encode(roll.one(ODD))}/`, {}, undefined],
    ...["events?query", "issues?project", "deploys?project", "events?before"].map(
      (name) => () =>
        ["GET", `/api/v1/${name}=${encode(roll.one(ODD))}`, admin, undefined] as [
          string,
          string,
          Record<string, string>,
          undefined,
        ],
    ),
  ];
  const until = Date.now() + SECONDS * 1000;
  let sent = 0;
  while (Date.now() < until) {
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const [method, path, headers, value] = roll.one(makers)();
        const whole = Array.isArray(value) && path.includes("envelope");
        let body: Buffer = Buffer.from(whole ? value.join("\n") : (JSON.stringify(value) ?? ""));
        if (roll.below(3) === 0) body = damaged(body, roll);
        const isPacked = path.includes("envelope") && roll.below(3) === 0;
        if (isPacked) body = gzipSync(body);
        if (isPacked && roll.below(3) === 0) body = damaged(body, roll);
        const response = await fetch(origin + path, {
          method,
          headers: { ...headers, ...(isPacked && { "content-encoding": "gzip" }) },
          ...(method === "POST" && { body: new Uint8Array(body) }),
          signal: AbortSignal.timeout(10_000),
        });
        await response.text();
        sent++;
        const what = `${method} ${path} ${body.toString("latin1").slice(0, 2000)} (seed ${SEED})`;
        assert.ok(response.status < 500, `${response.status} for ${what} ${String(errors.at(-1))}`);
      }),
    );
    await store.write(() => store.tick(Date.now()));
  }
  await store.flush();
  assert.deepEqual(errors, [], `seed ${SEED}`);
  t.diagnostic(`${sent} requests, seed ${SEED}, ${store.jobs().length} jobs`);
  // What is right still arrives, and pages show what came before.
  const response = await fetch(`${origin}/p/${key}/last?state=ok`);
  assert.equal(response.status, 202);
  for (const path of ["events", "issues", "deploys", "alerts"]) {
    const read = await fetch(`${origin}/api/v1/${path}`, { headers: admin });
    assert.equal(read.status, 200, `${path}: ${await read.text()}`);
  }
});

const encode = (value: unknown) =>
  encodeURIComponent((typeof value === "string" ? value : JSON.stringify(value)).toWellFormed());
