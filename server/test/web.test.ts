import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { Store } from "../src/store.ts";
import { alertKey } from "../src/web.ts";

const HOUR = 3_600_000;

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const alerts = new Alerts(store, []);
  const time = { now: Date.now() };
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
  const ping = async (job: string, state: "ok" | "fail", env = "production", message = "boom") => {
    await store.write(() => store.ping(1, { job, env, state, message }, time.now));
    await store.write(() => alerts.group(time.now));
    await store.flush();
  };
  const ask = (path: string, form?: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      redirect: "manual",
      headers,
      ...(form && { method: "POST", body: new URLSearchParams(form) }),
    });
  const login = await ask("/login", { name: "Sam", token: "admin", next: "/errors" });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const see = async (path: string) => (await ask(path, undefined, { cookie })).text();
  const act = (path: string, form: Record<string, string>) => ask(path, form, { cookie });
  return { store, alerts, time, ping, ask, see, act, login, cookie };
}

test("only a signed-in person sees the pages", async (t) => {
  const { ask, ping, login, cookie, time } = await start(t);
  await ping("secret-job", "fail");
  assert.equal(login.headers.get("location"), "/errors");
  const elsewhere = await ask("/login", { token: "admin", next: "/.//evil.example/x?a=1" });
  assert.equal(elsewhere.headers.get("location"), "/evil.example/x?a=1");
  assert.match(String(login.headers.get("set-cookie")), /HttpOnly; SameSite=Lax; .*; Secure$/);
  for (const path of [
    "/",
    "/jobs/1",
    "/errors",
    "/errors/1",
    "/projects",
    "/alerts/1",
    "/alerts/1?key=wrong",
  ]) {
    const response = await ask(path);
    assert.equal(response.status, 303, path);
    assert.equal(response.headers.get("location"), `/login?next=${encodeURIComponent(path)}`);
  }
  const forged = cookie.replace(/=\d+/, `=${time.now + 99 * 24 * HOUR}`);
  assert.equal((await ask("/", undefined, { cookie: forged })).status, 303);
  assert.equal((await ask("/", undefined, { cookie })).status, 200);
  time.now += 31 * 24 * HOUR;
  assert.equal((await ask("/", undefined, { cookie })).status, 303);
  assert.equal((await ask("/login", { name: "x", token: "wrong" })).status, 401);
  for (const next of ["//evil.example", "https://evil.example/x", "/\\evil.example"]) {
    const response = await ask("/login", { name: "x", token: "admin", next });
    assert.equal(response.headers.get("location"), "/", next);
  }
});

test("text from outside is never markup, and pages allow no script", async (t) => {
  const { ping, see, ask, act, store, cookie } = await start(t);
  const attack = `<script>alert(1)</script>"'><img src=x>`;
  await ping(attack, "fail", attack, attack);
  await store.write(() =>
    store.addEvents(1, [
      {
        time: 1,
        kind: "error",
        env: attack,
        service: attack,
        type: attack,
        message: attack,
        data: { attributes: { "exception.stacktrace": attack } },
      },
    ]),
  );
  await store.flush();
  await act("/jobs/1", { action: "publish", public: attack });
  await act("/projects", { action: "add", name: attack });
  const paths = [
    "/",
    "/jobs/1",
    "/alerts/1",
    "/errors",
    "/errors/1",
    "/status",
    `/login?next=/${attack}`,
  ];
  for (const path of paths) {
    const text = await see(path);
    assert.ok(text.includes("&lt;script&gt;") || path.startsWith("/login"), path);
    assert.ok(!/<script|<img/.test(text), path);
  }
  const { headers } = await ask("/", undefined, { cookie });
  assert.match(String(headers.get("content-security-policy")), /^default-src 'none'; style-src/);
  assert.equal(headers.get("access-control-allow-origin"), null);
});

test("a form on another site can't act for you", async (t) => {
  const { ping, ask, cookie, store } = await start(t);
  await ping("a", "ok");
  const headers = { cookie, "sec-fetch-site": "cross-site" };
  assert.equal((await ask("/jobs/1", { action: "delete" }, headers)).status, 403);
  assert.equal(store.jobs().length, 1);
});

test("the link in an alert acknowledges it without signing in, and only that alert", async (t) => {
  const { ping, ask, see, alerts, time } = await start(t);
  await ping("a", "fail");
  time.now += HOUR;
  await ping("b", "fail");
  const path = `/alerts/1?key=${alertKey("admin", 1)}`;
  assert.match(await (await ask(path)).text(), /I'm on it/);
  assert.equal(alerts.get(1)?.acked, null, "opening the link, as mail scanners do, is no answer");
  assert.equal((await ask(path, { by: "Kim", hours: "0" })).headers.get("location"), path);
  assert.equal(alerts.get(1)?.acked_by, "Kim");
  await ask(path.replace("/1?", "/2?"), { by: "Kim", hours: "0" });
  assert.equal(alerts.get(2)?.acked, null);
  const home = await see("/");
  assert.match(home, /<strong>Kim<\/strong>\s+is on it/);
  assert.match(home, /2 of 2 jobs need attention/);
});

test("an error can be fixed, ignored and opened again", async (t) => {
  const { store, act, see, time } = await start(t);
  const event = { time: time.now, kind: "error" as const, type: "TypeError", message: "no total" };
  await store.write(() => store.addEvents(1, [event, event]));
  await store.flush();
  assert.match(await see("/errors"), /TypeError: no total[\s\S]*2 times/);
  for (const status of ["fixed", "ignored", "open"]) {
    await act("/errors/1", { status });
    assert.match(await see(`/errors?status=${status}`), /TypeError: no total/);
    assert.equal(store.issue(1)?.status, status);
  }
  await act("/errors/1", { status: "nonsense" });
  assert.equal(store.issue(1)?.status, "open");
  assert.match(await see("/errors/1"), /2 times\. First/);
});

test("projects are apart, and a deleted key or project stops at once", async (t) => {
  const { store, act, see, ask, time } = await start(t);
  const change = async (form: Record<string, string>) => (await act("/projects", form)).status;
  const send = async (key = "none") => (await ask(`/p/${key}/job-of-${key}?state=fail`)).status;
  assert.equal(await change({ action: "add", name: "shop" }), 303);
  assert.equal(await change({ action: "add", name: "shop" }), 400);
  assert.equal(await change({ action: "rename", id: "2", name: "test" }), 400);
  assert.equal(await change({ action: "rename", id: "2", name: "web shop" }), 303);
  assert.equal(await change({ action: "add-key", id: "2" }), 303);
  const [first, shop] = store.projects();
  const [old, fresh] = shop?.keys ?? [];
  assert.equal(shop?.name, "web shop");
  assert.deepEqual([await send(old?.key), await send(fresh?.key)], [202, 202]);
  assert.equal(await send(first?.keys[0]?.key), 202);
  assert.match(await see("/projects"), /last used/);

  await change({ action: "delete-key", id: "1", key: String(old?.key) });
  assert.equal(await send(old?.key), 202, "a key is only deleted from its own project");
  await change({ action: "delete-key", id: "2", key: String(old?.key) });
  assert.equal(await send(old?.key), 401);
  assert.equal(await send(fresh?.key), 202);

  assert.match(await see("/"), /All projects/);
  const only = await see("/?project=1");
  assert.ok(only.includes(`job-of-${first?.keys[0]?.key}`) && !only.includes(`job-of-${old?.key}`));

  const error = { time: time.now, kind: "error" as const, message: "x" };
  await store.write(() => store.addEvents(2, [error]));
  assert.equal(await change({ action: "delete", id: "2", name: "shop" }), 400);
  assert.equal(await change({ action: "delete", id: "2", name: "web shop" }), 303);
  assert.equal(await send(fresh?.key), 401);
  assert.deepEqual([store.jobs().length, store.issues("open").length], [1, 0]);
  const left = await store.query("SELECT DISTINCT project FROM events");
  assert.deepEqual(left, [{ project: 1 }]);
  await change({ action: "add", name: "next" });
  assert.equal(store.projects()[1]?.id, 3, "a number is never used twice");
});

test("environments are listed apart", async (t) => {
  const { ping, see } = await start(t);
  await ping("nightly", "ok");
  await ping("only-staging", "fail", "staging");
  const all = await see("/");
  assert.ok(all.includes("nightly") && all.includes("only-staging"));
  const production = await see("/?env=production");
  assert.ok(production.includes("nightly") && !production.includes("only-staging"));
  assert.match(production, /Your job is fine/);
});

test("a job can be changed, paused, resumed and deleted", async (t) => {
  const { ping, act, see, store, alerts, time } = await start(t);
  await ping("a", "ok");
  const settings = { timezone: "UTC", grace: "60", limit: "600", failures: "1", recoveries: "1" };
  await act("/jobs/1", { action: "settings", schedule: "every 5 minutes", ...settings });
  assert.equal(store.jobs()[0]?.config.grace, 60);
  assert.equal(store.jobs()[0]?.state.due, time.now + 5 * 60_000);
  const wrong = await act("/jobs/1", { action: "settings", schedule: "sometimes", ...settings });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /Ignored the job&#39;s settings/);

  await ping("a", "fail");
  assert.equal(alerts.open().length, 1);
  await act("/jobs/1", { action: "pause" });
  time.now += HOUR;
  await store.write(() => store.tick(time.now));
  await ping("a", "fail");
  assert.equal(store.jobs()[0]?.state.status, "paused");
  assert.equal(alerts.open().length, 0);
  assert.match(await see("/jobs/1"), /Paused by Sam/);
  await act("/jobs/1", { action: "resume" });
  assert.equal(store.jobs()[0]?.state.due, time.now + 5 * 60_000);
  await act("/jobs/1", { action: "settings", schedule: "", ...settings });
  assert.equal(store.jobs()[0]?.config.schedule, undefined);

  await ping("a", "fail");
  await act("/jobs/1", { action: "delete" });
  assert.deepEqual(store.jobs(), []);
  assert.equal(alerts.open().length, 0);
});

test("the status page is public and shows only what was chosen", async (t) => {
  const { ping, act, ask, time } = await start(t);
  await ping("internal-name", "ok");
  await ping("hidden", "fail");
  const see = async () => (await ask("/status")).text();
  assert.match(await see(), /Nothing is shown here yet/);
  await act("/jobs/1", { action: "publish", public: "Payouts" });
  assert.match(await see(), /Everything is working/);
  time.now += 47 * HOUR;
  await ping("internal-name", "fail", "production", "secret reason");
  time.now += 3 * HOUR;
  const text = await see();
  assert.match(text, /1 of 1 having problems/);
  assert.match(text, /Payouts/);
  assert.match(text, /94% without problems in the last 3 days/);
  assert.doesNotMatch(text, /internal-name|hidden|secret|production/);
});

test("a count that looks like a card number doesn't break its job's page", async (t) => {
  const { store, see, time } = await start(t);
  const metrics = { count: 4242424242424242 };
  await store.write(() =>
    store.ping(1, { job: "a", env: "production", state: "ok", metrics }, time.now),
  );
  await store.flush();
  assert.match(await see("/jobs/1"), /4242424242424242/);
});
