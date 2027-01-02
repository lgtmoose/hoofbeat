import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connect, type AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { after, test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { Store, type Job } from "../src/store.ts";

const folders: string[] = [];
const folder = () => {
  folders.push(mkdtempSync(join(tmpdir(), "hoofbeat-")));
  return folders.at(-1) as string;
};
after(() => folders.forEach((path) => rmSync(path, { recursive: true, force: true })));

async function start(t: TestContext) {
  const store = await Store.open(join(folder(), "default"));
  await store.write(() => store.addProject("test"));
  const key = store.projects()[0]?.keys[0]?.key as string;
  const server = serve(store, new Alerts(store, []), "admin", new URL("http://localhost")).listen(
    0,
    "127.0.0.1",
  );
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
  });
  const read = async (path: string) => {
    await store.flush();
    const response = await fetch(origin + path, { headers: { authorization: "Bearer admin" } });
    return (await response.json()) as Record<string, any[]>;
  };
  return { store, key, origin, read };
}

test("pings arrive in Hoofbeat's, Cronitor's, Healthchecks' and Sentry's spelling", async (t) => {
  const { store, key, origin, read } = await start(t);
  const calls: [string, RequestInit?][] = [
    [`/p/${key}/ours?state=run&run=1&schedule=0+2+*+*+*&timezone=Europe/Amsterdam&grace=60`],
    [`/p/${key}/ours?state=ok&run=1&count=42`],
    [`/ping/${key}/cronitor?state=run&series=a&env=staging`],
    [
      `/ping/${key}/cronitor?state=complete&series=a&env=staging&metric=count:7&metric=duration:1.5`,
    ],
    [`/${key}/healthchecks/start`],
    [`/${key}/healthchecks/3`, { method: "POST", body: "disk full" }],
    [`/api/1/cron/sentry/${key}/?status=in_progress`],
    [
      `/api/1/cron/sentry/${key}/?status=ok`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          monitor_config: {
            schedule: { type: "interval", value: 2, unit: "hour" },
            checkin_margin: 3,
            max_runtime: null,
          },
        }),
      },
    ],
  ];
  for (const [path, init] of calls) {
    const response = await fetch(origin + path, init);
    assert.equal(response.status, 202, path);
    assert.deepEqual(await response.json(), {}, path);
  }
  const jobs = Object.fromEntries(store.jobs().map((job) => [job.name, job]));
  assert.equal(jobs["ours"]?.config.timezone, "Europe/Amsterdam");
  assert.equal(jobs["ours"]?.state.status, "ok");
  assert.equal(jobs["cronitor"]?.env, "staging");
  assert.equal(jobs["healthchecks"]?.state.reason, "The run reported a failure: disk full.");
  assert.equal(jobs["sentry"]?.config.schedule, "every 2 hours".replace("hours", "hour"));
  assert.equal(jobs["sentry"]?.config.grace, 180);
  assert.deepEqual(jobs["sentry"]?.state.runs, []);
  const { events } = await read("/api/v1/events?kind=ping");
  assert.equal(events?.length, 8);
  assert.deepEqual(events?.find((e) => e.type === "cronitor" && e.level === "ok").data, {
    run: "a",
    seconds: 1.5,
    count: 7,
  });
  const { changes } = await read("/api/v1/changes");
  assert.deepEqual(
    changes?.map((change) => [change.job, change.status]),
    [["healthchecks", "failing"]],
  );
});

test("a ping with a bad schedule or timezone still counts, and says what is wrong", async (t) => {
  const { store, key, origin } = await start(t);
  for (const bad of ["schedule=nonsense", "schedule=every+5+minutes&timezone=Mars/Base"]) {
    const response = await fetch(`${origin}/p/${key}/job?${bad}`);
    assert.match(JSON.stringify(await response.json()), /Ignored the job's settings/);
  }
  assert.equal(store.jobs()[0]?.state.status, "ok");
  assert.equal(store.jobs()[0]?.config.schedule, undefined);
});

test("errors arrive from OpenTelemetry and from Sentry's SDKs", async (t) => {
  const { key, origin, read } = await start(t);
  const attribute = (name: string, stringValue: string) => ({ key: name, value: { stringValue } });
  const otlp = {
    resourceLogs: [
      {
        resource: { attributes: [attribute("service.name", "api")] },
        scopeLogs: [
          {
            logRecords: [
              { body: { stringValue: "plain log" } },
              { attributes: [attribute("exception.type", "TypeError")], traceId: "abc" },
            ],
          },
        ],
      },
    ],
  };
  const sent = await fetch(`${origin}/v1/logs`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(otlp),
  });
  assert.deepEqual(await sent.json(), { partialSuccess: {} });

  const event = JSON.stringify({
    exception: { values: [{ type: "ValueError", value: "half an emoji: \ud83d and é" }] },
    extra: { broken: "\ud83d", kept: "\\ud83d" },
  });
  const envelope = [
    JSON.stringify({ event_id: "e1", dsn: `https://${key}@host/1` }),
    JSON.stringify({ type: "event", length: Buffer.byteLength(event) }),
    event,
    JSON.stringify({ type: "transaction" }),
    "{}",
    JSON.stringify({ type: "check_in" }),
    JSON.stringify({ monitor_slug: "from-sentry", status: "error" }),
  ].join("\n");
  const response = await fetch(`${origin}/api/1/envelope/`, {
    method: "POST",
    headers: { "content-encoding": "gzip" },
    body: gzipSync(envelope),
  });
  assert.deepEqual(await response.json(), { id: "e1", ignored: ["transaction"] });

  const { events } = await read("/api/v1/events");
  assert.deepEqual(
    events?.map((e) => [e.type, e.message, e.service]),
    [
      ["ValueError", "half an emoji: \ufffd and é", null],
      ["TypeError", null, "api"],
    ],
  );
  assert.deepEqual(events?.[0].data.extra, { broken: "\ufffd", kept: "\\ud83d" });
  assert.equal((await read("/api/v1/events?kind=log"))["events"]?.[0].message, "plain log");
});

test("secrets reach neither database, whatever carries them", async (t) => {
  const { store, key, origin } = await start(t);
  const secret = "hunter2hunter2";
  const line = `login with password=${secret} for sam@example.com`;
  const post = (path: string, body: string, type = "text/plain") =>
    fetch(origin + path, {
      method: "POST",
      headers: { "content-type": type, authorization: `Bearer ${key}` },
      body,
    });
  await post(`/p/${key}/a?state=fail`, line);
  const event = {
    exception: { values: [{ type: "E", value: line }] },
    request: { cookies: { session: secret }, data: { password: secret } },
    user: { email: "sam@example.com" },
  };
  const envelope = `{}\n{"type":"event"}\n${JSON.stringify(event)}\n`;
  await post(`/api/1/envelope/?sentry_key=${key}`, envelope);
  const attributes = [
    { key: "http.request.header.authorization", value: { stringValue: secret } },
    { key: "exception.message", value: { stringValue: line } },
  ];
  const record = { body: { stringValue: line }, attributes };
  const logs = { resourceLogs: [{ scopeLogs: [{ logRecords: [record] }] }] };
  await post("/v1/logs", JSON.stringify(logs), "application/json");
  assert.match(String(store.jobs()[0]?.state.reason), /password=\[secret removed\]/);
  await store.flush();
  const events = await store.query("SELECT * FROM events");
  assert.equal(events.length, 3);
  const kept = JSON.stringify([events, store.jobs(), store.changes()]);
  assert.doesNotMatch(kept, /hunter2|sam@example/);
});

test("bad input is refused and changes nothing", async (t) => {
  const { store, key, origin } = await start(t);
  const post = (path: string, body: string | Buffer, headers = {}) =>
    fetch(origin + path, { method: "POST", body, headers });
  const auth = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const otlp = (count: number, name: string) => {
    const attributes = [{ key: "service.name", value: { stringValue: name } }];
    const logRecords = Array.from({ length: count }, () => ({}));
    return JSON.stringify({
      resourceLogs: [{ resource: { attributes }, scopeLogs: [{ logRecords }] }],
    });
  };
  const bomb = gzipSync(Buffer.alloc(50 * 1024 * 1024));
  for (const [expected, response] of [
    [401, await fetch(`${origin}/p/wrong/job`)],
    [400, await fetch(`${origin}/p/${key}/job?state=odd`)],
    [400, await fetch(`${origin}/p/${key}/%E0%A4%A`)],
    [401, await fetch(`${origin}/api/v1/jobs`, { headers: auth })],
    [404, await fetch(`${origin}/nothing`)],
    [413, await post(`/p/${key}/job`, "x".repeat(21 * 1024 * 1024))],
    [415, await post("/login", gzipSync("a&".repeat(100_000)), { "content-encoding": "gzip" })],
    [413, await post("/v1/logs", `{"a":[${"{},".repeat(500_000)}1]}`, auth)],
    [
      413,
      await post(
        `/api/1/envelope/?sentry_key=${key}`,
        "{}" + '\n{"type":"check_in"}\n{}'.repeat(101),
      ),
    ],
    [413, await post("/v1/logs", otlp(10_001, "a"), auth)],
    [415, await post("/v1/logs", "{}", { ...auth, "content-encoding": "constructor" })],
    [413, await post("/v1/logs", otlp(9000, ",".repeat(100)), auth)],
    [413, await post("/v1/logs", otlp(3000, "a".repeat(10_000)), auth)],
    [
      413,
      await post(
        `/api/1/envelope/?sentry_key=${key}`,
        "{}" + '\n{"type":"event"}\n{}'.repeat(10_001),
      ),
    ],
    [413, await post("/v1/logs", bomb, { ...auth, "content-encoding": "gzip" })],
    [415, await post("/v1/logs", "x", { ...auth, "content-type": "application/x-protobuf" })],
    [400, await post("/v1/logs", "{", auth)],
    [400, await post(`/api/1/envelope/?sentry_key=${key}`, '{}\n{"type":"event","length":99}\n{}')],
  ] as const)
    assert.equal(response.status, expected, `${response.url} ${await response.text()}`);
  assert.deepEqual(store.jobs(), []);
  assert.equal(store.pending(), 0);
});

test("a failure counts however much it prints", async (t) => {
  const { store, key, origin } = await start(t);
  const body = "x".repeat(200_000);
  const response = await fetch(`${origin}/p/${key}/job?state=fail`, { method: "POST", body });
  assert.equal(response.status, 202);
  assert.equal(store.jobs()[0]?.state.status, "failing");
});

test("a schedule that can't work is ignored", async (t) => {
  const { store, key, origin } = await start(t);
  for (const [setting, reason] of [
    ["schedule=every+99999999999+days", /longer than 10 years/],
    ["limit=1e300", /longer than 10 years/],
    ["schedule=0+0+30+2+*", /never happens/],
  ] as const) {
    const response = await fetch(`${origin}/p/${key}/job?${setting}`);
    assert.match(await response.text(), reason);
  }
  assert.equal(store.jobs()[0]?.config.schedule, undefined);
});

test("an empty schedule takes the job's schedule away, and other settings don't", async (t) => {
  const { store, key, origin } = await start(t);
  const send = (body: object) =>
    fetch(`${origin}/p/${key}/job`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then((response) => response.json());
  await send({ state: "ok", schedule: "every 5 minutes", timezone: "Asia/Tokyo", grace: 60 });
  await send({ state: "ok", limit: 100 });
  assert.equal(store.jobs()[0]?.config.schedule, "every 5 minutes");
  assert.deepEqual(await send({ state: "run", run: "1", schedule: "", grace: 90 }), {});
  await send({ state: "ok", run: "1" });
  const [job] = store.jobs();
  assert.equal(job?.config.schedule, undefined);
  assert.deepEqual([job?.config.timezone, job?.config.grace], ["Asia/Tokyo", 90]);
  assert.equal(job?.state.due, null, "so it can't be late");
});

test("a late end says when it ended, and doesn't overrule a newer run", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { store, key, origin } = await start(t);
  const send = (state: string, run: string, age: number) =>
    fetch(`${origin}/p/${key}/job?state=${state}&run=${run}`, {
      method: "POST",
      headers: { "hoofbeat-age": String(age) },
    });
  await send("run", "a", 0);
  t.mock.timers.tick(40_000);
  await send("ok", "a", 30);
  await store.flush();
  const seconds = "SELECT (data ->> 'seconds')::INTEGER AS seconds FROM events ORDER BY seq DESC";
  assert.equal((await store.query(seconds))[0]?.["seconds"], 10);
  await send("run", "b", 0);
  await send("run", "c", 0);
  t.mock.timers.tick(10_000);
  await send("ok", "c", 0);
  await send("fail", "b", 5);
  const [job] = store.jobs();
  assert.equal(job?.state.status, "ok");
  assert.equal(job?.state.runs.length, 0);
  // Without an ID, it is the run before the one that is open.
  const plain = (state: string, age: number) =>
    fetch(`${origin}/p/${key}/loop?state=${state}`, {
      method: "POST",
      headers: { "hoofbeat-age": String(age) },
    });
  await plain("run", 0);
  t.mock.timers.tick(20_000);
  await plain("run", 0);
  assert.equal(store.jobs()[1]?.state.status, "failing");
  await plain("ok", 5);
  assert.equal(store.jobs()[1]?.state.status, "ok");
  assert.equal(store.jobs()[1]?.state.runs.length, 1);
  // A start that arrives after its end opens nothing, also when another run ended meanwhile.
  await send("ok", "y", 4);
  await send("ok", "x", 6);
  await send("run", "x", 8);
  assert.deepEqual(store.jobs()[0]?.state.runs, []);
  // The proxy lets the newer start through first. It has newer settings, too.
  await plain("ok", 0);
  t.mock.timers.tick(5000);
  await plain("run&schedule=every+6+hours", 2);
  await plain("run&schedule=every+1+hour", 9);
  assert.deepEqual(
    [store.jobs()[1]?.state.status, store.jobs()[1]?.config.schedule],
    ["ok", "every 6 hours"],
  );
  // The second attempt has the ID of the first, whose end is late.
  await send("run", "2026-01-01", 0);
  t.mock.timers.tick(45_000);
  await send("run", "2026-01-01", 0);
  await send("fail", "2026-01-01", 35);
  assert.equal(store.jobs()[0]?.state.runs.length, 1);
  await send("ok", "2026-01-01", 0);
  assert.equal(store.jobs()[0]?.state.runs.length, 0);
  // Under 1.5 seconds, it is only the network that was slow.
  await send("fail", "d", 1);
  assert.equal(store.jobs()[0]?.state.status, "failing");
});

test("a report that is sent again under its ID counts once", async (t) => {
  const { store, key, origin } = await start(t);
  const send = (id: string, state = "ok", body = "") =>
    fetch(`${origin}/p/${key}/job?state=${state}`, {
      method: "POST",
      body,
      headers: { authorization: `Bearer ${key}`, "idempotency-key": id },
    });
  const answers = await Promise.all([send("1"), send("1"), send("2"), send("3", "odd")]);
  assert.deepEqual(
    answers.map((answer) => answer.status),
    [202, 202, 202, 400],
  );
  // As when its connection was lost before its body was complete.
  const broken = connect(Number(new URL(origin).port), "localhost");
  broken.write(
    `POST /p/${key}/job?state=ok HTTP/1.1\r\nhost: a\r\nauthorization: Bearer ${key}\r\nidempotency-key: 4\r\ncontent-length: 5\r\n\r\n`,
  );
  await sleep(50);
  assert.equal((await send("4")).status, 202);
  broken.destroy();
  assert.equal((await send("1")).status, 202);
  assert.equal((await send("3")).status, 202, "a refused one was not taken");
  assert.equal((await send("1", "ok", "more")).status, 202, "this is another report");
  await store.flush();
  assert.equal((await store.query("SELECT 1 FROM events")).length, 5);
});

test("a run that starts again under its ID keeps an alert open until it ends well", async (t) => {
  const { store, key, origin } = await start(t);
  const send = (state: string, run: string) =>
    fetch(`${origin}/p/${key}/job?state=${state}&run=${run}`).then((response) => response.text());
  await send("fail", "0:6");
  for (let index = 0; index < 2; index++) await send("run", "0:7");
  assert.equal(store.jobs()[0]?.state.status, "failing");
  assert.equal(store.jobs()[0]?.state.runs.length, 1);
  await send("ok", "0:7");
  assert.deepEqual(store.jobs()[0]?.state.runs, []);
  assert.equal(store.jobs()[0]?.state.status, "ok");
});

test("events sent after a restore are stored", async () => {
  const path = folder();
  let store = await Store.open(path);
  await store.write(() => store.addProject("test"));
  // The events were copied later than the state, and so hold more.
  await store.query("INSERT INTO events (seq, project, kind, time) VALUES (9, 1, 'log', now())");
  await store.close();
  store = await Store.open(path);
  await store.write(() => store.addEvents(1, [{ time: Date.now(), kind: "log" }]));
  await store.flush();
  const rows = await store.query("SELECT seq::INTEGER AS seq FROM events ORDER BY seq");
  assert.deepEqual(rows, [{ seq: 9 }, { seq: 10 }]);
  await store.close();
});

test("secrets in a structured log are removed by name", async (t) => {
  const { store, key, origin } = await start(t);
  const body = {
    kvlistValue: {
      values: [
        { key: "cookie", value: { stringValue: "abcdef" } },
        { key: "size", value: { intValue: 3 } },
      ],
    },
  };
  await fetch(`${origin}/v1/logs`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ body }] }] }] }),
  });
  await store.flush();
  const [event] = await store.query("SELECT message FROM events");
  assert.equal(event?.["message"], '{"cookie":"[cookie removed]","size":3}');
});

test("an error that is too large is cut fairly, and is grouped as before", async (t) => {
  const { store } = await start(t);
  const stack = `Error: big\n    at pay (/app/shop.js:1:2)\n${"    at x (/app/x.js:1:2)\n".repeat(4000)}THE END`;
  const send = (more: object) => {
    const attributes = { "exception.type": "Error", "exception.stacktrace": stack };
    const data = { ...more, attributes };
    return store.write(() => store.addEvents(1, [{ time: 1, kind: "error", type: "Error", data }]));
  };
  const issues = [
    await send({}),
    await send({ steps: Array.from({ length: 90 }, () => "語".repeat(1000)) }),
    await send({ many: Array.from({ length: 300_000 }, (_, index) => index) }),
  ];
  assert.deepEqual(issues, [[1], [1], [1]]);
  await store.flush();
  const events = await store.query("SELECT data::VARCHAR AS data FROM events ORDER BY seq");
  const [sizes] = await store.query("SELECT min(bytes - strlen(data)) AS more FROM events");
  assert.ok(Number(sizes?.["more"]) >= 20, "each event says how large it is");
  for (const { data } of events) {
    assert.match(data as string, /at pay \(\/app\/shop\.js:1:2\).*THE END/);
    assert.ok(Buffer.byteLength(data as string) <= 101_000);
    assert.ok(Buffer.byteLength(data as string) >= 50_000);
  }
  assert.match(events[1]?.["data"] as string, /語… \(cut\) …語/);
  const frames = Array.from({ length: 300 }, (_, lineno) => {
    return { function: "f", filename: "a.py", lineno, vars: { text: "x".repeat(1000) } };
  });
  const data = { exception: { values: [{ type: "E", stacktrace: { frames } }] } };
  await store.write(() => store.addEvents(1, [{ time: 1, kind: "error", type: "E", data }]));
  await store.flush();
  const [sample] = await store.samples(2, 1);
  assert.match(sample?.stack ?? "", /^at f \(a.py:299\)\n[^]*\n… \(\d+ cut\) …\n[^]*a.py:0\)$/);
});

test("huge events are cut and moved a few at a time", async (t) => {
  const { store } = await start(t);
  const event = (length: number) => ({ time: 1, kind: "log" as const, data: "x".repeat(length) });
  await store.write(() =>
    store.addEvents(1, [event(2_000_000), ...Array.from({ length: 300 }, () => event(90_000))]),
  );
  await store.flush();
  assert.equal(store.pending(), 0);
  const [row] = await store.query(
    "SELECT count(*)::INTEGER AS n, max(length(data::VARCHAR))::INTEGER AS longest FROM events",
  );
  assert.equal(row?.["n"], 301);
  assert.ok(Number(row?.["longest"]) <= 100_000);
});

test("Hoofbeat starts after billions of events, and finishes deleting a project", async () => {
  const path = folder();
  let store = await Store.open(path);
  await store.write(() => store.addProject("test"));
  await store.query(
    "INSERT INTO events (seq, project, kind, time) VALUES (3000000000, 1, 'log', now()), (3000000001, 7, 'log', now())",
  );
  await store.close();
  store = await Store.open(path);
  await store.write(() => store.addEvents(1, [{ time: Date.now(), kind: "log" }]));
  await store.prune(90, Date.now());
  const rows = await store.query("SELECT project FROM events");
  assert.deepEqual(rows, [{ project: 1 }, { project: 1 }]);
  await store.close();
});

test("jobs keep everything when their table is replaced, and their numbers stay theirs", async () => {
  const path = folder();
  let store = await Store.open(path);
  const site = { url: "https://shop.example/", timeout: 10, certificateDays: 14 };
  const now = Date.now();
  await store.write(() => {
    store.addProject("test");
    store.ping(1, { job: "a", env: "production", state: "ok" }, now);
    store.ping(1, { job: "gone", env: "production", state: "ok" }, now);
    store.ping(1, { job: "a", env: "staging", state: "fail" }, now);
    const id = store.addCheck(1, { job: "shop", env: "production", state: "ok" }, site, now);
    const worse =
      "1.4.2 does worse: 240 times in 20 minutes, and at most 12 in half an hour before: E";
    const [issue] = store.addEvents(
      1,
      ["x", worse, "1.4.2 does worse: 240 times"].map((message) => ({
        time: now,
        kind: "error" as const,
        message,
      })),
    );
    store.run("INSERT INTO warnings VALUES (?, ?, 'shop.example', 1)", Number(issue), id);
    store.publish(store.job(1) as Job, "Public");
    store.remove(store.job(2) as Job, now);
  });
  await store.write(() => new Alerts(store, []).group(now));
  // The steps before didn't keep these.
  await store.write(() => {
    store.run("UPDATE changes SET broke = NULL, noticed = NULL");
    store.run(
      // The next step knows the first two as Hoofbeat's own.
      "UPDATE issues SET sure = NULL, owner = iif(id < 3, 0, NULL)",
    );
  });
  await store.close();

  const tables = ["projects", "jobs", "changes", "alerts", "issues", "warnings", "keys"];
  const read = (db: DatabaseSync) => ({
    rows: tables.map((name) => db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()),
    schema: db.prepare("SELECT name, sql FROM sqlite_schema WHERE name <> 'jobs' ORDER BY 1").all(),
  });
  const old = new DatabaseSync(join(path, "state.db"));
  const before = read(old);
  // The table as the steps before made it.
  old.exec(`PRAGMA foreign_keys = OFF;
    CREATE TABLE old_jobs (
      id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects, name TEXT NOT NULL,
      env TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL, created INTEGER, public TEXT,
      site TEXT, UNIQUE (project, name, env));
    INSERT INTO old_jobs
      SELECT id, project, name, env, config, state, created, public, site FROM jobs;
    DROP TABLE jobs;
    ALTER TABLE old_jobs RENAME TO jobs;
    ALTER TABLE issues DROP COLUMN job; ALTER TABLE issues DROP COLUMN since;
    ALTER TABLE issues DROP COLUMN cause; DROP TABLE deploys;
    DROP INDEX issues_deploy; ALTER TABLE issues DROP COLUMN deploy;
    ALTER TABLE issues DROP COLUMN came_in; ALTER TABLE issues DROP COLUMN came_from;
    ALTER TABLE issues DROP COLUMN came;
    ALTER TABLE changes DROP COLUMN broke; ALTER TABLE changes DROP COLUMN noticed; ALTER TABLE issues DROP COLUMN sure; DROP TABLE maps; DROP TABLE map_files; DROP TABLE channels; ALTER TABLE issues DROP COLUMN owner; ALTER TABLE deliveries DROP COLUMN narrow; DROP TABLE activity; DROP TABLE incidents; DROP TABLE visits; DROP TABLE crashes; ALTER TABLE issues DROP COLUMN back; DROP INDEX issues_part; ALTER TABLE issues DROP COLUMN until; ALTER TABLE issues DROP COLUMN times; ALTER TABLE issues DROP COLUMN more; ALTER TABLE issues DROP COLUMN split; ALTER TABLE issues DROP COLUMN part; ALTER TABLE projects DROP COLUMN sentry; DROP TABLE filters; DROP TABLE requests; DROP TABLE endpoints; DROP TABLE vitals; DROP TABLE pages; DROP TABLE points; DROP TABLE series; DROP TABLE streams;
    PRAGMA user_version = 6;`);
  // The next steps make them.
  for (const name of [
    "check_state",
    "domains",
    "links",
    "tokens",
    "sessions",
    "passkeys",
    "people",
  ])
    old.exec(`DROP TABLE ${name}`);
  old.close();
  assert.deepEqual(
    before.rows.map((rows) => rows.length),
    [1, 3, 1, 2, 3, 1, 1],
  );

  await (await Store.open(path)).close();
  const upgraded = new DatabaseSync(join(path, "state.db"));
  assert.deepEqual(read(upgraded), before);
  assert.deepEqual(upgraded.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(upgraded.prepare("PRAGMA integrity_check").get()?.["integrity_check"], "ok");
  upgraded.close();

  store = await Store.open(path);
  const last = await store.write(() => {
    store.remove(store.job(4) as Job, now);
    return store.addJob(1, { job: "new", env: "production", state: "ok" }, now).id;
  });
  assert.equal(last, 5);
  await store.write(() => store.run("DELETE FROM jobs WHERE id = 5"));
  await assert.rejects(
    store.write(() =>
      store.run("INSERT INTO changes VALUES (9, 99, 1, 'ok', 'ok', '', 0, NULL, NULL, NULL)"),
    ),
    /FOREIGN KEY/,
  );
  await assert.rejects(
    store.write(() =>
      store.run(
        "INSERT INTO jobs SELECT 9, project, name, env, config, state, created, public, site, source FROM jobs WHERE id = 1",
      ),
    ),
    /UNIQUE/,
  );
  await store.close();
});

test("data from a newer version is refused, not damaged", async () => {
  const path = folder();
  await (await Store.open(path)).close();
  const db = new DatabaseSync(join(path, "state.db"));
  db.exec("PRAGMA user_version = 999");
  db.close();
  await assert.rejects(Store.open(path), /newer Hoofbeat/);
});

test("a backup made while events arrive has every one of them, and works when restored", async (t) => {
  const { store, key, origin, read } = await start(t);
  const send = async (job: string) => {
    const response = await fetch(`${origin}/p/${key}/${job}`, { method: "POST", body: job });
    assert.equal(response.status, 202);
  };
  for (let n = 0; n < 40; n++) await send(`before-${n}`);
  await store.flush();
  await send("still-in-sqlite");
  const target = join(dirname(store.folder), "backup");
  const make = () =>
    fetch(`${origin}/api/v1/backup`, {
      method: "POST",
      headers: { authorization: "Bearer admin" },
    });
  assert.equal((await fetch(`${origin}/api/v1/backup`, { method: "POST" })).status, 401);
  let running = true;
  const busy = (async () => {
    for (let n = 0; running && n < 900; n++) {
      await send(`during-${n}`);
      void store.flush();
    }
  })();
  // The second one replaces the first.
  const answers = await Promise.all([make(), make()]);
  running = false;
  await busy;
  assert.deepEqual(await answers[1].json(), { folder: target });
  const { events } = await read("/api/v1/events?kind=ping&limit=1000");

  const restored = folder();
  cpSync(target, restored, { recursive: true });
  const copy = await Store.open(restored);
  t.after(() => copy.close());
  const select = "SELECT seq::INTEGER AS seq, message FROM events ORDER BY seq";
  // What arrived later isn't in the copy, but there is no gap in what is.
  await copy.flush();
  const rows = await copy.query(select);
  assert.ok(rows.length >= 41 && rows.length <= (events?.length ?? 0));
  assert.deepEqual(rows, (await store.query(select)).slice(0, rows.length));
  // The jobs and the events are from the same moment.
  assert.equal(copy.jobs().length, rows.length);
  assert.deepEqual(copy.projects()[0]?.keys[0]?.key, key);
});

test("a backup that doesn't work leaves the last one, and events keep being stored", async (t) => {
  const { store } = await start(t);
  const target = join(folder(), "backup");
  await store.write(() => store.addEvents(1, [{ time: 1, kind: "log" }]));
  await store.backup(target);
  await store.query("ATTACH ':memory:' AS saved");
  await assert.rejects(store.backup(target), /saved/);
  await store.query("DETACH saved");
  assert.deepEqual(readdirSync(target).sort(), ["events.duckdb", "state.db"]);
  assert.deepEqual(readdirSync(dirname(target)), ["backup"]);
  await store.write(() => store.addEvents(1, [{ time: 2, kind: "log" }]));
  await store.flush();
  assert.equal(store.pending(), 0);
  await store.backup(target);
});

test("a backup that was cut off is gone after the next start, and the last one stays", async () => {
  const data = folder();
  mkdirSync(join(data, "backup.part"));
  writeFileSync(join(data, "backup.part", "state.db"), "half");
  mkdirSync(join(data, "backup"));
  await (await Store.open(join(data, "default"))).close();
  assert.deepEqual(readdirSync(data).sort(), ["backup", "default"]);
});

test("one event that DuckDB refuses does not hold up the others", async (t) => {
  const { store } = await start(t);
  const event = (time: number) => ({ time, kind: "log" as const });
  await store.write(() =>
    store.addEvents(1, [event(1), event(2), { ...event(3), time: 9e18 }, event(4)]),
  );
  await store.flush();
  assert.equal(store.flushError, undefined);
  assert.equal(store.pending(), 0);
  const rows = await store.query("SELECT data FROM events ORDER BY seq");
  assert.equal(rows.length, 4);
  assert.match(rows[2]?.["data"] as string, /refused/);
});

test("a late job is found by the clock, and an outage of Hoofbeat's is not held against it", async () => {
  const store = await Store.open(folder());
  const begin = Date.parse("2026-01-05T00:00Z");
  const minute = 60_000;
  const config = { schedule: "every 5 minutes", grace: 60 };
  await store.write(() => {
    store.addProject("test");
    store.tick(begin);
    store.ping(1, { job: "a", env: "production", state: "ok", config }, begin);
    store.tick(begin + 5000);
    store.tick(begin + 60 * minute);
  });
  assert.equal(store.jobs()[0]?.state.status, "ok");
  await store.write(() => {
    for (let now = 60 * minute; now < 67 * minute; now += 1000) store.tick(begin + now);
  });
  assert.equal(store.jobs()[0]?.state.status, "late");
  assert.equal(store.changes().length, 1);
  await store.close();
});

test("a run that ended during a restart isn't too long", async () => {
  const path = folder();
  const begin = Date.parse("2026-01-05T01:00:00Z");
  let store = await Store.open(path);
  const ping = { job: "a", env: "production", run: "x", config: { limit: 60 } };
  await store.write(() => {
    store.addProject("test");
    store.ping(1, { ...ping, state: "run" }, begin);
    store.tick(begin + 35_000);
  });
  await store.close();
  store = await Store.open(path);
  const state = () => store.jobs()[0]!.state;
  await store.write(() => store.tick(begin + 65_000));
  assert.equal(state().runs.length, 1);
  await store.write(() => store.ping(1, { ...ping, state: "ok" }, begin + 66_000, begin + 40_000));
  await store.write(() => store.tick(begin + 70_000));
  assert.deepEqual([state().status, state().runs], ["ok", []]);
  await store.close();
});

test("a start that was sent during a restart isn't missed", async () => {
  const path = folder();
  const begin = Date.parse("2026-01-05T01:59:50Z");
  const config = { schedule: "0 2 * * *", grace: 60 };
  let store = await Store.open(path);
  await store.write(() => {
    store.addProject("test");
    store.ping(1, { job: "a", env: "production", state: "ok", config }, begin - 3_600_000);
    store.tick(begin);
  });
  const status = () => store.jobs()[0]?.state.status;
  const tick = (from: number, to: number) =>
    store.write(() => {
      for (let now = begin + from; now <= begin + to; now += 1000) store.tick(now);
    });
  await store.close();
  store = await Store.open(path);
  await tick(20_000, 180_000);
  assert.equal(status(), "ok");
  // One that was due long before a restart, or after it, is missed as always.
  await store.write(() =>
    store.ping(
      1,
      { job: "b", env: "production", state: "ok", config: { ...config, grace: 3600 } },
      begin - 3_600_000,
    ),
  );
  await tick(180_000, 1_800_000);
  await store.close();
  store = await Store.open(path);
  await tick(1_802_000, 3_700_000);
  assert.equal(store.jobs().find((job) => job.name === "b")?.state.status, "late");
  // An end from before that says how the run before went, and not that this one started.
  await store.write(() => {
    const ping = { job: "c", env: "production", config };
    store.ping(1, { ...ping, state: "run", run: "x" }, begin - 60_000);
    for (let now = begin; now <= begin + 71_000; now += 1000) store.tick(now);
    assert.equal(store.jobs().find((job) => job.name === "c")?.state.status, "late");
    store.ping(1, { ...ping, state: "ok", run: "x" }, begin + 72_000, begin + 69_000);
  });
  const { state } = store.jobs().find((job) => job.name === "c")!;
  assert.equal(state.status, "late");
  assert.equal(state.runs.length, 0);
  // Unless it is the run that was waited for, and only its reports were held up.
  await store.write(() => {
    const ping = { job: "c", env: "production", run: "y" };
    const now = begin + 72_000;
    store.ping(1, { ...ping, state: "run" }, now, begin + 60_000);
    store.ping(1, { ...ping, state: "ok" }, now, begin + 69_500);
  });
  assert.equal(store.jobs().find((job) => job.name === "c")?.state.status, "ok");
  // Nor is a dead job excused again when each night has a restart.
  await tick(86_400_000, 86_400_000);
  await store.close();
  store = await Store.open(path);
  await tick(86_420_000, 86_580_000);
  assert.equal(status(), "late");
  await store.close();
});

test("old data is deleted, but not what is still broken or on the status page", async (t) => {
  const { store } = await start(t);
  const day = 86_400_000;
  const now = Date.now();
  const alerts = new Alerts(store, [{ name: "none", send: async () => "thread" }]);
  const step = async (days: number, pings: Record<string, "ok" | "fail">) => {
    const time = now - days * day;
    await store.write(() => {
      for (const [job, state] of Object.entries(pings))
        store.ping(1, { job, env: "production", state }, time);
      alerts.group(time);
    });
    await alerts.deliver(time);
  };
  await step(200, { stuck: "fail" });
  await step(150, { a: "fail" });
  await step(149, { a: "ok" });
  await step(95, { a: "fail" });
  await step(85, { a: "ok" });
  await step(20, { a: "fail" });
  await step(19, { a: "ok" });
  await store.prune(30, now);
  await store.prune(30, now);

  const [events] = await store.query("SELECT count(*)::INTEGER AS n FROM events");
  assert.equal(events?.["n"], 2);
  const opened = alerts.list(10).map((alert) => Math.round((now - alert.opened) / day));
  assert.deepEqual(opened, [20, 200]);
  assert.equal(alerts.open()[0]?.jobs[0]?.job, "stuck");
  const job = store.jobs().find(({ name }) => name === "a");
  assert.ok(job);
  const outages = store.outages(job, now).map((o) => o.map((time) => (now - time) / day));
  assert.deepEqual(outages, [
    [95, 85],
    [20, 19],
  ]);

  // Everything is gone, and new events are still stored once.
  await store.prune(1, now + 9 * day);
  await store.write(() => store.addEvents(1, [{ time: now, kind: "log" }]));
  await store.flush();
  const [left] = await store.query("SELECT count(*)::INTEGER AS n FROM events");
  assert.equal(left?.["n"], 1);
});

test("nothing that was accepted is lost or doubled when the server is killed", async () => {
  const data = folder();
  const port = 20_000 + (process.pid % 20_000);
  const origin = `http://127.0.0.1:${port}`;
  let output = "";
  const boot = async (): Promise<ChildProcess> => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "../src/main.ts")], {
      env: {
        ...process.env,
        PORT: String(port),
        HOOFBEAT_DATA: data,
        HOOFBEAT_TOKEN: "admin-token-of-tests",
      },
    });
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    for (let tries = 0; !output.includes("HOOFBEAT_DSN="); tries++) {
      assert.ok(tries < 100, output);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return child;
  };
  const accepted: string[] = [];
  let sent = 0;
  for (let round = 0; round < 3; round++) {
    const child = await boot();
    const key = /\/\/(\w{32})@/.exec(output)?.[1];
    const sender = async () => {
      for (;;) {
        const id = `run-${sent++}`;
        const response = await fetch(`${origin}/p/${key}/job?state=log&message=${id}`);
        if (response.status === 202) accepted.push(id);
      }
    };
    const senders = Array.from({ length: 8 }, () => sender().catch(() => undefined));
    // Lands at a different point of the one-second flush each round.
    await new Promise((resolve) => setTimeout(resolve, 1000 + round * 350));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await Promise.all([exited, ...senders]);
    output = "";
  }
  const store = await Store.open(join(data, "default"));
  await store.flush();
  const stored = (await store.query("SELECT message FROM events")).map((row) => row["message"]);
  await store.close();
  assert.ok(accepted.length > 100, String(accepted.length));
  assert.equal(new Set(stored).size, stored.length, "an event was stored twice");
  const found = new Set(stored);
  assert.deepEqual(
    accepted.filter((id) => !found.has(id)),
    [],
  );
  console.log(`${accepted.length} accepted, ${stored.length} stored`);
});

test("a failure counts in the form of a self-hosted Healthchecks, and Cronitor's msg is kept", async (t) => {
  const { store, key, origin } = await start(t);
  await fetch(`${origin}/ping/${key}/a`);
  await fetch(`${origin}/ping/${key}/a/fail`);
  await fetch(`${origin}/ping/${key}/b?state=fail&msg=Disk+full`);
  const reasons = store.jobs().map(({ state }) => state.reason);
  assert.match(String(reasons[0]), /^The run reported a failure\./);
  assert.equal(reasons[1], "The run reported a failure: Disk full.");
});

test("a state comes from the address or a field called state, and never from a guess", async (t) => {
  const { store, key, origin } = await start(t);
  const json = "application/json";
  const form = "application/x-www-form-urlencoded";
  const failed = "The run reported a failure";
  const cases: [string, string, string, number, string?, string?][] = [
    // path, type, body, answer, status, reason
    ["p", form, '{"state":"fail","message":"boom"}', 202, "failing", `${failed}: boom.`],
    ["p", form, "state=FAILED&message=boom", 202, "failing", `${failed}: boom.`],
    ["p", form, "state=broken", 400],
    ["p", form, "a=1&b=2", 202, "ok"],
    ["p", json, '{"state":"CA"}', 400],
    ["p", json, '{"state":null}', 400],
    ["p", json, '{"state":2}', 202, "failing", `${failed}: Exit code 2.`],
    ["p", json, '{"status":200,"env":"eu","limit":5}', 202, "ok"],
    ["p", json, '{"cut off', 400],
    ["p", "text/plain", '{"cut off', 202, "ok"],
    ["p", json, '{"state":"fail","message":"a","error":"disk full"}', 202, "failing", "disk full"],
    ["p", json, '{"state":"fail","message":{"code":5}}', 202, "failing", '{"code":5}'],
    ["fail", json, '{"cut off', 202, "failing", '{"cut off'],
    ["fail", json, '{"state":"ok","env":"test","limit":5}', 202, "failing", '"state":"ok"'],
    ["fail", json, '["disk full"]', 202, "failing", '["disk full"]'],
    ["fail", json, '"disk full"', 202, "failing", `${failed}: disk full.`],
    [
      "fail",
      json,
      '{"sshKey":"abc","room":"1204"}',
      202,
      "failing",
      '{"sshKey":"[sshKey removed]"',
    ],
    [
      "p",
      json,
      `{"state":"fail","log":"${"x".repeat(20_000)}","message":"boom"}`,
      202,
      "failing",
      "boom",
    ],
    ["p", form, "state=fail&error=first&error=second", 202, "failing", '["first","second"]'],
    ["fail&output=json", "text/plain", "disk full", 202, "failing", `${failed}: disk full.`],
    ["fail", form, "stripe_key=abc&room=1", 202, "failing", '{"stripe_key":"[stripe_key removed]"'],
    ["fail", form, "disk = full", 202, "failing", "disk = full"],
    ["fail", form, "stripe_key=abc&note=disk full&", 202, "failing", '{"stripe_key":"[stripe_key'],
    [
      "fail",
      json,
      `{"stripe_key":"abc","log":"${"x".repeat(1_100_000)}"}`,
      202,
      "failing",
      "too large",
    ],
    ["p", json, `{"state":"fail","log":"${"x".repeat(1_100_000)}"}`, 413],
    ["p", "text/plain", `[INFO] ${"a,".repeat(60_000)}`, 202, "ok"],
    ["p", form, "state=ok&state=fail", 202, "failing", failed],
    [
      "p",
      json,
      '{"state":"fail","status":500,"message":"b","msg":"m"}',
      202,
      "failing",
      '"status":500,"msg":"m"',
    ],
    ["fail", form, "failures=db1&failures=db2", 202, "failing", '["db1","db2"]'],
    ["p", form, "state=fail&failures=db1&failures=1", 202, "failing", '["db1","1"]'],
    [
      "fail",
      form,
      "PGPASSWORD=hunter22 pg_dump: disk full",
      202,
      "failing",
      "removed] pg_dump: disk full",
    ],
    [
      "fail",
      form,
      "stripe_key=abc pg_dump: disk full",
      202,
      "failing",
      "stripe_key=[secret removed] pg_dump: disk full",
    ],
    ["fail", form, "stripe_key=abc&note=x\n", 202, "failing", '{"stripe_key":"[stripe_key'],
    ["fail", form, `[{"stripe_key":"abc"}${",1".repeat(50_000)}]`, 202, "failing", "too large"],
    ["p", form, `[${'{"a":1},'.repeat(60_000)}1]`, 202, "ok"],
    [
      "fail",
      form,
      `[[build]] disk full\n${"[[build]] ok\n".repeat(90_000)}`,
      202,
      "failing",
      "disk full",
    ],
    [
      "fail",
      form,
      `[{"stripe_key":"abc"}${",1".repeat(50_000)}]\nDone`,
      202,
      "failing",
      "too large",
    ],
    ["p", json, `[{"a":1}${",1".repeat(50_000)},{"cut`, 413],
    ["hc", json, '{"state":"fail"}', 202, "ok"],
    ["sentry?status=error", json, '{"cut off', 202, "failing", "cut off"],
    ["sentry", json, '{"status":"error"}', 202, "failing", failed],
  ];
  for (const [index, [path, type, body, answer, status, reason = ""]] of cases.entries()) {
    const job = `j${index}`;
    const [kind = "", query = ""] = path.split(/[?&]/);
    const paths: Record<string, string> = {
      p: `/p/${key}/${job}`,
      fail: `/p/${key}/${job}?state=fail`,
      hc: `/${key}/${job}`,
      sentry: `/api/1/cron/${job}/${key}/`,
    };
    const sent = await fetch(
      `${origin}${paths[kind]}${query && (kind === "fail" ? "&" : "?")}${query}`,
      {
        method: "POST",
        body,
        headers: { "content-type": type },
      },
    );
    assert.equal(sent.status, answer, body);
    const found = store.jobs().find(({ name }) => name === job);
    assert.equal(found?.state.status, status, body);
    if (!found) continue;
    assert.ok(found.state.reason.includes(reason), found.state.reason);
    assert.equal(found.env, "production");
    assert.equal(found.config.limit, 86_400);
  }

  const body = new FormData();
  body.set("state", "fail");
  body.set("message", new Blob(["disk full"]), "log.txt");
  body.set("csv", new Blob(["1,2,3\n".repeat(30_000)]), "a.csv");
  assert.equal((await fetch(`${origin}/p/${key}/multi`, { method: "POST", body })).status, 202);
  const multi = store.jobs().find(({ name }) => name === "multi");
  assert.match(String(multi?.state.reason), /^The run reported a failure: disk full\n/);
  assert.equal((await fetch(`${origin}/p/${key}/x?state=constructor`)).status, 400);
  for (const schedule of ["every 5 seconds", "* * * * * *"]) {
    const answer = await fetch(`${origin}/p/${key}/x?schedule=${encodeURIComponent(schedule)}`);
    assert.match(await answer.text(), /Ignored the job's settings/);
  }
});

test("a ping can carry numbers and rules, in the address and in JSON", async (t) => {
  const { store, key, origin } = await start(t);
  const send = async (query: string, body?: object) => {
    const response = await fetch(`${origin}/p/${key}/import?${query}`, {
      ...(body && {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    assert.equal(response.status, 202);
    return ((await response.json()) as { warnings?: string[] }).warnings?.join();
  };
  const job = () => store.jobs()[0] as Job;
  const last = async () => {
    await store.flush();
    const [run] = await store.runs(job(), 1);
    return Object.fromEntries(run?.numbers ?? []);
  };
  assert.equal(await send("rules=rows>0&rules=queue<500&metric=rows:5&count=2"), undefined);
  assert.equal(job().config.rules, "rows>0, queue<500");
  assert.deepEqual(await last(), { count: 2, rows: 5 });
  assert.equal(
    await send("", { state: "ok", rules: "rows > 9", numbers: { rows: "12", a: 1 } }),
    undefined,
  );
  assert.deepEqual([job().config.rules, await last()], ["rows > 9", { rows: 12, a: 1 }]);
  await send("", { state: "ok", numbers: { rows: 9, duration: 1.5 } });
  assert.equal(job().state.status, "failing");
  await store.flush();
  const [run] = await store.runs(job(), 1);
  assert.deepEqual(
    [run?.level, run?.seconds, run?.broke],
    ["ok", 1.5, "rows is 9 and must be > 9"],
  );

  assert.equal(await send("", { state: "log", rules: ["rows > 9", "a < 5"] }), undefined);
  assert.equal(job().config.rules, "rows > 9, a < 5");
  assert.match(String(await send("", { state: "log", rules: { rows: "> 0" } })), /is not a rule/);
  await send("", { state: "log", rules: "rows > 9" });

  // A bad rule changes no rules, and the rest of the settings still counts.
  const warning = await send("schedule=every+1+hour&rules=rows+is+0&metric=rows:10");
  assert.match(String(warning), /^Ignored the rules: "rows is 0" is not a rule\. Write/);
  assert.deepEqual([job().config.rules, job().config.schedule], ["rows > 9", "every 1 hour"]);
  await send("rules=");
  assert.deepEqual([job().config.rules, job().config.schedule], [undefined, "every 1 hour"]);
  for (const rules of [[], " ", ["", ""]]) {
    await send("", { state: "log", rules: "rows > 9" });
    assert.equal(await send("", { state: "log", rules }), undefined);
    assert.equal(job().config.rules, undefined);
  }
  await send("rules=rows>9");
  await send("rules=&rules=");
  assert.equal(job().config.rules, undefined);

  // The duration has a place of its own.
  const many = Array.from({ length: 30 }, (_, n) => `metric=n${n}:1`).join("&");
  assert.equal(await send(`${many}&metric=duration:900`), undefined);
  await store.flush();
  assert.equal((await store.runs(job(), 1))[0]?.seconds, 900);
});

test("names from outside are limited, and what is ignored is said", async (t) => {
  const { store, key, origin } = await start(t);
  const send = async (numbers: unknown) => {
    const response = await fetch(`${origin}/p/${key}/import`, {
      method: "POST",
      body: JSON.stringify({ state: "ok", numbers }),
    });
    await store.flush();
    const [run] = await store.runs(store.jobs()[0] as Job, 1);
    const { warnings } = (await response.json()) as { warnings?: string[] };
    return { warning: warnings?.join() ?? "", numbers: [...(run?.numbers ?? [])] };
  };
  const many = Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`n${index}`, index]));
  const flood = await send(many);
  assert.equal(flood.numbers.length, 30);
  assert.match(
    flood.warning,
    /^Ignored 4970 numbers: "n30", "n31", "n32" and more\. A run can have 30/,
  );
  const odd = JSON.parse(
    `{"__proto__": 1, "constructor": 2, "seconds": 3, "run": 4, "a b": 5, "${"x".repeat(51)}": 6,
      "5xx": 1, "list": [7], "yes": true, "words": "many", "none": null, "<b>": 8, "ok": 9}`,
  );
  const { numbers, warning } = await send(odd);
  assert.deepEqual(numbers, [
    ["__proto__", 1],
    ["constructor", 2],
    ["5xx", 1],
    ["ok", 9],
  ]);
  assert.match(warning, /^Ignored 8 numbers: "seconds", "run", "a b" and more/);
  assert.ok(warning.length < 500);
  assert.match((await send("rows:5")).warning, /sent as name:value/);
});

test("many writes at once leave time for new connections, and each keeps its own result", async (t) => {
  const { store } = await start(t);
  let turns = 0;
  let isDone = false;
  const count = () => {
    turns++;
    if (!isDone) setImmediate(count);
  };
  setImmediate(count);
  const order: number[] = [];
  const work = (index: number) => () => {
    const until = performance.now() + 1;
    while (performance.now() < until);
    if (index === 50) throw new Error("no");
    order.push(index);
    return index;
  };
  const results = await Promise.allSettled(
    Array.from({ length: 200 }, (_, index) => store.write(work(index))),
  );
  isDone = true;
  assert.ok(turns >= 15, `${turns} turns`);
  assert.deepEqual(
    results.map((result) => (result.status === "fulfilled" ? result.value : -1)),
    Array.from({ length: 200 }, (_, index) => (index === 50 ? -1 : index)),
  );
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b),
  );
});

test("what still waits to be written when Hoofbeat stops is written", async () => {
  const path = join(folder(), "default");
  const store = await Store.open(path);
  for (let index = 0; index < 50; index++)
    void store.write(() => {
      const until = performance.now() + 1;
      while (performance.now() < until);
      store.meta(`test ${index}`, "x");
    });
  await store.close();
  const again = await Store.open(path);
  assert.equal(again.meta("test 49"), "x");
  await again.close();
});

test("too many events cost the largest project its oldest, and it is said once a day", async (t) => {
  const { store } = await start(t);
  // One of 50 is large, and of another project. The first of those are larger still.
  await store.query(
    `INSERT INTO events (seq, project, kind, time, message, data)
     SELECT range, if(range % 50 = 0, 2, 1), 'log', epoch_ms(range * 100), md5(range::VARCHAR),
       if(range % 50 = 0, to_json(array_to_string(list_transform(
         range(if(range < 50000, 150, 50)), lambda x: sha256((range * 1000 + x)::VARCHAR)), '')), NULL)
     FROM range(250000)`,
  );
  await store.query("CHECKPOINT");
  const look = async (sql: string) =>
    Number((await store.query(`SELECT (${sql})::DOUBLE AS n`))[0]?.["n"]);
  const first = () => look("SELECT min(seq) FROM events WHERE project = 2");
  const used = () => look("SELECT used_blocks * block_size FROM pragma_database_size()");
  const all = await used();
  const now = Date.now();
  await store.makeRoom(now);
  await store.makeRoom(now, all);
  assert.equal(await first(), 0, "it takes no more than it may");

  for (let round = 0; round < 3; round++) await store.makeRoom(now, all * 0.9);
  const some = await first();
  assert.ok((await used()) <= all * 0.9, "the space is given back");
  assert.ok(store.cutUntil(2) > 0 && !store.cutUntil(1), "the pages of errors can say it");
  assert.ok(some > 10_000 && some < 40_000, `${some} is the oldest: it goes by size`);
  await store.makeRoom(now, all * 0.9);
  assert.equal(await first(), some, "no more than needed");

  for (let round = 0; round < 3; round++) await store.makeRoom(now, all * 0.7);
  assert.ok((await used()) <= all * 0.7);
  assert.ok((await first()) < 200_000);
  assert.equal(
    await look("SELECT count(*) FROM events WHERE project = 1 AND kind = 'log'"),
    245_000,
  );
  await store.query("UPDATE events SET bytes = 1000000 WHERE seq % 3 = 0");
  await store.makeRoom(now, all * 0.6); // It adds up hundreds of gigabytes.
  const told = store.issues("open").filter(({ title }) => title.includes("Hoofbeat's disk"));
  assert.deepEqual(
    told.map(({ count }) => count),
    [1],
  );
});
