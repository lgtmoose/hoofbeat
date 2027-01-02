import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import type { JobConfig } from "../src/rules.ts";
import { Store } from "../src/store.ts";

const HOUR = 3_600_000;
const ADMIN = { authorization: "Bearer admin" };

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(join(folder, "default"));
  await store.write(() => store.addProject("test"));
  const alerts = new Alerts(store, []);
  const url = new URL("https://hoof.example");
  const server = serve(store, alerts, "admin", url).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const send = (method: string, path: string, body?: unknown, headers: object = ADMIN) =>
    fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
      ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  /** The status and the answer. */
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await send(method, path, body);
    return [response.status, (await response.json()) as any] as const;
  };
  return { store, alerts, origin, send, call };
}

test("a job is made and changed by its name, and the same request twice changes nothing", async (t) => {
  const { store, call } = await start(t);
  const wanted = { name: "nightly/backup", schedule: "0 2 * * *", grace: 60, public: "Backups" };
  const [made, job] = await call("PUT", "/jobs", wanted);
  assert.equal(made, 201);
  assert.deepEqual([job.env, job.config.grace, job.config.limit], ["production", 60, 86_400]);
  assert.equal(job.public, "Backups");
  const before = store.pending();
  assert.deepEqual(await call("PUT", "/jobs", wanted), [200, job]);
  assert.equal(store.pending(), before, "nothing is recorded when nothing changed");

  const [, changed] = await call("PUT", "/jobs", { name: wanted.name, limit: 5, grace: null });
  assert.equal(changed.id, job.id);
  assert.deepEqual(changed.config, { ...job.config, limit: 5, grace: 300 });
  assert.equal(changed.public, "Backups");
  const [, free] = await call("PUT", "/jobs", { name: wanted.name, schedule: null, public: null });
  assert.deepEqual([free.config.schedule, free.state.due, free.public], [undefined, null, null]);

  const rules = "rows > 0, duration < 600";
  const [, ruled] = await call("PUT", "/jobs", { name: wanted.name, rules });
  assert.equal(ruled.config.rules, rules);
  const [status, refused] = await call("PUT", "/jobs", { name: wanted.name, rules: "rows > many" });
  assert.equal(status, 400);
  assert.match(refused.error, /"rows > many" is not a rule\. Write a name/);
  assert.equal(store.job(job.id)?.config.rules, rules);
  const [, unruled] = await call("PUT", "/jobs", { name: wanted.name, rules: null });
  assert.equal(unruled.config.rules, undefined);
  const [, { paths }] = await call("GET", "/openapi.json");
  const { schema } = paths["/api/v1/jobs"].put.requestBody.content["application/json"];
  assert.match(schema.properties.rules.description, /"rows > 0, queue < 500"/);

  const [, other] = await call("PUT", "/jobs", { name: wanted.name, env: "staging" });
  assert.notEqual(other.id, job.id);
  const [, listed] = await call("GET", `/jobs?name=${encodeURIComponent(wanted.name)}&env=staging`);
  assert.deepEqual(listed, { jobs: [other] });
  assert.deepEqual(await call("GET", `/jobs/${other.id}`), [200, other]);
  assert.deepEqual(await call("DELETE", `/jobs/${other.id}`), [200, {}]);
  assert.equal((await call("GET", `/jobs/${other.id}`))[0], 404);
  const [, newer] = await call("PUT", "/jobs", { name: "newer" });
  assert.equal(newer.id, other.id + 1, "a number is never used twice");
  assert.equal((await call("DELETE", `/jobs/${other.id}`))[0], 404);
});

test("a check is made and changed, and stays apart from jobs", async (t) => {
  const { store, call } = await start(t);
  await call("PUT", "/jobs", { name: "nightly" });
  const [made, site] = await call("PUT", "/checks", {
    name: "shop",
    url: "https://shop.example/#top",
    schedule: "every 30 seconds",
    contains: "Sign in",
  });
  assert.equal(made, 201);
  const expected = { url: "https://shop.example/", timeout: 10, certificateDays: 14 };
  assert.deepEqual(site.site, { ...expected, contains: "Sign in" });
  assert.equal(store.dueChecks(Date.now()).jobs.length, 1);
  const change = { name: "shop", contains: null, timeout: 5 };
  const [, changed] = await call("PUT", "/checks", change);
  assert.deepEqual(changed.site, { ...expected, timeout: 5 });
  assert.equal(changed.config.schedule, "every 30 seconds");

  assert.deepEqual((await call("GET", "/checks"))[1], { checks: [changed] });
  assert.equal((await call("GET", "/jobs"))[1].jobs.length, 2);
  assert.equal((await call("GET", "/checks/1"))[0], 404);
  assert.equal((await call("PUT", "/checks", { name: "nightly", url: expected.url }))[0], 409);
  assert.equal((await call("PUT", "/jobs", { name: "shop" }))[0], 409);
  assert.equal((await call("POST", "/checks/2/pause"))[1].state.status, "paused");
  await call("PUT", "/checks", { name: "shop", timeout: 6 });
  assert.equal(store.dueChecks(Date.now() + HOUR).jobs.length, 0, "it is still paused");
  assert.equal((await call("POST", "/checks/2/resume"))[1].state.status, "new");
  assert.equal(store.dueChecks(Date.now()).jobs.length, 1);
});

test("resuming a job that isn't paused changes nothing", async (t) => {
  const { store, alerts, call } = await start(t);
  await store.write(() => store.ping(1, { job: "a", env: "production", state: "fail" }, 1));
  await store.write(() => alerts.group(Date.now()));
  assert.equal((await call("POST", "/jobs/1/resume"))[1].state.status, "failing");
  assert.equal(alerts.open().length, 1);
});

test("bad input is refused, by name, and changes nothing", async (t) => {
  const { store, call } = await start(t);
  const url = "https://shop.example";
  for (const [path, body, expected] of [
    ["/jobs", { name: "a", schedul: "x" }, /Unknown field "schedul"/],
    ["/jobs", '{"name":"a","__proto__":1}', /Unknown field "__proto__"/],
    ["/jobs", { name: "a", url }, /Unknown field "url"/],
    ["/jobs", {}, /needs a name/],
    ["/jobs", { name: 5 }, /name must be a text/],
    ["/jobs", { name: "x".repeat(201) }, /name can have 200/],
    ["/jobs", { name: "a", grace: "60" }, /grace must be a number/],
    ["/jobs", { name: "a", failures: 1.5 }, /failures must be .* without a fraction/],
    ["/jobs", { name: "a", limit: 0 }, /limit must be a number from 1/],
    ["/jobs", { name: "a", schedule: "every 5 seconds" }, /shortest schedule/],
    ["/jobs", { name: "a", timezone: "Mars/Base" }, /Mars/],
    ["/jobs", { name: "a", project: "nope" }, /no such project.*test/],
    ["/checks", { name: "a" }, /needs a url/],
    ["/checks", { name: "a", url: "ftp://shop.example" }, /https/],
    ["/checks", { name: "a", url, status: 99 }, /status must be a number from 200 to 599/],
    ["/checks", { name: "a", url, schedule: null }, /schedule must be/],
    ["/jobs", "{", /not valid JSON/],
    ["/jobs", "[]", /JSON object/],
  ] as const) {
    const [status, answer] = await call("PUT", path, body);
    assert.equal(status, 400, JSON.stringify(body));
    assert.match(answer.error, expected);
  }
  assert.match((await call("GET", "/jobs?enviroment=a"))[1].error, /Unknown field "enviroment"/);
  assert.equal((await call("GET", "/alerts?limit=abc"))[0], 400);
  assert.equal((await call("PUT", "/jobs?env=staging", { name: "a" }))[0], 400);
  assert.deepEqual(store.jobs(), []);

  await call("POST", "/projects", { name: "shop" });
  assert.match((await call("PUT", "/jobs", { name: "a" }))[1].error, /needs a project.*test, shop/);
  assert.equal((await call("PUT", "/jobs", { name: "a", project: "shop" }))[1].project, 2);
  for (const until of [
    "soon",
    "06-30-2027",
    "Jan-2027",
    "2027-06-30Z",
    "2027-02-30T00:00:00Z",
    "2099-01-01T00:00:00",
    "2000-01-01T00:00:00Z",
    "2999-01-01T00:00Z",
  ])
    assert.match((await call("POST", "/jobs/1/pause", { until }))[1].error, /^until must be/);
  assert.equal(store.job(1)?.state.status, "new");
});

test("only the admin token opens the API, and only as JSON from its own site", async (t) => {
  const { store, origin, send } = await start(t);
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const job = { name: "a" };
  for (const [expected, headers, body] of [
    [401, {}, job],
    [401, { cookie }, job],
    [401, { authorization: `Bearer ${agentToken("admin", "setup")}` }, job],
    [403, { ...ADMIN, origin: "https://evil.example" }, job],
    [415, { ...ADMIN, "content-type": "text/plain" }, job],
    [415, { ...ADMIN, "content-type": "application/x-www-form-urlencoded" }, "name=a"],
    [415, { ...ADMIN, "content-encoding": "gzip" }, job],
    [413, ADMIN, { name: "a".repeat(200_000) }],
  ] as const) {
    const response = await send("PUT", "/jobs", body, headers);
    assert.equal(response.status, expected, JSON.stringify(headers));
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }
  const preflight = await send("OPTIONS", "/jobs", undefined, { origin: "https://evil.example" });
  assert.ok(preflight.status >= 400);
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(store.jobs(), []);

  const wrong = await send("PATCH", "/jobs", {});
  assert.deepEqual([wrong.status, wrong.headers.get("allow")], [405, "GET, PUT"]);
  assert.equal((await send("GET", "/nothing")).status, 404);
  assert.equal((await send("GET", "/openapixjson")).status, 404);
});

test("projects and keys are managed", async (t) => {
  const { call, origin } = await start(t);
  const [made, shop] = await call("POST", "/projects", { name: "shop" });
  assert.equal(made, 201);
  const [first] = shop.keys;
  const number = (dsn: string) => dsn.split("@hoof.example/")[1] ?? "";
  assert.equal(first.dsn, `https://${first.key}@hoof.example/${number(first.dsn)}`);
  assert.match(
    number(first.dsn),
    /^\d{8,15}$/,
    "a number, for Sentry's SDKs, that isn't the project's",
  );
  for (const project of [2, Number(number(first.dsn))])
    assert.equal((await call("PUT", "/jobs", { name: "job", project }))[1].project, 2);
  const ping = async (key: string) => (await fetch(`${origin}/p/${key}/job`)).status;
  assert.equal(await ping(first.key), 202);
  assert.equal((await call("POST", "/projects", { name: "shop" }))[0], 409);
  assert.equal((await call("PUT", "/projects/2", { name: "test" }))[0], 409);
  assert.equal((await call("PUT", "/projects/0", { name: "zero" }))[0], 404);
  assert.equal((await call("PUT", "/projects/2", { name: "web" }))[1].name, "web");
  const [added, more] = await call("POST", "/projects/2/keys");
  assert.deepEqual([added, more.keys.length], [201, 2]);
  assert.equal(more.keys[0].dsn, first.dsn, "a DSN stays the same");
  assert.equal(number(more.keys[1].dsn), number(first.dsn), "it is the project's");
  assert.equal((await call("DELETE", `/projects/1/keys/${first.key}`))[0], 404);
  assert.equal((await call("DELETE", `/projects/2/keys/${first.key}`))[0], 200);
  assert.deepEqual([await ping(first.key), await ping(more.keys[1].key)], [401, 202]);
  assert.equal((await call("DELETE", "/projects/2"))[0], 200);
  assert.equal((await call("DELETE", "/projects/2"))[0], 404);
  const [, { projects }] = await call("GET", "/projects");
  assert.deepEqual(
    projects.map((one: any) => one.name),
    ["test"],
  );
});

test("spaces and line ends around text are dropped, so pings reach the job", async (t) => {
  const { store, origin, call } = await start(t);
  const [, job] = await call("PUT", "/jobs", { name: "nightly\n", env: " staging " });
  assert.deepEqual([job.name, job.env], ["nightly", "staging"]);
  assert.equal((await call("PUT", "/jobs", { name: "nightly", env: "staging" }))[1].id, job.id);
  assert.equal((await call("PUT", "/jobs", { name: " \n" }))[0], 400);
  const key = store.projects()[0]?.keys[0]?.key;
  await fetch(`${origin}/ping/${key}/nightly?env=staging`);
  assert.equal(store.jobs().length, 1);
  assert.equal(store.job(job.id)?.state.status, "ok");
});

test("a job that is paused expects nothing, also when a ping changes its schedule", async (t) => {
  const { store, call } = await start(t);
  const [, { id }] = await call("PUT", "/jobs", { name: "a", schedule: "0 2 * * *" });
  await call("POST", `/jobs/${id}/pause`);
  const config = { ...store.job(id)?.config, schedule: "30 4 * * *" } as JobConfig;
  const ping = { job: "a", env: "production", state: "ok" as const, config };
  await store.write(() => store.ping(1, ping, Date.now()));
  const [, paused] = await call("GET", `/jobs/${id}`);
  assert.deepEqual([paused.state.status, paused.state.due], ["paused", null]);
  const [, resumed] = await call("POST", `/jobs/${id}/resume`);
  assert.match(new Date(resumed.state.due).toISOString(), /T04:30:00/);
  await call("POST", `/jobs/${id}/pause`);
  await call("PUT", "/jobs", { name: "a", schedule: "15 5 * * *" });
  const [, again] = await call("POST", `/jobs/${id}/resume`);
  assert.match(new Date(again.state.due).toISOString(), /T05:15:00/);
});

test("an alert is acknowledged and snoozed, and an issue is marked", async (t) => {
  const { store, alerts, call } = await start(t);
  await store.write(() => {
    store.ping(1, { job: "a", env: "production", state: "fail" }, Date.now());
    store.addEvents(1, [{ time: Date.now(), kind: "error", type: "A", message: "x" }]);
  });
  await store.write(() => alerts.group(Date.now()));
  const { id } = alerts.open().find(({ kind }) => kind === "job") ?? { id: 0 };
  const [, seen] = await call("POST", `/alerts/${id}/acknowledge`, { by: "Sam" });
  assert.deepEqual([seen.acked_by, seen.remind], ["Sam", null]);
  const [, snoozed] = await call("POST", `/alerts/${id}/acknowledge`, { hours: 4 });
  assert.equal(snoozed.acked_by, "the API");
  assert.ok(snoozed.remind > Date.now() + 3 * HOUR);
  assert.equal((await call("POST", `/alerts/${id}/acknowledge`, { hours: 0 }))[0], 400);
  assert.equal((await call("POST", "/alerts/99/acknowledge"))[0], 404);
  // Errors have no reminders, so hours must not start any.
  const error = alerts.open().find(({ kind }) => kind === "error")?.id;
  const [, taken] = await call("POST", `/alerts/${error}/acknowledge`, { by: "Sam", hours: 4 });
  assert.deepEqual([taken.acked_by, taken.remind], ["Sam", null]);

  const [, fixed] = await call("PUT", "/issues/1", { status: "fixed", by: "Sam" });
  assert.deepEqual([fixed.status, fixed.changed_by], ["fixed", "Sam"]);
  assert.equal((await call("GET", "/issues?status=fixed"))[1].issues.length, 1);
  assert.equal((await call("PUT", "/issues/1", { status: "gone" }))[0], 400);
  const [, ignored] = await call("PUT", "/issues/1", { status: "ignored", for: 3600, times: 5 });
  assert.deepEqual([ignored.until - ignored.changed, ignored.more], [HOUR, 5]);
  const wrong = [
    { for: 0 },
    { for: "1h" },
    { times: 1.5 },
    { times: 1e9 },
    { status: "fixed", times: 1 },
  ];
  for (const one of wrong)
    assert.equal((await call("PUT", "/issues/1", { status: "ignored", ...one }))[0], 400);
  assert.equal((await call("PUT", "/issues/99", { status: "open" }))[0], 404);
  await call("DELETE", "/jobs/1");
  assert.equal((await call("POST", `/alerts/${id}/acknowledge`))[0], 409);
});

test("a pause ends by itself, also after a restart, and raises no alert", async () => {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  try {
    let store = await Store.open(folder);
    // The clock stands still, so that hours pass at once.
    const clock = { now: Date.UTC(2026, 0, 5, 1, 30) };
    await store.write(() => store.addProject("test"));
    const server = serve(
      store,
      new Alerts(store, []),
      "admin",
      new URL("http://localhost"),
      () => clock.now,
    ).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    const send = async (method: string, path: string, body: object) => {
      const headers = { ...ADMIN, "content-type": "application/json" };
      const init = { method, headers, body: JSON.stringify(body) };
      assert.ok((await fetch(origin + path, init)).ok);
    };
    const until = new Date(clock.now + 2 * HOUR).toISOString();
    await send("PUT", "/jobs", { name: "nightly", schedule: "0 2 * * *" });
    await send("PUT", "/jobs", { name: "often", schedule: "every 5 minutes" });
    await send("PUT", "/checks", { name: "shop", url: "https://shop.example" });
    for (const id of [1, 2, 3]) await send("POST", `/jobs/${id}/pause`, { until });
    server.closeAllConnections();
    server.close();
    await store.close();

    store = await Store.open(folder);
    const alerts = new Alerts(store, []);
    const statuses = () => store.jobs().map(({ state }) => state.status);
    const pass = async (minutes: number) => {
      for (let minute = 0; minute < minutes; minute++) {
        clock.now += 60_000;
        await store.write(() => store.tick(clock.now));
        await store.write(() => alerts.group(clock.now));
      }
    };
    await store.write(() => store.tick(clock.now));
    await pass(119);
    assert.deepEqual(statuses(), ["paused", "paused", "paused"]);
    await pass(1);
    assert.deepEqual(statuses(), ["new", "new", "new"]);
    assert.equal(store.dueChecks(clock.now).jobs.length, 1, "a check runs at once");
    assert.equal(store.job(1)?.state.due, Date.UTC(2026, 0, 6, 2), "not the run that was missed");
    await pass(9);
    assert.equal(alerts.list(10).length, 0);
    // It is really watched again.
    await pass(3);
    assert.equal(store.job(2)?.state.status, "late");
    assert.equal(alerts.open().length, 1);
    await store.close();
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("the description has every route, and every route that it has answers", async (t) => {
  const { store, alerts, call } = await start(t);
  const [, { openapi, paths }] = await call("GET", "/openapi.json");
  assert.equal(openapi, "3.1.0");
  const described = Object.entries(paths as Record<string, object>).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => `${method.toUpperCase()} ${path.replace("/api/v1", "")}`),
  );
  const both = (path: string) =>
    ["GET", "PUT"]
      .map((method) => `${method} ${path}`)
      .concat(
        ["GET", "DELETE"].map((method) => `${method} ${path}/{id}`),
        ["pause", "resume"].map((action) => `POST ${path}/{id}/${action}`),
      );
  const expected = [
    ...both("/jobs"),
    ...both("/checks"),
    ...["GET", "POST"].map((method) => `${method} /projects`),
    ...["PUT", "DELETE"].map((method) => `${method} /projects/{id}`),
    "POST /projects/{id}/filters/test",
    "POST /projects/{id}/keys",
    "DELETE /projects/{id}/environments",
    "DELETE /projects/{id}/keys/{key}",
    "GET /activity",
    "GET /alerts",
    "POST /alerts/{id}/acknowledge",
    "POST /alerts/test",
    ...["GET", "PUT"].map((method) => `${method} /channels`),
    "DELETE /channels/{id}",
    "POST /channels/{id}/test",
    ...["GET", "POST"].map((method) => `${method} /incidents`),
    ...["PUT", "DELETE"].map((method) => `${method} /incidents/{id}`),
    "GET /issues",
    "PUT /issues/{id}",
    "GET /changes",
    "GET /deploys",
    "GET /events",
    "GET /endpoints",
    "GET /traces/{trace}",
    "GET /metrics",
    "GET /vitals",
    "POST /backup",
    "GET /openapi.json",
  ];
  assert.deepEqual(described.toSorted(), expected.toSorted());

  await store.write(() => {
    store.addEvents(1, [
      { time: Date.now(), kind: "error", type: "A", message: "x" },
      {
        time: Date.now(),
        kind: "trace",
        trace: "a".repeat(32),
        data: { spans: [{ ids: "a-", name: "x", at: 0, ms: 1, attributes: {} }] },
      },
    ]);
    store.ping(1, { job: "a", env: "production", state: "ok" }, Date.now());
  });
  await store.flush();
  await store.write(() => alerts.group(Date.now()));
  const bodies: Record<string, object> = {
    "PUT /jobs": { name: "a" },
    "PUT /checks": { name: "b", url: "https://shop.example" },
    "POST /projects": { name: "c" },
    "POST /projects/{id}/filters/test": { drop: ["env: x"] },
    "PUT /projects/{id}": { name: "d" },
    "DELETE /projects/{id}/environments": { name: "production" },
    "PUT /issues/{id}": { status: "open" },
    "POST /incidents": { title: "f", text: "g", state: "identified" },
    "PUT /channels": {
      name: "e",
      kind: "webhook",
      settings: { url: "http://127.0.0.1", secret: "s" },
    },
  };
  // What deletes comes last, and a project after what is in it.
  const deletes = described.filter((name) => name.startsWith("DELETE"));
  const project = "DELETE /projects/{id}";
  const others = described.filter((name) => !deletes.includes(name));
  const order = [...others.toSorted((a, b) => a.length - b.length), ...deletes];
  for (const name of [...order.filter((one) => one !== project), project]) {
    const [method = "", path = ""] = name.split(" ");
    const id = path.startsWith("/checks") ? 2 : 1;
    const key = store.projects()[0]?.keys[0]?.key ?? "";
    const real = path
      .replace("{id}", String(id))
      .replace("{key}", key)
      .replace("{trace}", "a".repeat(32));
    const [status, answer] = await call(method, real, bodies[name]);
    assert.ok(status === 200 || status === 201, `${name}: ${status} ${JSON.stringify(answer)}`);
  }
});

test("a source keeps a job for itself, and what leaves its file goes back to the default", async (t) => {
  const { call } = await start(t);
  const place = { name: "nightly", source: "shop" };
  await call("PUT", "/jobs", { name: "nightly", failures: 3, limit: 60 });
  const [, taken] = await call("PUT", "/jobs", { ...place, limit: 90, grace: 60, public: "N" });
  assert.deepEqual(taken.source, { name: "shop", settings: ["grace", "limit", "public"] });
  const other = await call("PUT", "/jobs", { ...place, source: "blog", grace: 1 });
  const refusal = `The file of the source "shop" keeps this. Take it out there first.`;
  assert.deepEqual(other, [409, { error: refusal }]);

  // By hand, everything can still be changed.
  await call("PUT", "/jobs", { name: "nightly", limit: 120 });
  const [, less] = await call("PUT", "/jobs", { ...place, grace: 60 });
  assert.deepEqual([less.config.limit, less.config.grace, less.public], [86_400, 60, null]);
  assert.equal(less.config.failures, 3, "it was never in the file");
  assert.deepEqual(await call("PUT", "/jobs", { ...place, grace: 60 }), [200, less]);

  const [, free] = await call("PUT", "/jobs", { ...place, source: null });
  assert.deepEqual([free.source, free.config], [null, less.config]);
  assert.equal((await call("PUT", "/jobs", { ...place, source: "blog" }))[1].source.name, "blog");
});

test("a dry run says what would change, also of what is secret, and changes nothing", async (t) => {
  const { store, call } = await start(t);
  const check = { name: "shop", url: "https://shop.example/", method: "POST" };
  const secret = { ...check, headers: { "X-Key": "one", Accept: "*/*" }, body: "two" };
  const dry = async (given: object) => {
    const [status, { changed, error }] = await call("PUT", "/checks", { ...given, dryRun: true });
    return [status, changed ?? error];
  };
  const [status, added] = await dry(secret);
  assert.deepEqual([status, added.includes("headers")], [200, true]);
  assert.deepEqual(await call("GET", "/checks"), [200, { checks: [] }]);

  await call("PUT", "/checks", secret);
  const before = [store.jobs(), store.secrets(1), store.pending()];
  assert.deepEqual(await dry(secret), [200, []]);
  const sorted = { ...secret, headers: { Accept: "*/*", "X-Key": "one" } };
  assert.deepEqual(await dry(sorted), [200, []]);
  assert.deepEqual(await dry({ ...secret, headers: { "X-Key": "1", Accept: "*/*" } }), [
    200,
    ["headers"],
  ]);
  assert.deepEqual(await dry({ ...secret, body: "2", timeout: 5 }), [200, ["timeout", "body"]]);
  assert.deepEqual(await dry({ ...secret, source: "s" }), [200, ["source"]]);
  assert.deepEqual(await dry({ ...secret, timeout: 99 }), [
    400,
    "timeout must be a number from 1 to 30, without a fraction.",
  ]);
  assert.deepEqual([store.jobs(), store.secrets(1), store.pending()], before);
  const wrong = await call("PUT", "/jobs", { name: "a", dryRun: "yes" });
  assert.deepEqual(wrong, [400, { error: "dryRun must be true or false." }]);
});
