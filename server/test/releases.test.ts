import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import { Store } from "../src/store.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  const project = await store.write(() => store.addProject("shop"));
  const key = store.projects()[0]?.keys[0]?.key;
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
    return [response.status, await response.json()] as [number, { ignored?: string }];
  };
  const fail = (message: string, release?: string, service = "web") =>
    store.write(() =>
      store.addEvents(project, [
        { time: time.now, kind: "error", env: "production", message, release, service },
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
  return { store, time, send, fail, see, origin, project };
}

const commit = (id: string, message = `Change ${id}`) => ({ id, author: "Kim", message });

test("a deploy lists the commits since the one before in the same place", async (t) => {
  const { store, send } = await start(t);
  assert.deepEqual(await send("/1.0", { commits: [commit("a")] }), [202, {}]);
  // The same one again, from another machine.
  await send("/1.0", { commits: [commit("a")] });
  await send("/1.0?env=staging&service=api");
  const password = "Set password=hunter2secret";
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
  // Of a branch that was merged, all commits are new, however old they are.
  const parents = (id: string, ...all: string[]) => ({ ...commit(id), parents: all });
  const branch = [parents("old", "a"), parents("a")];
  await send("/merged", { commits: [parents("m", "a", "new"), parents("new", "old"), ...branch] });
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
  const { store, send, origin } = await start(t);
  assert.equal((await send(""))[0], 400);
  assert.equal((await send("/%E0%A4%A"))[0], 400);
  assert.equal((await send("/1", "{"))[0], 400);
  const other = await fetch(`${origin}/deploy/nokey/1`, { method: "POST" });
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
  // Only links that a page can safely show are kept.
  await send("/1?url=javascript:alert(1)&repo=data:text/html,x", { commits: [3, {}, { id: 4 }] });
  const [found] = store.deploys(1);
  assert.deepEqual([found?.url, found?.repo, found?.head], [null, null, "4"]);
});

test("GitHub reports its deployments by itself", async (t) => {
  const { store, send } = await start(t);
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
});

test("a deploy shows the errors that it brought", async (t) => {
  const { store, send, fail, time, see, origin } = await start(t);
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
  const brought = () => {
    const deploys = store.deploys(10);
    const all = store.brought(deploys);
    return deploys.map(({ id: deploy }) =>
      (all.get(deploy) ?? [])
        .map(({ id }) => store.issue(id)?.title)
        .toSorted((a = "", b = "") => a.localeCompare(b)),
    );
  };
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
  assert.match(page, /3 new or returned errors,\s+3\s+still\s+open/);
  assert.match(page, /shop\/compare\/a\.\.\.b"/);
  assert.match(page, /shop\/commit\/b">b<\/a>\s+&lt;b&gt;/);
  assert.match(await see("/releases?env=none"), /No deploys yet/);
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

test("a rollback isn't blamed for what came before it", async (t) => {
  const { store, send, fail, time } = await start(t);
  const titles = () => {
    const deploys = store.deploys(10);
    const all = store.brought(deploys);
    return deploys.map(({ id }) =>
      all
        .get(id)
        ?.map(({ title }) => title)
        .toSorted(),
    );
  };
  for (const release of ["1", "2", "1"]) {
    await send(`/${release}`);
    time.now += MINUTE;
    if (release === "1" && store.deploys(9).length === 1) await fail("first", "1");
    await fail("unnamed");
    time.now += MINUTE;
  }
  assert.deepEqual(titles(), [[], [], ["first", "unnamed"]]);
  // One that comes back belongs to the deploy that brought it back, also without a release.
  await store.write(() => store.resolve(2, "fixed", "Sam", time.now));
  time.now += 2 * HOUR;
  await fail("unnamed");
  await fail("again", "1");
  assert.deepEqual(
    titles(),
    [["again", "unnamed"], [], ["first"]].map((all) => all.toSorted()),
  );
});

test("an error isn't blamed on a deploy that has nothing to do with it", async (t) => {
  const { store, send, fail, time, see, project } = await start(t);
  const counts = () => {
    const deploys = store.deploys(10);
    const all = store.brought(deploys);
    return deploys.map(({ id }) => all.get(id)?.length);
  };
  await send("/1?service=web");
  time.now += MINUTE;
  // The newest one before the error counts, also when it was for all services.
  await send("/2");
  time.now += MINUTE;
  await fail("unnamed");
  assert.deepEqual(counts(), [1, 0]);
  // What Hoofbeat itself finds, such as a certificate that expires, comes from no deploy.
  const event = { time: time.now, kind: "error" as const, env: "production" };
  await store.write(() =>
    store.addEvents(project, [{ ...event, message: "expires" }], { isOwn: true }),
  );
  assert.deepEqual(counts(), [1, 0]);
  // However many there are elsewhere. With too many here, only what is known is said.
  const flood = (env: string) =>
    store.write(() =>
      store.addEvents(
        project,
        Array.from({ length: 1000 }, (_, n) => ({
          ...event,
          env,
          time: time.now,
          type: `Flood${String(n).replace(/\d/g, (digit) => "abcdefghij".charAt(Number(digit)))}`,
        })),
      ),
    );
  await flood("staging");
  assert.deepEqual(counts(), [1, 0]);
  time.now += MINUTE;
  await flood("production");
  time.now += MINUTE;
  await send("/3");
  await send("/4");
  assert.deepEqual(counts(), [0, undefined, undefined, undefined]);
  assert.match(await see("/releases"), /Too many errors since then/);
});

test("old deploys are deleted, and the busiest places don't push out the others", async (t) => {
  const { store, send, time, project } = await start(t);
  await send("/1");
  await send("/2");
  await send("/1?env=staging");
  time.now += 100 * DAY;
  await store.prune(90, time.now);
  assert.deepEqual(
    store.deploys(10).map(({ release, env }) => `${env} ${release}`),
    [],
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
      if (n % 600 === 0) deploy("production", `s${n}`);
    }
  });
  assert.deepEqual([count("production"), count("staging")], [300, 0]);
  assert.equal(store.deploys(9999).length, 2000);
  await store.removeProject(project);
  assert.equal(store.deploys(10).length, 0);
});
