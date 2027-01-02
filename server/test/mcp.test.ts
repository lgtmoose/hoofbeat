import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import { DEFAULTS } from "../src/rules.ts";
import { save } from "../src/setup.ts";
import { attempt, type Site } from "../src/checks.ts";
import { Store, type Job } from "../src/store.ts";

const NOW = "2026-07-28";
const VERSION = "io.modelcontextprotocol/protocolVersion";

async function start(t: TestContext, allowPrivate = false) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const alerts = new Alerts(store, [], { remindMs: 3_600_000 });
  const url = new URL("https://hoof.example");
  const server = serve(store, alerts, "admin", url, Date.now, allowPrivate).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });

  const post = (body: unknown, headers: Record<string, string> = {}, token = "write") =>
    fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${/^(read|write|setup)$/.test(token) ? agentToken("admin", token as "read") : token}`,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  /** Calls a tool as a client of the newest version does. */
  const call = async (name: string, input: object = {}, token = "write") => {
    const _meta = { [VERSION]: NOW, "io.modelcontextprotocol/clientCapabilities": {} };
    const response = await post(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input, _meta } },
      { "mcp-protocol-version": NOW, "mcp-method": "tools/call", "mcp-name": name },
      token,
    );
    const { result, error } = (await response.json()) as Record<string, any>;
    if (error) return error;
    const [{ text }] = result.content;
    return result.isError ? text : JSON.parse(text);
  };
  const fail = async (message: string) => {
    const type = `${message.split(" ")[0]}Error`;
    const stack = `${type}: ${message}\n    at pay (/app/src/pay.js:4:2)`;
    const attributes = { "exception.stacktrace": stack };
    await store.write(() => {
      store.addEvents(1, [
        { time: Date.now(), kind: "error", env: "production", type, message, data: { attributes } },
      ]);
      store.ping(1, { job: "backup", env: "production", state: "fail", message }, Date.now());
    });
    await store.write(() => alerts.group(Date.now()));
    await store.flush();
  };
  return { store, alerts, origin, post, call, fail };
}

test("an agent finds a problem, says it is on it, and marks it as fixed", async (t) => {
  const { store, alerts, call, fail } = await start(t);
  await fail("Payment refused");
  const found = await call("list_problems");
  assert.equal(found.broken_jobs[0].name, "backup");
  assert.equal(found.issues.length, 1);
  assert.equal(found.alerts.length, 2);
  assert.equal(found.more, false);
  assert.deepEqual((await call("list_problems", { env: "staging" })).issues, []);

  assert.deepEqual(
    found.alerts.map((alert: any) => [alert.acknowledged_by, alert.snoozed_until]),
    [
      [null, null],
      [null, null],
    ],
  );
  const issue = await call("get_issue", { id: found.issues[0].id });
  assert.match(issue.latest[0].stack, /at pay/);
  assert.equal(issue.link, `https://hoof.example/errors/${issue.id}`);
  assert.ok(!("people" in issue), "the error doesn't say who");
  const known = {
    time: Date.now(),
    kind: "error",
    env: "staging",
    data: { user: { id: 7 } },
  } as const;
  const [ofOne] = await store.write(() => store.addEvents(1, [known, known]));
  await store.flush();
  assert.equal((await call("get_issue", { id: ofOne })).people, 1);
  t.mock.method(store, "people", () => "These are too many errors to count.", { times: 1 });
  assert.match((await call("get_issue", { id: ofOne })).people, /too many errors to count/);
  const job = await call("get_job", {
    id: (await call("list_jobs", { search: "BACK" })).jobs[0].id,
  });
  assert.equal(job.runs[0].output, "Payment refused");

  const { id } = found.alerts.find((alert: any) => alert.about[0].issue);
  const acknowledged = await call("acknowledge_alert", { id, by: "Claude", hours: 2 });
  assert.equal(acknowledged.acknowledged_by, "Claude");
  assert.equal(acknowledged.snoozed_until, null, "an error has no reminders");
  const broken = found.alerts.find((alert: any) => alert.id !== id).id;
  const snoozed = await call("acknowledge_alert", { id: broken, by: "Claude", hours: 2 });
  assert.ok(Date.parse(snoozed.snoozed_until) > Date.now());
  assert.equal(alerts.get(id)?.acked_by, "Claude");

  const fixed = await call("set_issue_status", { id: issue.id, status: "fixed", by: "Claude" });
  assert.equal(fixed.reason, "Marked by Claude");
  assert.equal(store.issue(issue.id)?.status, "fixed");
  assert.match(await call("acknowledge_alert", { id, by: "Claude" }), /It may be over/);
});

test("a flood of errors still fits in one answer", async (t) => {
  const { store, alerts, call } = await start(t);
  await store.write(() => store.addProject("shop"));
  const env = "x".repeat(150);
  const long = `Traceback${"\n  File a.py, line 1".repeat(2000)}\nValueError: the cause`;
  // Letters, because errors that differ only in a number are one issue.
  const name = (n: number) => String.fromCharCode(97 + (n % 26), 97 + Math.floor(n / 26));
  for (let batch = 0; batch < 3; batch++) {
    await store.write(() =>
      store.addEvents(
        2,
        Array.from({ length: 200 }, (_, n) => ({
          time: Date.now(),
          kind: "error" as const,
          env,
          type: `Error${name(batch)}${name(n)}`,
          message: "x",
          data: { attributes: { "exception.stacktrace": long } },
        })),
      ),
    );
    await store.write(() => alerts.group(Date.now() + batch * 600_000));
  }
  await store.flush();
  const found = await call("list_problems", { env });
  assert.ok(found.alerts.length > 0);
  assert.equal(found.alerts[0].about.length, 10);
  assert.ok(found.alerts[0].about_total >= 200);
  assert.equal(found.alerts[0].project, "shop");
  assert.equal(found.issues[0].project, "shop");
  assert.equal(found.issues.length, 50);
  assert.equal(found.more, true);
  assert.ok(JSON.stringify(found).length < 60_000);
  const first = store
    .issues("open", { env }, 1000)
    .filter((issue) => alerts.changes(1).some((change) => change.issue === issue.id))
    .toSorted((a, b) => b.id - a.id);
  assert.ok(first.length > 10);
  await store.write(() =>
    first.slice(1).forEach(({ id }) => store.resolve(id, "fixed", "Sam", Date.now())),
  );
  const left = (await call("list_problems", { env: String(env).toUpperCase() })).alerts.at(-1);
  assert.equal(left.about[0].issue, first[0]?.id);
  assert.equal(left.about[0].status, "failing");
  const { stack } = (await call("get_issue", { id: found.issues[0].id })).latest[0];
  assert.match(stack, /^Traceback[^]*\[cut\][^]*the cause$/);
});

test("a tool explains what is wrong with its input, and changes nothing", async (t) => {
  const { store, call, fail } = await start(t);
  await fail("Payment refused");
  const wrong: [string, object, RegExp][] = [
    ["get_issue", {}, /^id must be a whole number/],
    ["get_issue", { id: "1" }, /^id must be/],
    ["get_issue", { id: 99 }, /no issue 99/],
    ["get_job", { id: 99 }, /no job 99/],
    ["search_events", { kind: "toString" }, /error, log or run/],
    ["search_events", { project: "nope" }, /no project "nope"/],
    ["search_events", { from: "2026-01-31T09:30:00" }, /with a zone/],
    ["search_events", { limit: 51 }, /from 1 to 50/],
    ["recent_changes", { hours: 169 }, /from 1 to 168/],
    ["acknowledge_alert", { id: 1 }, /^by is needed/],
    ["acknowledge_alert", { id: 1, by: "Claude", hours: 1000 }, /from 1 to 168/],
    ["set_issue_status", { id: 1, by: "Claude", status: "done" }, /fixed, ignored or open/],
    ["set_issue_status", { id: 1, by: " ", status: "fixed" }, /^by is needed/],
  ];
  for (const [name, input, words] of wrong) assert.match(await call(name, input), words);
  assert.equal(store.issue(1)?.status, "open");
});

test("only an agent token gets in, and one that reads can't change anything", async (t) => {
  const { store, origin, post, call, fail } = await start(t);
  await fail("Payment refused");
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const project = store.projects()[0]?.keys[0]?.key as string;
  for (const token of ["admin", project, "x"])
    assert.equal((await post(list, {}, token)).status, 401, token);
  assert.equal((await post(list, { origin: "https://evil.example" })).status, 403);
  const jobs = await fetch(`${origin}/api/v1/jobs`, {
    headers: { authorization: `Bearer ${agentToken("admin", "write")}` },
  });
  assert.equal(jobs.status, 401);

  const names = async (token: string) => {
    const { result } = (await (await post(list, {}, token)).json()) as Record<string, any>;
    return result.tools.map((tool: { name: string }) => tool.name);
  };
  const reads = "list_problems get_issue list_jobs get_job search_events recent_changes".split(" ");
  assert.deepEqual(await names("read"), reads);
  assert.deepEqual(await names("write"), [...reads, "acknowledge_alert", "set_issue_status"]);
  const sets = ["set_job", "set_check", "pause_job", "resume_job"];
  const writes = ["acknowledge_alert", "set_issue_status"];
  assert.deepEqual(await names("setup"), [...reads, ...writes, ...sets]);
  for (const token of ["read", "write"])
    assert.equal((await call("set_job", { name: "a", by: "x" }, token)).code, -32602);
  assert.equal(store.find(1, "a", "production"), undefined);
  const input = { id: 1, status: "ignored", by: "Claude" };
  assert.equal((await call("set_issue_status", input, "read")).code, -32602);
  assert.equal(store.issue(1)?.status, "open");
  assert.equal((await call("list_problems", {}, "read")).issues.length, 1);
});

test("clients of older and newer versions are answered", async (t) => {
  const { origin, post } = await start(t);
  const ask = async (
    method: string,
    params: object = {},
    headers = {},
  ): Promise<Record<string, any>> => {
    const response = await post({ jsonrpc: "2.0", id: 7, method, params }, headers);
    return { status: response.status, ...((await response.json()) as object) };
  };
  const old = await ask("initialize", { protocolVersion: "2025-06-18" });
  assert.equal(old["result"].protocolVersion, "2025-06-18");
  assert.equal(old["id"], 7);
  const unknown = await ask("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(unknown["result"].protocolVersion, "2025-11-25");
  const ready = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(ready.status, 202);
  assert.equal(await ready.text(), "");
  assert.deepEqual((await ask("ping"))["result"], {});
  assert.equal((await ask("ping", {}, { "mcp-protocol-version": "1999-01-01" }))["status"], 400);
  assert.equal((await ask("resources/list"))["error"].code, -32601);

  const params = { _meta: { [VERSION]: NOW } };
  const headers = { "mcp-protocol-version": NOW, "mcp-method": "server/discover" };
  const { result } = await ask("server/discover", params, headers);
  assert.equal(result.resultType, "complete");
  assert.ok(result.supportedVersions.includes(NOW));
  const wrong: [string, object, object, number, number][] = [
    ["tools/list", params, headers, 400, -32020],
    ["server/discover", params, {}, 400, -32020],
    ["server/discover", {}, headers, 400, -32020],
    ["prompts/list", params, { ...headers, "mcp-method": "prompts/list" }, 404, -32601],
    [
      "server/discover",
      { _meta: { [VERSION]: "2099-01-01" } },
      { ...headers, "mcp-protocol-version": "2099-01-01" },
      400,
      -32022,
    ],
  ];
  for (const [method, given, sent, status, code] of wrong) {
    const response = await ask(method, given, sent);
    assert.equal(response["status"], status, method);
    assert.equal(response["error"].code, code, method);
  }

  for (const body of ["{", "null", "[]", "3", "{}"]) assert.equal((await post(body)).status, 400);
  const get = await fetch(`${origin}/mcp`, {
    headers: { authorization: `Bearer ${agentToken("admin", "read")}` },
  });
  assert.equal(get.status, 405);
});

test("an agent searches events and sees what changed, in short answers", async (t) => {
  const { store, call, fail } = await start(t);
  await store.write(() => store.addProject("shop"));
  await fail("Payment refused");
  await store.write(() =>
    store.addEvents(
      2,
      Array.from({ length: 120 }, (_, n) => ({
        time: Date.now(),
        kind: "log" as const,
        env: "staging",
        service: "web",
        level: "warn",
        message: `${n} ${"long ".repeat(2000)}`,
      })),
    ),
  );
  await store.flush();
  const first = await call("search_events", { project: "shop", limit: 50 }, "read");
  assert.equal(first.events.length, 50);
  assert.ok(JSON.stringify(first).length < 40_000);
  assert.equal(first.events[0].project, "shop");
  assert.match(first.events[0].time, /^\d{4}-.*Z$/);
  assert.match(first.events[0].link, /^https:\/\/hoof\.example\/events\/\d+$/);
  const input = { project: "shop", limit: 50, before: first.next_before };
  const next = await call("search_events", input);
  assert.match(next.events[0].message, /^69 /);
  const [run] = (await call("search_events", { kind: "run", text: "REFUSED" })).events;
  assert.deepEqual([run.kind, run.job, run.level], ["run", "backup", "fail"]);
  const [error] = (await call("search_events", { kind: "error", env: "production" })).events;
  assert.deepEqual([error.type, error.issue], ["PaymentError", 1]);
  const past = { to: new Date(Date.now() - 3_600_000).toISOString() };
  assert.deepEqual((await call("search_events", past)).events, []);
  assert.equal(first.warning, undefined);
  store.flushError = "the disk is full";
  assert.match((await call("search_events", past)).warning, /can't be searched yet/);

  await call("set_issue_status", { id: 1, status: "fixed", by: "Claude" });
  const { jobs, issues, more } = await call("recent_changes", {}, "read");
  assert.deepEqual([jobs[0].job, jobs[0].from, jobs[0].to], ["backup", "new", "failing"]);
  assert.equal(jobs[0].project, "test");
  assert.deepEqual([issues[0].id, issues[0].reason], [1, "Marked by Claude"]);
  assert.equal(more, false);
  const elsewhere = await call("recent_changes", { env: "staging" });
  assert.deepEqual([elsewhere.jobs, elsewhere.issues], [[], []]);
});

test("an agent reads which trace an error and a run were in", async (t) => {
  const { store, call } = await start(t);
  const trace = "a".repeat(32);
  const event = {
    time: Date.now(),
    kind: "error",
    type: "E",
    message: "x",
    data: {},
    trace,
  } as const;
  await store.write(() => {
    store.addEvents(1, [event]);
    store.ping(1, { job: "import", env: "production", state: "ok", trace }, Date.now());
  });
  await store.flush();
  assert.equal((await call("get_issue", { id: 1 })).latest[0].trace, trace);
  assert.equal((await call("get_job", { id: 1 })).runs[0].trace, trace);
  const { events } = await call("search_events");
  assert.deepEqual(
    events.map((one: { trace: string }) => one.trace),
    [trace, trace],
  );
});

test("an issue that came back is a recent change", async (t) => {
  const { store, alerts } = await start(t);
  const now = Date.now();
  const error = (time: number, release: string) => ({
    time,
    release,
    kind: "error" as const,
    env: "production",
    type: "A",
    message: "x",
  });
  await store.write(() => store.addEvents(1, [error(now - 1000, "1")]));
  await store.write(() => alerts.group(now - 1000));
  await store.write(() => {
    store.resolve(1, "fixed", "Sam", now - 500);
    store.addEvents(1, [error(now, "2")]);
  });
  // The first message was over five minutes ago.
  await store.write(() => alerts.group(now + 400_000));
  assert.equal(store.movedIssues(now + 300_000, 10)[0]?.status, "open");
  assert.equal(store.movedIssues(now + 500_000, 10).length, 0);
});

test("an agent with the setup token sets up a job and a check, under its own name", async (t) => {
  const { store, call } = await start(t);
  const by = "Claude, for Sam";
  const setUp = (name: string, input: object) => call(name, { by, ...input }, "setup");
  const job = await setUp("set_job", { name: "nightly", schedule: "0 2 * * *", grace: 60 });
  assert.deepEqual([job.status, job.config.schedule, job.config.grace], ["new", "0 2 * * *", 60]);
  const site = await setUp("set_check", {
    name: "shop",
    url: "https://shop.example/",
    status: 204,
  });
  assert.equal(site.check.status, 204);
  assert.equal(store.job(site.id)?.config.schedule, "every 5 minutes");

  const until = new Date(Date.now() + 3_600_000).toISOString();
  const paused = await setUp("pause_job", { id: site.id, until });
  assert.deepEqual([paused.status, paused.paused_until, paused.next], ["paused", until, null]);
  assert.match(paused.reason, /^Paused by Claude, for Sam until /);
  assert.equal((await setUp("resume_job", { id: site.id })).status, "new");

  for (const [name, input, expected] of [
    ["set_job", { name: "nightly", graec: 5 }, /Unknown field "graec"/],
    ["set_job", { name: "nightly", public: "Buy now" }, /Unknown field "public"/],
    ["set_check", { name: "shop", public: "Buy now" }, /Unknown field "public"/],
    ["set_job", { name: "nightly", by: " \n" }, /needs a by/],
    ["set_job", { name: "nightly", schedule: "sometimes" }, /settings/],
    ["set_job", { name: "shop" }, /belongs to a website check/],
    ["set_check", { name: "new" }, /needs a url/],
    ["pause_job", { id: 99 }, /There is no job 99/],
    ["pause_job", { id: 1, until: "tomorrow" }, /until must be a time with a zone/],
  ] as const)
    assert.match(await setUp(name, input), expected);
  assert.equal(store.jobs().length, 2);

  await store.flush();
  const { events } = await call("search_events", { service: "hoofbeat" });
  assert.deepEqual(events.map((event: any) => event.message).toReversed(), [
    `${by} added the job nightly`,
    `${by} added the check shop`,
    `${by} paused the check shop`,
    `${by} resumed the check shop`,
  ]);
});

test("an agent can't reach a private address, or break a check that asks one", async (t) => {
  const { store, call, origin } = await start(t, true);
  const url = `${origin}/health`;
  const agent = (input: object) => call("set_check", { by: "Claude", ...input }, "setup");
  const person = (input: object) =>
    save(store, "check", { ...input }, { by: "Sam", now: Date.now() });
  const isRead = async (name: string) => {
    const { site } = store.find(1, name, "production") ?? {};
    return !(await attempt(site as Site, { allowPrivate: true })).problem;
  };
  await agent({ name: "one", url });
  assert.equal(await isRead("one"), false);
  const { id } = store.find(1, "one", "production") ?? {};
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const headers = { cookie: String(login.headers.get("set-cookie")).split(";")[0] as string };
  for (const path of [`/checks/${id}`, `/jobs/${id}`])
    assert.match(
      await (await fetch(origin + path, { headers })).text(),
      /never asks a private address/,
    );
  // As a form does, which sends every field again.
  await person({ name: "one", url, timeout: 5 });
  assert.equal(await isRead("one"), false, "it is still the address of the agent");
  await agent({ name: "one", contains: "x" });
  await person({ name: "one", url: `${url}?a=1`, contains: null });
  assert.equal(await isRead("one"), true);

  await agent({ name: "one", schedule: "every 1 hour", failures: 3 });
  assert.equal(store.find(1, "one", "production")?.config.failures, 3);
  for (const input of [{ contains: "x" }, { status: 204 }, { url: "https://shop.example/" }])
    assert.match(await agent({ name: "one", ...input }), /Only a person can change what/);
  assert.equal(await isRead("one"), true);
});

test("where private addresses are refused, agents can change any check", async (t) => {
  const { store, call } = await start(t);
  const who = { by: "Sam", now: Date.now() };
  const { job } = await save(store, "check", { name: "a", url: "https://a.example/" }, who);
  const agent = (input: object) =>
    call("set_check", { by: "Claude", name: "a", ...input }, "setup");
  await agent({ contains: "[comment removed" });
  assert.equal(store.job(job.id)?.site?.publicOnly, undefined);
  await agent({ url: "https://b.example/" });
  assert.equal(store.job(job.id)?.site?.publicOnly, true);
  // It is no secret that was hidden from a person.
  await save(store, "check", { name: "a", contains: "[comment removed]" }, who);
  assert.equal(store.job(job.id)?.site?.contains, "[comment removed]");
  assert.match(await agent({ contains: "[comment removed]" }), /shown without its secret/);
});

test("agents don't see the secrets in a check's address", async (t) => {
  const { store, call } = await start(t);
  const site = {
    url: "https://shop.example/health?token=s3cr3t-value&page=2",
    timeout: 10,
    certificateDays: 14,
  };
  const ping = { job: "shop", env: "production", state: "ok" as const, config: DEFAULTS };
  const id = await store.write(() => store.addCheck(1, ping, site, Date.now()));
  const { check } = await call("get_job", { id }, "read");
  assert.equal(
    check.url,
    "https://shop.example/health?token=[secret removed]&page=[value removed]",
  );
  for (const token of ["read", "write", "setup"]) {
    await store.write(() =>
      store.setSite(id, {
        ...site,
        url: "https://shop.example/a?code=zebra1&sig=zebra2=&zebra3",
      }),
    );
    const seen = (await call("get_job", { id }, token)).check.url;
    const gone = "[value removed]";
    assert.equal(seen, `https://shop.example/a?code=${gone}&sig=${gone}&${gone}`);
  }
  await store.write(() => store.setSite(id, site));
  const back = { name: "shop", url: check.url, by: "Claude" };
  assert.match(await call("set_check", back, "setup"), /shown without its secret/);
  assert.equal(store.job(id)?.site?.url, site.url);

  // An address of a server is shown whole, so an agent can change a part of it.
  const secret = {
    url: "https://203.0.113.7/health?to=ops@shop.example",
    contains: "2001:db8:1:2::7 ops@shop.example",
  };
  const made = await save(
    store,
    "check",
    { name: "ip", ...secret },
    { by: "Sam", now: Date.now() },
  );
  const other = made.job.id;
  const shown = (await call("get_job", { id: other }, "read")).check;
  assert.match(shown.url, /^https:\/\/203\.0\.113\.7\/health\?to=\[value removed\]$/);
  assert.match(shown.contains, /^2001:db8:1:2::7 \[email \w{10}\]$/);
  for (const [name, sent] of [
    ["url", shown.url],
    ["url", shown.url.replace("health", "healthz")],
    ["url", encodeURI(shown.url)],
    ["contains", shown.contains],
    ["contains", `${shown.contains} is here`],
  ])
    assert.match(
      await call("set_check", { name: "ip", [name]: sent, by: "Claude" }, "setup"),
      new RegExp(`This ${name} was shown without its secret`),
      sent,
    );
  assert.equal(store.job(other)?.site?.url, secret.url);
  assert.equal(store.job(other)?.site?.contains, secret.contains);
  const all = { name: "ip\n", timeout: 5, by: "Claude" };
  assert.equal((await call("set_check", all, "setup")).id, other, "text is trimmed");
});

test("a broken rule is told in the same words to agents and on the pages", async (t) => {
  const { store, alerts, call, origin } = await start(t);
  const input = { by: "Claude, for Sam", name: "import", rules: "rows > 0" };
  const { id, config } = await call("set_job", input, "setup");
  assert.equal(config.rules, "rows > 0");
  assert.match(await call("set_job", { ...input, rules: "rows" }, "setup"), /"rows" is not a rule/);
  await store.write(() => {
    const ping = { job: "import", env: "production", state: "ok" as const, metrics: { rows: 0 } };
    store.ping(1, ping, Date.now());
    store.publish(store.job(id) as Job, "Imports");
  });
  await store.write(() => alerts.group(Date.now()));
  await store.flush();
  const reason = "The run finished, but rows is 0 and must be > 0.";
  const found = await call("list_problems");
  assert.equal(found.broken_jobs[0].reason, reason);
  assert.equal(found.alerts[0].about[0].reason, reason);
  const job = await call("get_job", { id });
  assert.deepEqual(
    [job.reason, job.runs[0].numbers, job.runs[0].broke],
    [reason, { rows: 0 }, "rows is 0 and must be > 0"],
  );
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const see = async (path: string) => (await fetch(origin + path, { headers: { cookie } })).text();
  for (const path of ["/", `/jobs/${id}`, "/alerts", `/alerts/${found.alerts[0].id}`])
    assert.ok((await see(path)).includes(reason.replace(">", "&gt;")), path);
  // Everybody can see this one, so it has no reasons.
  const status = await see("/status");
  assert.match(status, /Imports[^]*Having problems/);
  assert.doesNotMatch(status, /rows/);
});
