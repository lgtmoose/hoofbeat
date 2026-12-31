import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, lines } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import { parseDeploy } from "../src/ingest.ts";
import { DEFAULTS, clock, newJob, onPing, onTick } from "../src/rules.ts";
import { Store } from "../src/store.ts";
import { compareDeploys } from "../src/worse.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function start(t: TestContext, options = {}) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder, options);
  const project = await store.write(() => store.addProject("shop"));
  const key = store.deployKey(store.projects()[0]?.keys[0]?.key ?? "");
  const time = { now: Date.now() };
  const alerts = new Alerts(store, []);
  const url = new URL("https://hoof.example");
  const server = serve(store, alerts, "admin", url, () => time.now).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const send = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${origin}/deploy/${key}${path}`, {
      method: "POST",
      headers,
      ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return [response.status, await response.json()] as [
      number,
      { ignored?: string; warnings?: string[] },
    ];
  };
  const fail = (message: string, release?: string, service: string | null = "web") =>
    store.write(() =>
      store.addEvents(project, [
        {
          time: time.now,
          kind: "error",
          env: "production",
          message,
          release,
          service: service ?? undefined,
        },
      ]),
    );
  const see = async (path: string) => {
    const login = await fetch(`${origin}/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ name: "Sam", token: "admin" }),
    });
    const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
    return (await fetch(origin + path, { headers: { cookie } })).text();
  };
  /** What each deploy brought, the newest deploy first. */
  const brought = () =>
    store.deploys(10).map(({ id }) =>
      store
        .brought(id)
        .map(({ title }) => title)
        .toSorted(),
    );
  return { store, time, send, fail, see, origin, project, brought, alerts };
}

const commit = (id: string, message = `Change ${id}`) => ({ id, author: "Kim", message });

test("a deploy lists the commits since the one before in the same place", async (t) => {
  const { store, send, time } = await start(t);
  const parents = (id: string, ...all: string[]) => ({ ...commit(id), parents: all });
  assert.deepEqual(await send("/1.0", { commits: [commit("a")] }), [202, {}]);
  // The same one again, from another machine.
  await send("/1.0", { commits: [commit("a")] });
  await send("/1.0?env=staging&service=api");
  const password = `${"x".repeat(60)} https://deploy:hunter2secret@code.example.com/shop`;
  const person = "Block 203.0.113.77";
  await send("/1.1", { commits: [commit("c"), commit("b", password), commit("a")] });
  // An older one is deployed again, so what it changes isn't among its commits.
  await send("/1.0", { commits: [commit("a")] });
  await send("/again", { commits: [commit("a")] });
  const found = store.deploys(10).toReversed();
  assert.deepEqual(
    found.map(({ release, env, service, base, commits }) => [
      release,
      env,
      service,
      base,
      commits?.map(({ id }) => id),
    ]),
    [
      ["1.0", "production", "", null, undefined],
      ["1.0", "staging", "api", null, undefined],
      ["1.1", "production", "", "a", ["c", "b"]],
      ["1.0", "production", "", "c", undefined],
      ["again", "production", "", "a", []],
    ],
  );
  assert.ok(!JSON.stringify(found).includes("hunter2secret"));
  await send("/ip?service=ip", { commits: [commit("a")] });
  await send("/ip2?service=ip", { commits: [commit("b", person), commit("a")] });
  assert.equal(store.deploys(1)[0]?.commits?.[0]?.message, "Block 203.0.113.0");
  // Nor does one without all of the branch that was merged.
  await send("/1?service=old", { commits: [parents("a")] });
  const cut = [parents("m", "a", "side"), parents("a", "root")];
  assert.ok((await send("/2?service=old", { commits: cut }))[1].warnings);
  assert.equal(store.deploys(1)[0]?.commits, null);
  // A list of only the new ones doesn't say where it begins.
  await send("/1?service=short", { commits: [commit("a")] });
  const [, short] = await send("/2?service=short", { commits: [commit("c"), commit("b")] });
  assert.match(String(short.warnings), /all go back to the last deploy \(a\)/);
  // The code can change while the name stays. All services had the first commit before.
  await send("/same?service=y", { commits: [commit("a")] });
  await send("/same?service=y", { commits: [commit("b"), commit("a")] });
  await send("/same?service=y");
  const same = store.deploys(10).filter(({ service }) => service === "y");
  assert.deepEqual(
    same.map(({ commits }) => commits?.length),
    [1, 0],
  );
  // One machine knows only the name, and another one the commits.
  await send("/next?service=y");
  await send("/next?service=y&by=kim", { commits: [commit("c"), commit("b"), commit("a")] });
  const [filled, older] = store.deploys(10).filter(({ service }) => service === "y");
  assert.deepEqual([filled?.commits?.length, filled?.by, older?.release], [1, "kim", "same"]);
  // Also when the name is the commit, but not when that was long ago.
  await send("/d?service=y");
  await send("/d?service=y", { commits: [commit("d"), commit("c")] });
  assert.equal(store.deploys(1)[0]?.commits?.length, 1);
  // Also when the one before is gone already.
  await send("/1?service=quiet", { commits: [commit("a")] });
  time.now += 100 * DAY;
  await send("/2?service=quiet");
  await store.prune(90, time.now);
  await send("/2?service=quiet", { commits: [commit("b"), commit("a")] });
  const quiet = store.deploys(9).filter(({ service }) => service === "quiet");
  assert.deepEqual(
    quiet.map(({ commits, base }) => [commits?.length, base]),
    [[1, "a"]],
  );
  await send("/main?service=y");
  time.now += 2 * HOUR;
  await send("/main?service=y", { commits: [commit("e"), commit("d")] });
  const again = store.deploys(10).filter(({ release }) => release === "main");
  assert.equal(again.length, 2);
  // Of a branch that was merged, all commits are new, however old they are.
  const branch = [parents("old", "a"), parents("a")];
  await send("/1?env=tree", { commits: [parents("a")] });
  await send("/merged?env=tree", {
    commits: [parents("m", "a", "new"), parents("new", "old"), ...branch],
  });
  await send("/2?service=x", { commits: [parents("a")] });
  const main = [parents("side", "a"), parents("a"), parents("older", "root")];
  await send("/3?service=x", { commits: [parents("m", "a", "older"), ...main, parents("root")] });
  assert.deepEqual(
    [0, 2].map((index) => store.deploys(3)[index]?.commits?.map(({ id }) => id)),
    [
      ["m", "side", "older", "root"],
      ["m", "new", "old"],
    ],
  );
  assert.equal(store.deploys(10, { env: "staging" }).length, 1);
});

test("what isn't a deploy is refused or left out", async (t) => {
  const { store, send, origin, see } = await start(t);
  assert.equal((await send(""))[0], 400);
  assert.equal((await send("/%E0%A4%A"))[0], 400);
  assert.equal((await send("/1", "{"))[0], 400);
  // Their own key is a secret, also in what a job prints.
  const secret = store.deployKey(store.projects()[0]?.keys[0]?.key ?? "");
  assert.ok(!store.redact(`+ curl ${origin}/deploy/${secret}/1`).includes(secret));
  // The key that browsers show isn't enough.
  const shown = store.projects()[0]?.keys[0]?.key;
  const other = await fetch(`${origin}/deploy/${shown}/1`, { method: "POST" });
  assert.equal(other.status, 401);
  assert.equal(store.deploys(10).length, 0);
  // Names and addresses are cleaned like all that is stored, and a release is kept as it is.
  const author = "kim@example.com";
  await send("/1.4.2.7?env=x&by=kim@example.com&url=https://10.1.2.3/a?token=abcd1234efgh5678");
  await send("/2?env=x", { commits: [{ id: "a", author }, { id: "1.4.2.7" }] });
  const cleaned = store.deploys(2);
  assert.ok(!/kim@|abcd1234/.test(JSON.stringify(cleaned)), JSON.stringify(cleaned));
  assert.match(cleaned[1]?.url ?? "", /^https:\/\/10\.1\.2\.3\/a/);
  await store.flush();
  const [event] = await store.query("SELECT type, message FROM events ORDER BY seq LIMIT 1");
  assert.equal(event?.["type"], "1.4.2.7");
  // An emoji that is cut in half would break a link.
  await send("/1?env=cut&repo=https://a.example", { commits: [{ id: "a" }] });
  await send("/2?env=cut&repo=https://a.example", {
    commits: [{ id: `${"x".repeat(199)}😀` }, { id: "a" }],
  });
  assert.match(await see("/releases?env=cut"), /1 commit</);
  // Only links that a page can safely show are kept.
  await send("/1?url=javascript:alert(1)&repo=data:text/html,x", { commits: [3, {}, { id: 4 }] });
  const [found] = store.deploys(1);
  assert.deepEqual([found?.url, found?.repo, found?.head], [null, null, "4"]);
});

test("a field that must not be kept isn't, and the deploy still counts", async (t) => {
  const { store, send, time } = await start(t, { remove: ["commits", "url"] });
  await send("/1", { commits: [commit("a")] });
  // The clock was ahead, and is right again.
  await store.write(() => store.tick(time.now));
  time.now -= HOUR;
  await store.write(() => store.tick(time.now));
  await send("/2?url=https://ci.example", { commits: [commit("b"), commit("a")] });
  const [last] = store.deploys(10);
  assert.deepEqual([last?.release, last?.commits, last?.url], ["2", null, null]);
  assert.equal(last?.time, time.now);
  time.now += 2 * MINUTE;
  // GitHub says when it was over, which is a little earlier.
  const status = { state: "success", created_at: new Date(time.now - MINUTE).toISOString() };
  const body = { deployment_status: status, deployment: { sha: "3", environment: "production" } };
  assert.deepEqual((await send("", body, { "x-github-event": "deployment_status" }))[1], {});
  assert.equal(store.deploys(1)[0]?.release, "3");
});

test("GitHub reports its deployments by itself", async (t) => {
  const { store, send, project, time } = await start(t);
  const body = (state: string) => ({
    deployment_status: { state, log_url: "", target_url: "https://ci.example/7" },
    deployment: { sha: "abc", environment: "Staging", creator: { login: "kim" } },
    repository: { html_url: "https://github.com/a/shop/" },
  });
  const event = { "x-github-event": "deployment_status", "content-type": "application/json" };
  assert.ok((await send("", { zen: "x" }, { "x-github-event": "ping" }))[1].ignored);
  assert.ok((await send("", body("pending"), event))[1].ignored);
  assert.equal(store.deploys(10).length, 0);
  await send("?service=web", body("success"), event);
  const [found] = store.deploys(10);
  const { release, env, service, by, url, repo, commits } = found ?? {};
  assert.deepEqual(
    [release, env, service, by, url, repo, commits],
    ["abc", "staging", "web", "kim", "https://ci.example/7", "https://github.com/a/shop", null],
  );
  // Unless JSON is chosen there, it sends a form.
  const form = new URLSearchParams({ payload: JSON.stringify(body("success")) }).toString();
  const type = "application/x-www-form-urlencoded";
  await send("?env=live", form, { ...event, "content-type": type });
  assert.equal(store.deploys(1)[0]?.env, "live");
  // Its environments can have capital letters, and so can those of errors.
  await store.write(() => {
    const early = { time: time.now, kind: "error" as const, env: "QA", release: "abc" };
    store.addEvents(project, [{ ...early, message: "early" }]);
    const deployment = { ...body("success").deployment, environment: "QA" };
    const parsed = parseDeploy({ ...body("success"), deployment }, {}, "deployment_status");
    assert.ok(parsed);
    store.deploy(project, parsed, time.now);
    store.addEvents(project, [{ ...early, message: "late" }]);
  });
  const [qa] = store.deploys(1, { env: "QA" });
  assert.equal(store.brought(qa?.id ?? 0).length, 2);
  await store.flush();
  const events = await store.search({ env: "QA", from: 0, to: time.now + HOUR }, 9);
  assert.deepEqual(events.map(({ kind }) => kind).sort(), ["deploy", "error", "error"]);
  // One that is sent again when a newer one is there changes nothing.
  const at = (created_at: string) => ({
    ...body("success"),
    deployment_status: { state: "success", created_at },
  });
  await send("/newer?env=live");
  const again = await send("?env=live", at("2020-01-01T00:00:00Z"), event);
  assert.match(String(again[1].warnings), /isn't newer/);
  assert.equal(store.deploys(1)[0]?.release, "newer");
  // One of everything counts, although a single service was a little faster, but only once.
  await send("/web?env=both&service=web");
  await send("?env=both", at("2020-01-01T00:00:00Z"), event);
  await send("/web2?env=both&service=web");
  await send("?env=both", at("2020-01-01T00:00:00Z"), event);
  assert.deepEqual(
    store.deploys(9, { env: "both" }).map(({ release }) => release),
    ["web2", "web", "abc"],
  );
  // What was said late doesn't run now, where something else came after it.
  await store.write(() =>
    store.addEvents(project, [
      { time: time.now + 1000, kind: "error", env: "both", service: "web", message: "mine" },
    ]),
  );
  assert.equal(store.brought(store.deploys(1, { env: "both" })[0]?.id ?? 0).length, 1);
  await send("?env=other", at("2020-01-01T00:00:00Z"), event);
  assert.equal(store.deploys(1, { env: "other" })[0]?.time, Date.parse("2020-01-01T00:00:00Z"));
  // Any other form has the fields themselves.
  await send("/2", "env=staging&service=web", { "content-type": type });
  const [last] = store.deploys(1);
  assert.deepEqual([last?.env, last?.service], ["staging", "web"]);
  await send("/3", ` {"env": "json"}`, { "content-type": type });
  assert.equal(store.deploys(1)[0]?.env, "json");
  assert.equal((await send("/4", "a&".repeat(200), { "content-type": type }))[0], 413);
  assert.equal((await send("/4", "x", { "content-type": "multipart/form-data" }))[0], 415);
});

test("a deploy shows the errors that it brought", async (t) => {
  const { store, send, fail, time, see, origin, brought } = await start(t);
  await send("/1.0", { commits: [commit("a")] });
  time.now += MINUTE;
  await fail("old", "1.0");
  await fail("back", "1.0");
  await store.write(() => store.resolve(2, "fixed", "Sam", time.now));
  time.now += MINUTE;
  // The new version already runs before its deploy is over.
  await fail("early", "1.1");
  await send("/1.1?repo=https://github.com/a/shop", { commits: [commit("b", "<b>"), commit("a")] });
  time.now += MINUTE;
  await fail("back", "1.1");
  await fail("old", "1.1");
  await fail("no release");
  const first = ["old"];
  assert.deepEqual(brought(), [["back", "early", "no release"], first]);
  time.now += MINUTE;
  await send("/1.2");
  assert.deepEqual(brought(), [[], ["back", "early", "no release"], first]);
  // An error of another service isn't its fault.
  await send("/9?service=api");
  await fail("web again");
  assert.deepEqual(brought()[0], []);
  // Unless it says the release: Sentry's SDKs send the name of the machine as the service.
  await fail("machine", "9", "ip-10-0-3-7");
  assert.deepEqual(brought()[0], ["machine"]);

  const page = await see("/releases");
  assert.match(page, /3 new or returned\s+errors,\s+3\s+still\s+open/);
  assert.match(page, /shop\/compare\/a\.\.\.b"/);
  assert.match(page, /shop\/commit\/b">b<\/a>\s+&lt;b&gt;/);
  await store.write(() => store.addProject("blog"));
  const blog = store.projects()[1];
  const empty = await see(`/releases?project=${blog?.id}`);
  assert.match(empty, /No deploys yet/);
  assert.ok(empty.includes(`/deploy/${store.deployKey(blog?.keys[0]?.key ?? "")}<`));
  await store.flush();
  assert.match(await see("/events?kind=deploy"), /1\.1: Deployed/);

  const response = await fetch(`${origin}/api/v1/deploys?limit=2`, {
    headers: { authorization: "Bearer admin" },
  });
  const { deploys } = (await response.json()) as { deploys: { release: string }[] };
  assert.deepEqual(
    deploys.map(({ release }) => release),
    ["9", "1.2"],
  );
  const answer = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${agentToken("admin", "read")}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "recent_changes", arguments: {} },
    }),
  });
  const said = await answer.text();
  assert.match(said, /1\.1/);
  assert.match(said, /&lt;b>|<b>/);
});

test("an alert names what was deployed in the hour before", async (t) => {
  const { store, send, fail, time, project, alerts } = await start(t);
  const group = () => store.write(() => alerts.group(time.now));
  /** What is said now about a job or an error. */
  const told = (name: string) =>
    alerts
      .open()
      .flatMap(({ jobs }) => jobs)
      .find(({ job }) => job === name)
      ?.deployed?.map(({ text }) => text)
      .join(" ");
  const ping = async (job: string, state: "run" | "fail" | "ok", config = {}) => {
    const sent = { job, state, env: "Österreich", message: "No disk", config };
    await store.write(() => store.ping(project, sent, time.now));
    await group();
  };
  const tick = async (minutes: number) => {
    // Without a longer gap, which would be an outage.
    for (let index = 0; index < minutes * 2; index += 1) {
      time.now += MINUTE / 2;
      await store.write(() => store.tick(time.now));
    }
    await group();
  };
  /** The times are those of the job's time zone. */
  const at = (when: number) => clock(DEFAULTS, when);
  await ping("early", "fail");
  await ping("slow", "run", { limit: 1200 });
  await ping("hourly", "ok", { schedule: "every 10 minutes", grace: 600 });
  await ping("second", "ok", { failures: 2 });
  await ping("long", "run");
  await tick(9);
  const first = `Deployed ${at(time.now)}: api 1.4 by Kim.`;
  await send("/1.4?env=Österreich&service=api&by=Kim");
  await tick(4);
  await ping("backup", "fail");
  await ping("second", "fail");
  await ping("long", "fail");
  assert.equal(told("long"), first);
  assert.equal(told("backup"), first);
  assert.equal(told("early"), undefined);
  await tick(12);
  await send("/1.5?env=Österreich");
  // What counts is the first bad run.
  await ping("second", "fail");
  assert.equal(told("second"), `${first} Deployed ${at(time.now)}: 1.5.`);
  // One was due and the other had started before they were given up.
  assert.equal(told("slow"), first);
  assert.equal(told("hourly"), first);
  // What is deployed after it was noticed may be the fix.
  await ping("mends", "run", { schedule: "every 10 minutes", grace: 0 });
  await ping("mends", "fail");
  const known = told("mends");
  time.now += 1000;
  await send("/fix?env=Österreich");
  await tick(15);
  assert.match(
    alerts
      .open()
      .flatMap(({ jobs }) => jobs)
      .find(({ job }) => job === "mends")?.reason ?? "",
    /^Expected/,
  );
  assert.equal(told("mends"), known);
  // Of many, the closest are named.
  for (const release of ["a", "b", "c"])
    await send(`/${release}?env=Österreich&service=${release}`);
  time.now += 1000;
  await ping("many", "fail");
  assert.match(told("many") ?? "", /: c c\. Deployed at .*: b b\. Deployed at .*: a a\.$/);
  // What works again has no cause.
  await ping("backup", "ok");
  assert.doesNotMatch(JSON.stringify(alerts.list(9)), /Recovered after[^}]*"deployed"/);
  // Long after the deploy, it is hardly the cause.
  time.now += 2 * HOUR;
  await ping("last", "fail");
  assert.equal(told("last"), undefined);

  await send("/1?service=api");
  const d2 = `Deployed ${at(time.now)}: 2.`;
  await send("/2?service=web");
  // The clock of a device can be wrong.
  time.now -= 10 * MINUTE;
  await fail("First", "2");
  time.now += 20 * MINUTE;
  await group();
  assert.equal(told("First"), d2);
  // Its own deploy is reported only later.
  await fail("New", "3");
  time.now += 6 * MINUTE;
  await group();
  assert.equal(told("New"), undefined);
  const d3 = `Deployed ${at(time.now)}: 3.`;
  await send("/3?service=web");
  assert.equal(told("New"), d3);
  // Another service has a release with the same name.
  await fail("Same name", "3", "api");
  // Sentry's SDKs send the name of the machine.
  await fail("Machine", "3", "ip-10-0-3-7");
  // Without a release, it belongs to the deploy before it. Only a recent one can be the cause.
  await fail("Soon");
  time.now += 2 * HOUR;
  await fail("Much later");
  await group();
  assert.equal(told("Same name"), undefined);
  assert.equal(told("Machine"), d3);
  assert.equal(told("Soon"), d3);
  assert.equal(told("Much later"), undefined);
  // Later errors that say the release don't change that.
  await fail("Much later", "3");
  assert.equal(told("Much later"), undefined);
  // What counts is when it came back, not when it was first seen.
  const fix = (title: string) => {
    const { id = 0 } = store.issues("open").find((issue) => issue.title === title) ?? {};
    return store.write(() => store.resolve(id, "fixed", "Sam", time.now));
  };
  await fix("Soon");
  await fix("Much later");
  time.now += DAY;
  await fail("Soon");
  const d4 = `Deployed ${at(time.now)}: 4.`;
  await send("/4?service=web");
  time.now += MINUTE;
  await fail("Much later");
  await group();
  assert.equal(told("Soon"), undefined);
  assert.equal(told("Much later"), d4);
});

test("a run that hangs broke its job when it started, though a later one was missed first", () => {
  const config = { ...DEFAULTS, schedule: "every 1 hour", limit: 7200 };
  let state = onPing(config, newJob(config, 0), { state: "run", run: "a" }, HOUR);
  for (let now = HOUR; now <= 3 * HOUR + MINUTE; now += MINUTE / 2) {
    state = onTick(config, state, now);
    if (now === 2 * HOUR + 10 * MINUTE) assert.equal(state.broke, 2 * HOUR);
  }
  assert.equal(state.broke, HOUR);
});

test("a job that was broken before an upgrade isn't blamed on a deploy of today", () => {
  const old = { ...newJob(DEFAULTS, 0), status: "failing" as const, since: HOUR, bad: 3 };
  const state = onPing(DEFAULTS, old, { state: "fail" }, DAY);
  assert.equal(state.broke, HOUR);
  // One that still worked breaks only now.
  const well = { ...old, status: "ok" as const, bad: 1 };
  assert.equal(onPing({ ...DEFAULTS, failures: 2 }, well, { state: "fail" }, DAY).broke, DAY);
});

test("a message says once what was deployed, and every job's reason fits", () => {
  const deployed = [{ id: 1, text: "Deployed at 25 Dec, 10:00 UTC: api 1.4 by Kim." }];
  const change = { env: "production", status: "failing" as const, time: 0, deployed };
  const jobs = Array.from({ length: 12 }, (_, index) => ({
    ...change,
    job: `nightly-database-backup-${index}`,
    reason: `No disk. ${"x".repeat(500)}`,
  }));
  const text = lines(jobs, 1000);
  assert.equal(text.length <= 1000, true);
  assert.equal(text.match(/: No disk\. x+…/g)?.length, 10);
  assert.match(text, /\nAnd 2 more\.\nDeployed at 25 Dec, 10:00 UTC: api 1\.4 by Kim\.$/);
  // An error names the same deploy in other words, and what fits isn't cut.
  const long = { id: 2, text: `Deployed at 25 Dec, 10:05 UTC: ${"a".repeat(300)}.` };
  const [job] = jobs;
  assert.ok(job);
  const error = {
    ...job,
    deployed: [{ id: 1, text: "Deployed at 25 Dec, 10:00 UTC: 1.4." }, long],
  };
  assert.equal(
    lines(
      [
        { ...job, reason: "Full." },
        { ...error, reason: "Bad" },
      ],
      1000,
    ),
    `${job.job}: Full.\n${job.job}: Bad\n${deployed[0]?.text} ${long.text}`,
  );
});

test("a rollback that fails before it is reported still gets its errors", async (t) => {
  const { send, fail, time, brought, store, project } = await start(t);
  await send("/1");
  time.now += DAY;
  await send("/2");
  time.now += DAY;
  await fail("schema", "1");
  assert.deepEqual(brought(), [[], ["schema"]]);
  time.now += MINUTE;
  await send("/1");
  assert.deepEqual(brought(), [["schema"], [], []]);
  // What the new machines say can come in just after the deploy, with a time before it.
  const batch = { time: time.now - 1000, kind: "error" as const, release: "1" };
  await store.write(() =>
    store.addEvents(project, [{ ...batch, env: "production", message: "batched" }]),
  );
  assert.deepEqual(brought()[0], ["batched", "schema"]);
  // A phone that was offline tells of something that happened before that.
  const late = { time: time.now - 2 * DAY, kind: "error" as const, release: "1" };
  await store.write(() =>
    store.addEvents(project, [{ ...late, env: "production", message: "offline" }]),
  );
  assert.deepEqual(brought(), [["batched", "schema"], [], ["offline"]]);
  // What it can be compared with is known for longer than the one before.
  time.now += 89 * DAY;
  await store.prune(90, time.now);
  assert.deepEqual(
    store.deploys(9).map(({ release, base }) => [release, base]),
    [["1", "2"]],
  );
});

test("the services and environments of a project don't get in each other's way", async (t) => {
  const { send, fail, time, brought, store, project } = await start(t);
  // A program that names no service, in a deploy that does.
  await fail("early", "1", null);
  await send("/1?service=web");
  await send("/2?service=web");
  time.now += DAY;
  // All of it goes back.
  await send("/1");
  await fail("after", "1", "web");
  assert.deepEqual(brought(), [["after"], [], ["early"]]);
  // One that is listed with a deploy already stays there when another service gets the same release.
  await send("/abc?service=api");
  await fail("nameless", "abc", null);
  await send("/abc?service=web");
  assert.deepEqual(brought().slice(0, 2), [[], ["nameless"]]);
  // Also in turns, and each machine can still say the same.
  const before = store.deploys(99).length;
  for (const path of ["/8", "/9?service=web", "/8", "/8", "/9?service=web", "/9?service=web"])
    await send(path);
  assert.equal(store.deploys(99).length, before + 4);
  // Sentry's SDKs say the machine, so nothing else is known of what is listed already.
  await send("/12?service=web");
  await fail("machine", "12", "ip-10-0-3-7");
  await send("/12");
  assert.deepEqual(brought().slice(0, 2), [[], ["machine"]]);
  // After one service alone, nobody knows what the others ran.
  await send("/10", { commits: [{ id: "x" }] });
  await send("/11?service=web", { commits: [{ id: "y" }, { id: "x" }] });
  assert.equal(store.deploys(1)[0]?.commits?.length, 1);
  assert.deepEqual((await send("/10", { commits: [{ id: "x" }] }))[1], {});
  assert.deepEqual([store.deploys(1)[0]?.commits, store.deploys(1)[0]?.release], [null, "10"]);
  // Beyond 50 environments, errors share one, but still say where they came from.
  const event = { time: time.now, kind: "error" as const, message: "x" };
  await store.write(() => {
    for (let n = 0; n < 60; n++) store.addEvents(project, [{ ...event, env: `e${n}` }]);
  });
  const preview = { ...event, env: "preview", release: "3" };
  await store.write(() => store.addEvents(project, [{ ...preview, message: "before" }]));
  await send("/3?env=preview");
  await store.write(() => store.addEvents(project, [{ ...preview, message: "later" }]));
  assert.deepEqual(brought()[0], ["before", "later"]);
});

test("a rollback isn't blamed for what came before it", async (t) => {
  const { store, send, fail, time, brought } = await start(t);
  for (const release of ["1", "2", "1"]) {
    await send(`/${release}`);
    // The first one ran for long.
    time.now += store.deploys(9).length === 1 ? DAY : MINUTE;
    if (release === "1" && store.deploys(9).length === 1) await fail("first", "1");
    await fail("unnamed");
    // Old machines still run for a while.
    if (release === "2") await fail("late", "1");
    time.now += MINUTE;
  }
  assert.deepEqual(brought(), [[], [], ["first", "late", "unnamed"]]);
  // One that comes back belongs to the deploy that brought it back, also without a release.
  await store.write(() => store.resolve(2, "fixed", "Sam", time.now));
  time.now += 2 * HOUR;
  await fail("unnamed");
  await fail("again", "1");
  assert.deepEqual(
    brought(),
    [["again", "unnamed"], [], ["first", "late"]].map((all) => all.toSorted()),
  );
});

test("an error isn't blamed on a deploy that has nothing to do with it", async (t) => {
  const { store, send, fail, time, see, project, brought } = await start(t);
  await send("/1?service=web");
  time.now += MINUTE;
  // The newest one before the error counts, also when it was for all services.
  await send("/2");
  time.now += MINUTE;
  await fail("unnamed");
  assert.deepEqual(brought(), [["unnamed"], []]);
  // What Hoofbeat itself finds, such as a certificate that expires, comes from no deploy.
  const event = { time: time.now, kind: "error" as const, env: "production" };
  await store.write(() =>
    store.addEvents(project, [{ ...event, message: "expires" }], { isOwn: true }),
  );
  assert.deepEqual(brought(), [["unnamed"], []]);
  // Nor from one of a service that it isn't in, also when it was in that before.
  await send("/3?service=api");
  await fail("shared", undefined, "web");
  await store.write(() => store.resolve(3, "fixed", "Sam", time.now));
  time.now += 2 * HOUR;
  await fail("shared", undefined, "api");
  assert.deepEqual(brought(), [["shared"], ["unnamed"], []]);
  // Services that share a release, each of which can fail before its own deploy is reported.
  await send("/abc?service=api");
  await fail("early", "abc", "web");
  assert.deepEqual(brought()[0], ["early"]);
  await send("/abc?service=web");
  assert.deepEqual(brought().slice(0, 2), [["early"], []]);
  // Most programs name no service.
  await fail("plain", "2.0", null);
  await send("/2.0");
  assert.deepEqual(brought()[0], ["plain"]);
  // It has every service already, so nothing changes for one of them.
  await send("/2.0?service=api");
  await fail("covered", "2.0", "web");
  assert.deepEqual(brought().slice(0, 2), [["covered", "plain"], ["early"]]);
  // A release that ran long before anybody said so didn't bring its errors now.
  await fail("ancient", "0.9", "web");
  time.now += 2 * HOUR;
  await send("/0.9?service=web");
  assert.deepEqual(brought()[0], []);
  // With more than the page can count, it says so.
  const letters = (n: number) =>
    String(n).replace(/\d/g, (digit) => "abcdefghij".charAt(Number(digit)));
  const many = Array.from({ length: 150 }, (_, n) => ({
    ...event,
    time: time.now,
    type: `E${letters(n)}`,
  }));
  await send("/5");
  await store.write(() => store.addEvents(project, many));
  assert.match(await see("/releases"), /more than 100 new or returned/);
  // The open ones aren't hidden by others that happened more often.
  const [latest] = store.deploys(1);
  const all = store.rows("SELECT id FROM issues WHERE deploy = ? LIMIT 101", latest?.id ?? 0);
  await store.write(() => {
    for (const { id } of all) store.resolve(Number(id), "fixed", "Sam", time.now);
  });
  assert.match(await see("/releases"), /,\s+49\s+still\s+open/);
});

test("old deploys are deleted apart from the last ones, and the busiest places don't push out the others", async (t) => {
  const { store, send, time, project } = await start(t);
  await send("/1");
  await send("/2");
  await send("/1?env=staging");
  time.now += 100 * DAY;
  await store.prune(90, time.now);
  assert.deepEqual(
    store.deploys(10).map(({ release, env }) => `${env} ${release}`),
    ["staging 1", "production 2"],
  );
  const deploy = (env: string, release: string) =>
    store.deploy(project, { release, env, commits: [] }, time.now);
  await store.write(() => {
    deploy("staging", "1");
    for (let n = 0; n < 400; n++) deploy("production", `r${n}`);
  });
  const count = (env: string) => store.deploys(9999, { env }).length;
  assert.deepEqual([count("production"), count("staging")], [300, 1]);
  await store.write(() => {
    for (let n = 0; n < 1800; n++) {
      deploy(`preview-${n}`, "1");
    }
  });
  // Each keeps its last one, however many others there are.
  assert.deepEqual([count("production"), count("staging")], [199, 1]);
  assert.equal(store.deploys(9999).length, 2000);
  await store.removeProject(project);
  assert.equal(store.deploys(10).length, 0);
});

test("errors that come much more often after a deploy are told once", async (t) => {
  const { store, time, fail, project, brought, alerts } = await start(t);
  const now = time.now;
  const at = async (ago: number, count: number, message: string, release?: string) => {
    time.now = now - ago;
    for (let n = 0; n < count; n++) await fail(message, release);
  };
  const deploy = (release: string, ago: number, service = "") =>
    store.write(() =>
      store.deploy(
        project,
        { release, service, env: "production", commits: [], by: "Kim" },
        now - ago,
      ),
    );
  const compare = async () => {
    await store.flush();
    await compareDeploys(store, now);
    return store.rows("SELECT title FROM issues WHERE title LIKE '% does worse%'").map((row) => row["title"]); // prettier-ignore
  };
  // What is usual: some each hour, and more on this day of the week.
  await at(6.5 * DAY, 40, "Weekly");
  for (let hour = 2; hour < 20; hour++) {
    await at(hour * HOUR, 4, "Refused");
    await at(hour * HOUR, 1, "Weekly");
    await at(hour * HOUR, 1, "Old version");
    await at(hour * HOUR, 1, "Ignored");
  }
  store.run("UPDATE issues SET created = created - ?", 2 * DAY);
  store.run("UPDATE issues SET status = 'ignored' WHERE title = 'Ignored'");
  await deploy("1.0", 5 * HOUR);
  await deploy("1.1", 20 * MINUTE);
  await at(10 * MINUTE, 17, "Refused", "1.1");
  await at(10 * MINUTE, 60, "Weekly", "1.1");
  await at(10 * MINUTE, 60, "Old version", "1.0");
  await at(10 * MINUTE, 60, "Ignored", "1.1");
  await at(10 * MINUTE, 60, "New", "1.1");
  assert.deepEqual(await compare(), []);
  // It ran already before its deploy was over.
  await at(25 * MINUTE, 30, "Refused", "1.1");
  await at(8 * MINUTE, 1, "Refused");
  const said =
    "1.1 does worse: 18 times in 20 minutes, and at most 4 in half an hour before: Refused";
  assert.deepEqual(await compare(), [said]);
  await at(8 * MINUTE, 30, "Refused", "1.1");
  assert.deepEqual(await compare(), [said]);
  assert.deepEqual(brought()[0], [said, "New"]);
  await store.write(() => alerts.group(now + HOUR));
  const [alert] = alerts.open();
  const told = alert?.jobs.find(({ job }) => job === said);
  assert.equal(told?.reason, "New from 1.1");
  assert.match(told?.deployed?.[0]?.text ?? "", /: 1\.1 by Kim\.$/);
  // Another service has errors of its own, and one that was replaced isn't compared.
  await deploy("7", 12 * MINUTE, "api");
  await deploy("1.2", 11 * MINUTE, "web");
  await deploy("1.3", 10 * MINUTE, "web");
  await at(9 * MINUTE, 30, "Weekly", "1.2");
  await at(9 * MINUTE, 100, "Refused", "7");
  assert.deepEqual(await compare(), [said]);
});

test("the name of a release can't add a line to the title that says it does worse", async (t) => {
  const { store, time, fail, project } = await start(t);
  const now = time.now;
  time.now = now - 2 * HOUR;
  await fail("Refused");
  store.run("UPDATE issues SET created = created - ?", 2 * DAY);
  const release = "1\r\n\u202e2";
  await store.write(() =>
    store.deploy(project, { release, env: "production", commits: [] }, now - 20 * MINUTE),
  );
  time.now = now - 10 * MINUTE;
  for (let n = 0; n < 30; n++) await fail("Refused");
  await store.flush();
  await compareDeploys(store, now);
  const titles = store.issues("open").map((issue) => issue.title);
  assert.match(titles.find((title) => title.includes("does worse")) ?? "", /^1 2 does worse: /);
});

test("an ignored error that opens again names no deploy from long ago", async (t) => {
  const { store, time, fail, project, alerts } = await start(t);
  const sent = { release: "1.0", service: "", env: "production", commits: [], by: "Kim" };
  await store.write(() => store.deploy(project, sent, time.now));
  await fail("Refused", "1.0");
  const told = async () => {
    await store.write(() => alerts.group(time.now));
    return alerts.open()[0]?.jobs[0]?.deployed?.length;
  };
  assert.equal(await told(), 1);
  await store.write(() => store.resolve(1, "ignored", "Sam", time.now, { ms: DAY }));
  time.now += 30 * DAY;
  await fail("Refused", "1.0");
  assert.equal(store.issue(1)?.status, "open");
  assert.equal(await told(), undefined);
});

test("a merged error doesn't name the deploy of another alert", async (t) => {
  const { store, time, fail, project, alerts, brought } = await start(t);
  const deploy = (release: string) =>
    store.write(() => {
      const sent = { release, service: "", env: "production", commits: [], by: "Kim" };
      store.deploy(project, sent, time.now);
    });
  const deployed = async () => {
    await store.write(() => alerts.group(time.now));
    return alerts.open().map(({ jobs }) => jobs.map((job) => job.deployed?.length ?? 0));
  };
  await deploy("1.0");
  await fail("Main", "1.0");
  assert.deepEqual(await deployed(), [[1]]);
  await store.write(() => {
    store.resolve(1, "fixed", "Sam", time.now);
    store.resolve(1, "open", "Sam", time.now);
  });
  time.now += 30 * DAY;
  await deploy("2.0");
  await fail("Part", "2.0");
  assert.deepEqual(await deployed(), [[1]]);
  // It goes on in the alert of 2.0, which 1.0 has nothing to do with.
  await store.write(() => store.merge([1, 2], time.now));
  assert.deepEqual(await deployed(), [[0]]);
  // It comes back in 3.0, and then the part is in that alert, which 2.0 has nothing to do with.
  await store.write(() => store.resolve(1, "fixed", "Sam", time.now));
  time.now += DAY;
  await deploy("3.0");
  await fail("Main", "3.0");
  assert.deepEqual(await deployed(), [[1]]);
  await store.write(() => store.takeOut(1, 2));
  assert.deepEqual(await deployed(), [[1, 0]]);
  assert.deepEqual(brought(), [["Main"], ["Part"], []]);
});

test("a merge or a split blames no deploy later either", async (t) => {
  const { store, time, fail, project, alerts, brought } = await start(t);
  const deploy = (release: string) => {
    const sent = { release, service: "", env: "production", commits: [], by: "Kim" };
    return store.write(() => store.deploy(project, sent, time.now));
  };
  const deployed = async () => {
    await store.write(() => alerts.group(time.now));
    return alerts.open().map(({ jobs }) => jobs.map((job) => job.deployed?.length ?? 0));
  };
  // Both wait for the deploys of their releases, and are in alerts of their own.
  await fail("Main", "1.0");
  await deployed();
  time.now += 10 * MINUTE;
  await fail("Part", "1.1");
  await deployed();
  await store.write(() => {
    store.resolve(1, "fixed", "Sam", time.now);
    store.resolve(1, "open", "Sam", time.now);
    store.merge([1, 2], time.now);
  });
  await deploy("1.0");
  assert.deepEqual(await deployed(), [[0]]);
  assert.deepEqual(brought(), [[]]);

  // The other way around: taken out, it is in the alert of the whole.
  time.now += 10 * MINUTE;
  await fail("Third", "1.2");
  await deployed();
  await store.write(() => {
    store.merge([1, 3], time.now);
    store.takeOut(1, 3);
  });
  await deploy("1.2");
  assert.deepEqual(await deployed(), [[0, 0]]);

  // What a split makes isn't new, but it can come back.
  await store.write(() => store.split(1));
  await fail("Main", "1.2");
  assert.deepEqual(brought()[0], []);
  const [last] = store.rows("SELECT max(id) AS id FROM issues");
  const id = Number(last?.["id"]);
  await store.write(() => store.resolve(id, "fixed", "Sam", time.now));
  time.now += 10 * MINUTE;
  await deploy("1.3");
  await fail("Main", "1.3");
  assert.deepEqual(brought()[0], ["Main"]);
});

test("a merged error doesn't name its old deploy when the other one came back", async (t) => {
  const { store, time, fail, project, alerts } = await start(t);
  const deploy = (release: string) => {
    const sent = { release, service: "", env: "production", commits: [], by: "Kim" };
    return store.write(() => store.deploy(project, sent, time.now));
  };
  const group = () => store.write(() => alerts.group(time.now));
  const deployed = () => alerts.open().map(({ jobs }) => jobs.map((job) => job.deployed?.length));
  await deploy("1.0");
  await fail("Main", "1.0");
  await fail("Part", "1.0");
  await group();
  assert.deepEqual(deployed(), [[1, 1]]);
  await store.write(() => {
    for (const id of [1, 2]) store.resolve(id, "fixed", "Sam", time.now);
    store.resolve(1, "open", "Sam", time.now);
  });
  time.now += DAY;
  await deploy("2.0");
  await fail("Part", "2.0");
  // Both still have the alert from before, and nobody was told yet that the second came back.
  await store.write(() => store.merge([1, 2], time.now));
  await group();
  assert.deepEqual(deployed(), [[undefined]]);

  // Two that nobody was told of. What was taken out doesn't wait for its release any more.
  time.now += DAY;
  await fail("Third", "2.0");
  await fail("Fourth", "3.0");
  await store.write(() => {
    store.merge([3, 4], time.now);
    store.takeOut(3, 4);
  });
  await deploy("3.0");
  await group();
  assert.deepEqual(deployed()[0], [1, undefined]);
});

test("a part that comes back with the whole doesn't name its old deploy", async (t) => {
  const { store, time, fail, project, alerts } = await start(t);
  const deploy = (release: string) => {
    const sent = { release, service: "", env: "production", commits: [], by: "Kim" };
    return store.write(() => store.deploy(project, sent, time.now));
  };
  await deploy("1.0");
  await fail("Main", "1.0");
  await fail("Part", "1.0");
  await store.write(() => alerts.group(time.now));
  await store.write(() => {
    store.merge([1, 2], time.now);
    store.resolve(1, "fixed", "Sam", time.now);
  });
  time.now += DAY;
  await deploy("2.0");
  await fail("Main", "2.0");
  // Nobody was told yet.
  await store.write(() => store.takeOut(1, 2));
  await store.write(() => alerts.group(time.now));
  const [alert] = alerts.open();
  assert.deepEqual(alert?.jobs.map((job) => job.deployed?.length ?? 0), [1, 0]); // prettier-ignore
});

test("what was merged into an error counts for it when releases are compared", async (t) => {
  const { store, time, fail, project, brought } = await start(t);
  const now = time.now;
  const at = async (ago: number, count: number, message: string, release: string) => {
    time.now = now - ago;
    for (let n = 0; n < count; n++) await fail(message, release);
  };
  const deploy = (release: string, ago: number) =>
    store.write(() => {
      const sent = { release, service: "", env: "production", commits: [], by: "Kim" };
      store.deploy(project, sent, now - ago);
    });
  await deploy("1.0", 8 * DAY);
  await at(2 * DAY, 1, "Main", "1.0");
  await at(2 * DAY, 1, "Part", "1.0");
  store.run("UPDATE issues SET created = created - ?", 2 * DAY);
  await deploy("1.1", 20 * MINUTE);
  await at(10 * MINUTE, 7, "Main", "1.1");
  await at(10 * MINUTE, 7, "Part", "1.1");
  await at(10 * MINUTE, 50, "New", "1.1");
  // The new one was told of, so it doesn't count.
  await store.write(() => store.merge([1, 2, 3], now));
  assert.deepEqual(brought(), [["Main"], ["Main"]]);
  await store.flush();
  await compareDeploys(store, now);
  const titles = brought()[0]?.filter((title) => title.includes("does worse"));
  assert.deepEqual(titles, [
    "1.1 does worse: 14 times in 20 minutes, and at most 0 in half an hour before: Main",
  ]);
});

test("releases are told apart by their whole names", async (t) => {
  const { store, time, fail, project } = await start(t);
  const now = time.now;
  const send = async (ago: number, count: number, release?: string) => {
    time.now = now - ago;
    for (let n = 0; n < count; n++) await fail("Refused", release);
  };
  const [old, next] = ["1", "2"].map((end) => "a".repeat(100) + end) as [string, string];
  await send(22 * HOUR, 1, old);
  store.run("UPDATE issues SET created = created - ?", 2 * DAY);
  for (const [release, ago] of [
    [old, 5 * HOUR],
    [next, 20 * MINUTE],
  ] as const)
    // prettier-ignore
    await store.write(() =>
      store.deploy(project, { release, env: "production", commits: [] }, now - ago),
    );
  // It ran already before its deploy was over.
  await send(25 * MINUTE, 30, next);
  await send(10 * MINUTE, 30, next);
  await store.flush();
  await compareDeploys(store, now);
  assert.equal(store.issues("open", { text: "does worse" }).length, 1);
});

test("a release is only said to do worse when what was usual is known", async (t) => {
  // A setting can remove what the message is found by.
  const { store, time, fail, project } = await start(t, { remove: ["fingerprint"] });
  const now = time.now;
  const send = async (ago: number, count: number, message: string, release?: string) => {
    time.now = now - ago;
    for (let n = 0; n < count; n++) await fail(message, release);
  };
  const deploy = (release: string, ago: number, service = "") =>
    store.write(() => {
      store.run("DELETE FROM deploys WHERE time >= ?", now - 20 * MINUTE);
      store.deploy(project, { release, service, env: "production", commits: [] }, now - ago);
    });
  const compare = async () => {
    await store.flush();
    await compareDeploys(store, now);
    const sql = "SELECT title, count FROM issues WHERE title LIKE '% does worse%' ORDER BY id";
    return store.rows(sql).map(({ title, count }) => `${String(title)} ${Number(count)}`);
  };
  await send(22 * HOUR, 1, "Refused");
  store.run("UPDATE issues SET created = created - ?", 2 * DAY);
  await send(40 * MINUTE, 30, "Refused", "latest");
  await send(10 * MINUTE, 30, "Refused", "latest");
  await send(10 * MINUTE, 30, "Refused", "10.0.3.17");
  await send(10 * MINUTE, 30, "Refused", "10.0.3.18");
  // The version before had the same name.
  await store.write(() =>
    store.deploy(project, { release: "latest", env: "production", commits: [] }, now - DAY),
  );
  await store.write(() =>
    store.deploy(
      project,
      { release: "latest", env: "production", commits: [commit("b")] },
      now - 15 * MINUTE,
    ),
  );
  assert.deepEqual(await compare(), []);
  store.run("UPDATE issues SET back = ?", now - HOUR);
  await deploy("10.0.3.17", 12 * MINUTE);
  assert.deepEqual(await compare(), []); // It came back an hour ago.
  store.run("UPDATE issues SET back = NULL");
  await store.write(() => store.meta(`cut ${project}`, String(now - 6 * DAY)));
  assert.deepEqual(await compare(), []); // What was a week ago is deleted.
  await store.write(() => store.meta(`cut ${project}`, "0"));
  await deploy("10.0.3.17", 12 * MINUTE);
  await store.write(() =>
    store.deploy(
      project,
      { release: "2", service: "api", env: "production", commits: [] },
      now - 11 * MINUTE,
    ),
  );
  assert.deepEqual(await compare(), []); // It can also be the other service.
  await store.query("DELETE FROM events WHERE release = 'latest'");
  await deploy("10.0.3.17", 12 * MINUTE);
  // The service only got another name.
  await store.write(() =>
    store.addEvents(
      project,
      Array.from({ length: 30 }, () => ({
        time: now - 5 * HOUR,
        kind: "error" as const,
        env: "production",
        service: "shop",
        message: "Of the service before",
      })),
    ),
  );
  store.run("UPDATE issues SET created = ? WHERE title LIKE 'Of %'", now - 2 * DAY);
  await send(10 * MINUTE, 35, "Of the service before");
  // It began a few minutes before the deploy.
  await send(13 * MINUTE, 8, "Began before");
  store.run("UPDATE issues SET created = ? WHERE title = 'Began before'", now - 2 * DAY);
  await send(10 * MINUTE, 27, "Began before");
  const said = (release: string) =>
    `${release} does worse: 30 times in 12 minutes, and at most 1 in half an hour before: Refused 1`;
  assert.deepEqual(await compare(), [said("10.0.3.17")]);
  assert.deepEqual(await compare(), [said("10.0.3.17")]);
  // It ran before its deploy was over, and other services have the same release.
  await send(20 * MINUTE, 30, "Refused", "10.0.3.18");
  const everywhere = (service: string, ago: number) =>
    store.write(() =>
      store.deploy(
        project,
        { release: "10.0.3.18", service, env: "production", commits: [commit(service)] },
        now - ago,
      ),
    );
  store.run("DELETE FROM deploys");
  await everywhere("api", 3 * HOUR);
  await everywhere("web", 12 * MINUTE);
  assert.deepEqual(await compare(), [said("10.0.3.17"), said("10.0.3.18")]);
  // Sentry's SDKs say the machine as the service. One of another deployed service doesn't count.
  store.run("DELETE FROM deploys");
  await everywhere("web", 3 * HOUR);
  await store.write(() =>
    store.deploy(
      project,
      { release: "9", service: "api", env: "production", commits: [] },
      now - 12 * MINUTE,
    ),
  );
  time.now = now - 10 * MINUTE;
  for (let n = 0; n < 70; n++) await fail("Refused", "9", "web");
  assert.equal((await compare()).length, 2);
  for (let n = 0; n < 40; n++) await fail("Refused", "9", "web-7f9c");
  for (let n = 0; n < 30; n++) await fail("Refused", "9", null);
  // It can also be the other service that has this release.
  store.run("UPDATE deploys SET release = '9'");
  assert.equal((await compare()).length, 2);
  store.run("UPDATE deploys SET release = '8' WHERE service = 'web'");
  // One that can't be compared doesn't stop the others.
  store.run(
    `INSERT INTO deploys (project, env, service, release, time, head)
     VALUES (?, 'production', 'broken', 'broken', ?, 'x')`,
    project,
    now - 14 * MINUTE,
  );
  const real = store.secret;
  const [first] = store.rows("SELECT id FROM deploys WHERE release = 'broken'");
  store.secret = (text) => {
    if (text === `worse ${Number(first?.["id"])}`) throw new Error("This one is broken.");
    return real(text);
  };
  const log = t.mock.method(console, "error", () => undefined);
  assert.match((await compare())[2] ?? "", /^9 does worse: 70 times/);
  assert.equal(log.mock.callCount(), 1);
  log.mock.restore();
  store.secret = real;
  // Its environment is written like that of the app.
  assert.equal(store.rows("SELECT DISTINCT env FROM issues").length, 1);
  store.run("UPDATE issues SET env = 'Production'");
  assert.equal((await compare()).length, 3);
  store.run("DELETE FROM issues WHERE title LIKE '9 does worse%'");
  assert.equal((await compare()).length, 3);
  assert.deepEqual(store.rows("SELECT DISTINCT env FROM issues").map((row) => row["env"]), ["Production"]); // prettier-ignore
  store.run("UPDATE issues SET env = 'production'");
  // Something else broke before the new version ran, which was before its deploy was over.
  store.run("DELETE FROM deploys");
  await send(18 * MINUTE, 30, "Began before", "old");
  await send(16 * MINUTE, 50, "Began before", "newer");
  await send(8 * MINUTE, 80, "Began before", "newer");
  await deploy("newer", 11 * MINUTE);
  assert.equal((await compare()).length, 3);
  // The other service of this release did the same before.
  store.run("DELETE FROM deploys");
  time.now = now - 20 * MINUTE;
  for (let n = 0; n < 60; n++) await fail("Refused", "both", "machine-1");
  time.now = now - 9 * MINUTE;
  for (let n = 0; n < 100; n++) await fail("Refused", "both", "web");
  for (const [service, ago] of [
    ["api", 40],
    ["web", 11],
  ] as const)
    await store.write(() =>
      store.deploy(
        project,
        { release: "both", service, env: "production", commits: [] },
        now - ago * MINUTE,
      ),
    );
  assert.equal((await compare()).length, 3);
  // Three times as often as in the old version is told, also after a slow rollout.
  store.run("DELETE FROM deploys");
  await send(19 * MINUTE, 6, "Slow", "old");
  await send(18 * MINUTE, 1, "Other", "slow");
  await send(13 * MINUTE, 6, "Slow", "old");
  await send(5 * MINUTE, 90, "Slow", "slow");
  store.run("UPDATE issues SET created = ? WHERE title = 'Slow'", now - 2 * DAY);
  await deploy("slow", 12 * MINUTE);
  assert.match((await compare())[3] ?? "", /^slow does worse: 90 times/);
  // What comes each day came a little earlier the day before, or an hour when the clocks change.
  await send(DAY + 80 * MINUTE, 50, "Daily");
  await send(9 * MINUTE, 50, "Daily", "daily");
  store.run("UPDATE issues SET created = ? WHERE title = 'Daily'", now - 2 * DAY);
  await deploy("daily", 10 * MINUTE);
  assert.equal((await compare()).length, 4);
  // Other code with the same name can't be the reason for what came before it.
  store.run("DELETE FROM deploys");
  await send(25 * MINUTE, 30, "Refused", "new");
  await send(10 * MINUTE, 50, "Refused", "new");
  for (const [ago, id] of [
    [50, "c"],
    [12, "d"],
  ] as const)
    await store.write(() =>
      store.deploy(
        project,
        { release: "new", env: "production", commits: [commit(id)] },
        now - ago * MINUTE,
      ),
    );
  assert.equal((await compare()).length, 4);
  // An environment that is being deleted has no events before a deploy, for a while. When that is
  // interrupted, it can stay so.
  await send(5 * MINUTE, 200, "Refused", "new");
  const query = store.query.bind(store);
  store.query = () => Promise.reject(new Error("The disk is broken."));
  await assert.rejects(store.removeEnvironment(project, "production"), /broken/);
  store.query = query;
  assert.equal((await compare()).length, 4);
  store.run("DELETE FROM meta WHERE name LIKE 'cut % production'");
  // Somebody ignores the error while it is counted.
  const count = store.count.bind(store);
  store.count = async (...given) => {
    const rows = await count(...given);
    store.run("UPDATE issues SET status = 'ignored' WHERE title = 'Refused'");
    return rows;
  };
  assert.equal((await compare()).length, 4);
  store.count = count;
  store.run("UPDATE issues SET status = 'open' WHERE title = 'Refused'");
  // It was replaced, by a script that writes the environment in another way.
  store.run("INSERT INTO deploys (project, env, service, release, time, head) VALUES (?, 'production\n', '', 'x', ?, '')", project, now - MINUTE); // prettier-ignore
  assert.equal((await compare()).length, 4);
  store.run("DELETE FROM deploys WHERE release = 'x'");
  assert.equal((await compare()).length, 5);
  await store.removeEnvironment(project, "production");
  assert.equal(store.cutUntil(project, "production"), 0);
});

test("a release shows its share of sessions without a crash, next to the one before", async (t) => {
  const { store, send, see, origin, project, time } = await start(t);
  const { key } = store.projects()[0]?.keys[0] ?? {};
  const post = async (path: string, body: string) => {
    const headers = { authorization: `Bearer ${key}` };
    const response = await fetch(origin + path, { method: "POST", headers, body });
    return [response.status, await response.json()];
  };
  const own = (body: object) => post("/v1/sessions", JSON.stringify(body));
  const sentry = (type: string, ...bodies: object[]) =>
    post(
      `/api/1/envelope/?sentry_key=${key}`,
      ["{}", ...bodies.flatMap((body) => [JSON.stringify({ type }), JSON.stringify(body)])].join(
        "\n",
      ),
    );
  await send("/1.0");
  time.now += HOUR;
  await send("/1.1");
  await send("/1.1?env=staging");
  assert.doesNotMatch(await see("/releases"), /without a crash/);

  for (let index = 0; index < 3; index++)
    assert.deepEqual(await own({ release: "1.1" }), [200, {}]);
  await own({ release: "1.1", env: " Production\n", crashed: true });
  assert.equal((await own({ env: "production" }))[0], 400);
  const attrs = { release: "1.0", environment: "production" };
  // Only the first report of a session counts it, and one without a release says nothing.
  const updates = [
    { init: true, status: "ok", attrs },
    { status: "ok", errors: 1, attrs },
    // Sentry's browser SDK says it again when the visitor goes to the next page.
    { sid: "a", status: "crashed", attrs },
    { sid: "a", status: "crashed", attrs },
    { init: true, status: "unhandled", attrs },
    { init: true, status: "exited", attrs: {} },
  ];
  assert.deepEqual(await sentry("session", ...updates), [200, {}]);
  const counts = [
    { exited: 990, errored: 5, crashed: 1 },
    { abnormal: 1, unhandled: 1, exited: -5 },
  ];
  assert.deepEqual(await sentry("sessions", { aggregates: counts, attrs }), [200, {}]);

  const shares = () =>
    store
      .deploys(3)
      .map(({ release, env, sessions, crashed }) => [release, env, sessions, crashed]);
  assert.deepEqual(shares(), [
    ["1.1", "staging", 0, 0],
    ["1.1", "production", 3, 1],
    ["1.0", "production", 1000, 4],
  ]);
  const page = (await see("/releases")).replace(/\s+/g, " ");
  assert.match(page, /66\.66% of 3 sessions without a crash, and 99\.6% with 1\.0/);
  assert.match(page, /99\.6% of 1,000 sessions without a crash </);

  // 1 - 31 / 100 is a little less than 0.69 to a computer.
  const visits = { release: "1.1", env: "staging", count: 100, crashed: 31 };
  await store.write(() => store.visit(project, [visits], time.now));
  assert.match(await see("/releases"), /\b69% of 100/);
  const many = { ...visits, count: 1e15, crashed: 1e15 };
  await store.write(() => store.visit(project, Array(20).fill(many), time.now));
  assert.equal(shares()[0]?.[2], 1e15);

  // Nor does another project push out which sessions crashed.
  await store.write(() => {
    const other = store.addProject("other");
    const one = { release: "1", env: "production", count: 0, crashed: 1 };
    const ids = Array.from({ length: 10_010 }, (_, index) => ({ ...one, id: `made-up-${index}` }));
    store.visit(other, ids, time.now);
  });
  // One that can't be read doesn't take the error next to it along.
  const mixed = [{ type: "event" }, { message: "still told", level: "error" }, { type: "session" }];
  const envelope = `${["{}", ...mixed.map((one) => JSON.stringify(one))].join("\n")}\nnonsense`;
  const answer = await post(`/api/1/envelope/?sentry_key=${key}`, envelope);
  const warnings = ["The body is not valid JSON."];
  assert.deepEqual(answer, [200, { warnings, ignored: ["session"] }]);
  assert.equal(store.issues("open").length, 1);
  const known = "SELECT count(*) AS n FROM crashes GROUP BY project ORDER BY project";
  assert.deepEqual(
    store.rows(known).map(({ n }) => n),
    [1, 10_000],
  );

  // Releases that somebody makes up don't push out those that were deployed.
  await store.write(() => {
    const made = Array.from({ length: 2100 }, (_, index) => ({ release: `made-up-${index}` }));
    const all = made.map((one) => ({ ...one, env: "production", count: 1, crashed: 0 }));
    store.visit(project, all, time.now + 1);
  });
  assert.equal(shares()[2]?.[2], 1000);
  const ofIt = `WHERE project = ${project}`;
  assert.equal(store.rows(`SELECT count(*) AS n FROM visits ${ofIt}`)[0]?.["n"], 1800);
  // Also when the one before is on an older page.
  for (let index = 0; index < 60; index++) await send(`/${index}?service=busy`);
  await send("/1.1");
  assert.match(await see("/releases"), /and\s+99\.6% with/);
  await store.removeEnvironment(project, "production");
  await own({ release: "1", env: "only-sessions" });
  assert.deepEqual(store.environments(project), ["only-sessions", "staging"]);
  await store.write(() => {
    const envs = Array.from({ length: 60 }, (_, index) => `made-up-${index}`);
    const all = envs.map((env) => ({ release: "1", env, count: 1, crashed: 0 }));
    store.visit(project, all, time.now + 1);
  });
  assert.equal(store.environments(project).length, 51);
  // The second report of a crash can come first, and both can come again.
  await send("/2?env=late%0A");
  const late = { release: "2", environment: "late" };
  for (const init of [false, true, true])
    await sentry("session", { sid: "b", init, status: "crashed", attrs: late });
  assert.deepEqual(shares()[0], ["2", "late\n", 1, 1]);
  // Those that are deleted make room in the list for the others.
  const made = () => store.environments(project).filter((env) => env !== "staging");
  for (let [env] = made(); env; [env] = made()) await store.removeEnvironment(project, env);
  const left = store.rows(
    `SELECT env FROM visits ${ofIt} UNION ALL SELECT env FROM crashes ${ofIt}`,
  );
  assert.deepEqual(
    left.map(({ env }) => env),
    ["staging"],
  );
});
