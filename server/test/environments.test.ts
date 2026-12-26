import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { Store } from "../src/store.ts";

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => ["shop", "blog"].map((name) => store.addProject(name)));
  const channel = { name: "test", send: () => Promise.resolve(undefined) };
  const alerts = new Alerts(store, [channel], { quiet: ["test"] });
  const server = serve(store, alerts, "admin", new URL("https://hoof.example"));
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  /** A job that fails with an error of its own, in one environment. */
  const send = async (project: number, env: string, job = "export") => {
    await store.write(() => {
      const now = Date.now();
      store.ping(project, { job, env, state: "fail" }, now);
      const event = { time: now, kind: "error" as const, env, level: "error", message: "boom" };
      store.addEvents(project, [{ ...event, service: "app" }]);
      alerts.group(now);
    });
    await alerts.deliver(Date.now() + 1000);
    await store.flush();
  };
  const ask = async (path: string, form?: Record<string, string>, cookie = "") => {
    const sent = form && { method: "POST", body: new URLSearchParams(form) };
    const answer = await fetch(origin + path, { redirect: "manual", headers: { cookie }, ...sent });
    const set = String(answer.headers.get("set-cookie")).split(";")[0] as string;
    return { status: answer.status, text: await answer.text(), cookie: set };
  };
  const { cookie } = await ask("/login", { name: "Root", token: "admin" });
  const page = (path: string, form?: Record<string, string>) => ask(path, form, cookie);
  const api = async (method: string, path: string, body?: object) => {
    const answer = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    // oxlint-disable-next-line typescript/no-explicit-any
    return { status: answer.status, body: (await answer.json()) as any };
  };
  /** How much there is of each place, in both databases. */
  const count = async (project: number, env: string) => {
    const tables = ["jobs", "alerts", "issues"].map((table) => {
      const sql = `SELECT count(*) AS n FROM ${table} WHERE project = ? AND env = ?`;
      return Number(store.rows(sql, project, env)[0]?.["n"]);
    });
    const sql = `SELECT count(*) AS n FROM events WHERE project = ${project} AND env = '${env}'`;
    return [...tables, Number((await store.query(sql))[0]?.["n"])];
  };
  return { folder, store, send, page, api, count };
}

test("deleting an environment takes all of it, and nothing else", async (t) => {
  const { store, send, page, api, count } = await start(t);
  for (const env of ["production", "staging"]) await send(1, env);
  await send(2, "staging");
  const before = await count(1, "production");
  const all = async () => (await store.query("SELECT count(*)::INT AS n FROM events"))[0]?.["n"];
  const [events, own] = [Number(await all()), (await count(1, "staging"))[3]];
  assert.ok(before.every((n) => n > 0));
  assert.deepEqual((await api("GET", "/projects")).body.projects[0].environments, [
    "production",
    "staging",
  ]);

  assert.equal((await api("DELETE", "/projects/1/environments")).status, 400);
  assert.equal((await api("DELETE", "/projects/1/environments", { name: "stage" })).status, 404);
  assert.equal((await api("DELETE", "/projects/9/environments", { name: "staging" })).status, 404);
  assert.equal(
    (await page("/projects", { action: "delete-environment", id: "1", name: "" })).status,
    400,
  );
  assert.deepEqual(await count(1, "staging"), before);

  assert.equal((await api("DELETE", "/projects/1/environments", { name: "staging" })).status, 200);
  assert.deepEqual(await count(1, "staging"), [0, 0, 0, 0]);
  assert.equal(await all(), events - (own ?? 0), "none is left without its environment");
  assert.deepEqual(await count(1, "production"), before);
  assert.deepEqual(await count(2, "staging"), before);
  assert.equal(store.activity(1)[0]?.what, "deleted the environment staging of the project shop");
  assert.deepEqual(store.rows("PRAGMA foreign_key_check"), []);
  const left = "SELECT count(*) AS n FROM deliveries WHERE alert NOT IN (SELECT id FROM alerts)";
  assert.equal(store.rows(left)[0]?.["n"], 0);

  // It comes back when something is sent to it again.
  await send(1, "staging");
  assert.deepEqual(store.environments(1), ["production", "staging"]);
  const form = { action: "delete-environment", id: "1", name: "staging" };
  assert.equal((await page("/projects", form)).status, 303);
  assert.deepEqual(store.environments(1), ["production"]);
});

test("capitals, events that wait and an interruption leave nothing behind", async (t) => {
  const { folder, store, send, api, count } = await start(t);
  for (const env of ["Staging", "staging", "staging\r", "PRODUCCIÓN", "producción"])
    await send(1, env);
  assert.deepEqual(store.environments(1), ["producción", "staging"]);
  // DuckDB refuses this time, so the event is stored without its environment.
  const odd = { time: 9e18, kind: "log" as const, env: "production" };
  await store.write(() => store.addEvents(1, [odd]));
  await store.flush();

  // Nothing is lost when it doesn't get to its end, so it can be asked again.
  const cut = t.mock.method(store, "write", () => Promise.reject(new Error("disk is full")));
  await assert.rejects(store.removeEnvironment(1, "staging"), /disk is full/);
  cut.mock.restore();
  assert.deepEqual(store.environments(1), ["producción", "staging"]);

  // During a backup, events wait in SQLite.
  const copy = store.backup(join(folder, "copy"));
  const event = { time: Date.now(), kind: "log" as const, env: "Staging", message: "waits" };
  await store.write(() => store.addEvents(1, [event, { ...event, env: "production" }]));
  const gone = api("DELETE", "/projects/1/environments", { name: "STAGING" });
  await Promise.all([copy, gone]);
  assert.equal((await gone).status, 200);
  await store.flush();
  for (const env of ["Staging", "staging", "staging\r"])
    assert.deepEqual(await count(1, env), [0, 0, 0, 0]);
  assert.equal((await count(1, "production"))[3], 1);
  await api("DELETE", "/projects/1/environments", { name: "Producción" });
  assert.deepEqual(await count(1, "PRODUCCIÓN"), [0, 0, 0, 0]);
  assert.deepEqual(store.environments(1), []);
});

test("the dashboard hints at a job that is missing from production", async (t) => {
  const { store, send, page } = await start(t);
  const hint = async (path = "/") => {
    const [, found = ""] =
      /Not in production([\s\S]*?)<\/details>/.exec((await page(path)).text) ?? [];
    return [...found.matchAll(/\/jobs\/\d+">([^<]+)<\/a> is in (\S+)/g)].map(
      ([, job, env]) => `${job} ${env}`,
    );
  };
  await send(1, "staging", "payout");
  assert.deepEqual(await hint(), [], "nothing of this project is in production");
  await send(2, "production", "payout");
  assert.deepEqual(await hint(), [], "that is another project");
  await send(1, "production", "export");
  await send(1, "staging", "export");
  await send(1, "test", "try");
  assert.deepEqual(await hint(), ["payout staging"]);
  assert.deepEqual(await hint("/?project=2"), []);
  await send(1, "production", "payout");
  assert.deepEqual(await hint(), []);
  assert.equal(store.jobs().length, 6);
});

test("steady traffic doesn't keep a backup or a delete waiting", async (t) => {
  const { store, send } = await start(t);
  await send(1, "staging");
  let isOver = false;
  const event = { time: Date.now(), kind: "log" as const, env: "production", message: "more" };
  // Each round finds something new, so without a way out it never ends.
  const write = store.write.bind(store);
  t.mock.method(store, "write", <T>(work: () => T) =>
    write(() => {
      if (!isOver) store.addEvents(1, [event]);
      return work();
    }),
  );
  await store.write(() => undefined);
  const flushing = store.flush();
  await store.removeEnvironment(1, "staging").finally(() => (isOver = true));
  await flushing;
  assert.deepEqual(store.environments(1), []);
});
