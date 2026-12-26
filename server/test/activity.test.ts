import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import { Store } from "../src/store.ts";

const SECRET = "s3cretS3cretS3cret";
const ROOT = "Root, with the admin token";

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("shop"));
  const server = serve(store, new Alerts(store, []), "admin", new URL("https://hoof.example"));
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const ask = (path: string, form?: Record<string, string>, cookie = "") =>
    fetch(origin + path, {
      redirect: "manual",
      headers: { cookie, "user-agent": "Firefox Linux" },
      ...(form && { method: "POST", body: new URLSearchParams(form) }),
    });
  const signIn = async (path: string, form: Record<string, string>) =>
    String((await ask(path, form)).headers.get("set-cookie")).split(";")[0] as string;
  const send = async (path: string, token: string, method: string, body?: object) => {
    const response = await fetch(origin + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    // oxlint-disable-next-line typescript/no-explicit-any
    return (await response.json()) as any;
  };
  const api = (method: string, path: string, body?: object, token = "admin") =>
    send(`/api/v1${path}`, token, method, body);
  const agent = (token: string, name: string, args: object) => {
    const params = { name, arguments: args };
    return send("/mcp", token, "POST", { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  };
  let seen = 0;
  /** What is new in the log, oldest first. */
  const fresh = () => {
    const all = store.activity(1000).filter(({ id }) => id > seen);
    seen = all[0]?.id ?? seen;
    return all.toReversed().map(({ who, what }) => `${who} ${what}`);
  };
  return { folder, store, ask, signIn, api, agent, fresh };
}

test("the log says who signed in, and who changed people and what they have", async (t) => {
  const { store, ask, signIn, api, fresh } = await start(t);
  assert.deepEqual(fresh(), [], "what Hoofbeat does by itself is nobody's");
  const root = await signIn("/login", { name: "Root", token: "admin" });
  assert.deepEqual(fresh(), [`${ROOT} signed in with the admin token in Firefox on Linux`]);

  const KIM = "Kim (kim@example.com)";
  const kim = { action: "add", name: "Kim", email: "kim@example.com", role: "member" };
  const link = /token=([\w-]+)/.exec(await (await ask("/people", kim, root)).text())?.[1] ?? "";
  const cookie = await signIn("/login/link", { token: link });
  assert.deepEqual(fresh(), [
    `${ROOT} added ${KIM} as member`,
    `${ROOT} made a sign-in link for ${KIM}`,
    `${KIM} signed in with a link in Firefox on Linux`,
  ]);

  const made = await ask("/account", { action: "add", name: "Laptop", access: "role" }, cookie);
  const token = /hoof_\w+/.exec(await made.text())?.[0] ?? "";
  await ask("/account", { action: "remove", kind: "tokens", id: "1" }, cookie);
  await ask("/logout", {}, cookie);
  assert.deepEqual(fresh(), [
    `${KIM} added the token Laptop of ${KIM}, with their role`,
    `${KIM} removed the token Laptop of ${KIM}`,
    `${KIM} ended a session of ${KIM}, in Firefox on Linux`,
  ]);
  assert.ok(token && !JSON.stringify(store.activity(100)).includes(token));

  await ask("/people", { action: "role", id: "1", role: "member" }, root);
  await ask("/people", { action: "role", id: "1", role: "admin" }, root);
  await store.write(() =>
    store.run(`INSERT INTO passkeys (credential, person, name, key, count, created)
      VALUES ('c', 1, 'Phone', 'k', 0, 0)`),
  );
  await ask("/people", { action: "end", id: "1" }, root);
  await store.write(() =>
    store.run(`INSERT INTO passkeys (credential, person, name, key, count, created)
      VALUES ('c', 1, 'Phone', 'k', 0, 0)`),
  );
  await ask("/people", { action: "remove", id: "1" }, root);
  assert.deepEqual(fresh(), [
    `${ROOT} changed the role of ${KIM} from member to admin`,
    `${ROOT} removed the passkey Phone of ${KIM}`,
    `${ROOT} removed ${KIM}`,
  ]);
  assert.equal((await api("GET", "/activity?limit=1")).activity[0].what, `removed ${KIM}`);
});

test("the log says who changed projects, channels and jobs, and from where", async (t) => {
  const { store, api, agent, fresh } = await start(t);
  const API = "The admin token, over the API";
  await api("POST", "/projects", { name: "blog" });
  await api("PUT", "/projects/2", { name: "news" });
  await api("PUT", "/projects/2", { name: "news" });
  const key = String(store.projects()[1]?.keys[0]?.key);
  await api("DELETE", "/projects/2");
  const short = `${key.slice(0, 6)}…`;
  assert.deepEqual(fresh(), [
    `${API} added the project blog`,
    `${API} added the key ${short} to the project blog`,
    `${API} renamed the project blog to news`,
    `${API} deleted the key ${short} of the project news`,
    `${API} deleted the project news`,
  ]);

  const settings = { token: SECRET, channel: "#a" };
  await api("PUT", "/channels", { name: "#a", kind: "slack", settings });
  await api("PUT", "/channels", { name: "#a", settings });
  await api("PUT", "/channels", { name: "#a", envs: ["staging"] });
  await api("PUT", "/channels", { name: "#a", settings: { ...settings, channel: "#b" } });
  await api("DELETE", "/channels/1");
  assert.deepEqual(fresh(), [
    `${API} added the channel #a`,
    `${API} changed the channel #a`,
    `${API} changed the channel #a, also its settings`,
    `${API} removed the channel #a`,
  ]);

  await api("PUT", "/jobs", { name: "a", schedule: "every 1 hour", dryRun: true });
  await api("PUT", "/jobs", { name: "a", schedule: "every 1 hour" });
  await api("PUT", "/jobs", { name: "a", schedule: "every 1 hour" });
  await api("PUT", "/jobs", { name: "a", schedule: "every 2 hours", grace: 60 });
  await agent(agentToken("admin", "setup"), "pause_job", { id: 1, by: "Robot" });
  // What a job sends about itself is no change by somebody.
  await store.write(() => store.ping(1, { job: "b", env: "production", state: "ok" }, Date.now()));
  await api("DELETE", "/jobs/1");
  assert.deepEqual(fresh(), [
    `${API} added the job a (production)`,
    `${API} changed the job a (production): grace, schedule`,
    "An agent with a shared token, over MCP paused the job a (production)",
    `${API} deleted the job a (production)`,
  ]);
  await api("POST", "/projects", { name: "blog" });
  fresh();
  await api("DELETE", "/jobs/2");
  assert.deepEqual(fresh(), [`${API} deleted the job b (shop, production)`]);
  assert.ok(!JSON.stringify(store.activity(100)).includes(SECRET));
});

test("requests at the same time are noted under their own names", async (t) => {
  const { signIn, ask, fresh } = await start(t);
  const names = ["Ann", "Bob", "Cy"];
  const cookies = await Promise.all(
    names.map((name) => signIn("/login", { name, token: "admin" })),
  );
  fresh();
  const add = (name: string, index: number) =>
    ask("/projects", { action: "add", name: `of ${name}` }, cookies[index]);
  await Promise.all(names.map(add));
  const added = fresh().filter((line) => line.includes("added the project"));
  assert.deepEqual(
    added.sort(),
    names.map((name) => `${name}, with the admin token added the project of ${name}`),
  );
});

test("whoever is refused is noted, but can't fill the log", async (t) => {
  const { store, ask, api, agent, fresh } = await start(t);
  for (let index = 0; index < 3; index++) {
    await ask("/login", { name: "x", token: "wrong" });
    await api("GET", "/jobs", undefined, "wrong");
    await agent("wrong", "list", {});
  }
  await ask("/login");
  await ask("/login/link", { token: "old" });
  await store.write(() => undefined);
  assert.deepEqual(fresh(), [
    "Somebody was not signed in: That token is not right.",
    "Somebody sent the API a wrong token, or none",
    "Somebody sent /mcp a wrong token, or none",
    "Somebody was not signed in: This link is too old or was used. Ask for a new one.",
  ]);
});

test("only admins see the page, which has all of the log in parts", async (t) => {
  const { folder, store, ask, signIn } = await start(t);
  const root = await signIn("/login", { name: "Root", token: "admin" });
  await store.write(() => {
    for (let index = 0; index < 150; index++) store.note(`did <${index}>`, "Kim");
  });
  const see = async (path: string) => (await ask(path, undefined, root)).text();
  const first = await see("/activity");
  assert.match(first, /<strong>Kim<\/strong> did &lt;149&gt;/);
  const older = /\/activity\?before=\d+/.exec(first)?.[0] ?? "";
  const second = await see(older);
  assert.match(second, /did &lt;0&gt;/);
  assert.match(second, /signed in with the admin token/);
  assert.match(String((await ask("/activity")).headers.get("location")), /^\/login/);

  // Old lines go away, and another program can still open and change the file.
  await store.write(() => store.run("UPDATE activity SET time = 1 WHERE what LIKE 'did%'"));
  await store.prune(90, Date.now());
  assert.equal(store.activity(1000).length, 1);
  const other = new DatabaseSync(join(folder, "state.db"));
  other.exec("INSERT INTO projects (name) VALUES ('other')");
  other.close();
});
