import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { DEFAULTS, maintenanceOf, windowsOf } from "../src/rules.ts";
import { Store } from "../src/store.ts";

const at = (iso: string) => Date.parse(iso);
const MINUTE = 60_000;

test("maintenance is read in the time zone of the job, once or repeating", () => {
  const next = (maintenance: string, now: string, timezone = "UTC") => {
    const found = maintenanceOf({ ...DEFAULTS, maintenance, timezone }, at(now));
    return found && [found.from, found.until].map((time) => new Date(time).toISOString());
  };
  const sunday = "0 2 * * 0 for 2 hours";
  const first = ["2026-01-04T02:00:00.000Z", "2026-01-04T04:00:00.000Z"];
  assert.deepEqual(next(sunday, "2026-01-01T00:00Z"), first);
  assert.deepEqual(next(sunday, "2026-01-04T03:59Z"), first);
  assert.equal(next(sunday, "2026-01-04T04:00Z")?.[0], "2026-01-11T02:00:00.000Z");
  assert.equal(next(sunday, "2026-01-01T00:00Z", "Asia/Tokyo")?.[0], "2026-01-03T17:00:00.000Z");
  const once = "2026-07-31T22:00 for 90 minutes";
  assert.deepEqual(next(once, "2026-01-01T00:00Z", "Europe/Amsterdam"), [
    "2026-07-31T20:00:00.000Z",
    "2026-07-31T21:30:00.000Z",
  ]);
  assert.equal(next(once, "2026-08-01T00:00Z"), undefined);
  // The next of several, and of two that are open the one that ends last.
  assert.deepEqual(next(`${once}; ${sunday}`, "2026-01-01T00:00Z"), first);
  const both = "0 2 * * 0 for 2 hours\n0 3 * * 0 for 5 hours";
  assert.equal(next(both, "2026-01-04T03:30Z")?.[1], "2026-01-04T08:00:00.000Z");

  for (const wrong of [
    "tonight",
    "0 2 * * 0",
    "0 2 * * for 2 hours",
    "0 2 30 2 * for 2 hours",
    "2026-02-30T22:00 for 2 hours",
    "0 2 * * 0 for 0 hours",
    "0 2 * * 0 for 169 hours",
    "0 2 * * 0 for 2 days",
    `${sunday}; soon`,
  ])
    assert.throws(() => windowsOf({ ...DEFAULTS, maintenance: wrong }, at("2026-01-01")), wrong);
});

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("shop"));
  const time = { now: at("2026-01-04T00:00Z") };
  const sent: string[] = [];
  const channel = {
    name: "test",
    send: ({ event }: { event: string }) => Promise.resolve(void sent.push(event)),
  };
  const alerts = new Alerts(store, [channel]);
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
  const api = async (method: string, path: string, body?: object) => {
    const answer = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    // oxlint-disable-next-line typescript/no-explicit-any
    return [answer.status, (await answer.json()) as any] as const;
  };
  /** Moves the clock in steps of half a minute, or Hoofbeat would think that it was down. */
  const until = async (iso: string) => {
    for (; time.now < at(iso); time.now += MINUTE / 2) {
      await store.write(() => store.tick(time.now));
      await store.write(() => alerts.group(time.now));
      await alerts.deliver(time.now);
    }
  };
  const status = async () => (await (await fetch(`${origin}/status`)).text()).replace(/\s+/g, " ");
  return { origin, store, api, until, status, sent, time };
}

test("a job is quiet during its maintenance, and judged again after it", async (t) => {
  const { store, api, until, status, sent, time } = await start(t);
  const job = { name: "export", schedule: "every 10 minutes", grace: 60 };
  const maintenance = "0 2 * * 0 for 2 hours";
  const [refused, { error }] = await api("PUT", "/jobs", { ...job, maintenance: "tonight" });
  assert.equal(refused, 400);
  assert.match(error, /"tonight" is not a time for maintenance/);
  assert.equal((await api("PUT", "/jobs", { ...job, maintenance, public: "Export" }))[0], 201);
  const now = () => store.jobs()[0]?.state.status;

  await until("2026-01-04T01:00Z");
  assert.deepEqual([now(), sent], ["late", ["opened"]]);
  assert.match(
    await status(),
    /Planned maintenance from 4 Jan, 02:00 UTC until 4 Jan, 04:00 UTC\./,
  );
  await until("2026-01-04T02:01Z");
  assert.equal(now(), "paused");
  assert.match(
    store.jobs()[0]?.state.reason ?? "",
    /^Paused by planned maintenance until 4 Jan, 04/,
  );
  assert.match(await status(), />Maintenance<.*maintenance until 4 Jan, 04:00 UTC\./);
  await store.write(() =>
    store.ping(1, { job: "export", env: "production", state: "fail" }, time.now),
  );
  const before = sent.length;
  await until("2026-01-04T03:59Z");
  assert.deepEqual([now(), sent.length], ["paused", before]);
  await until("2026-01-04T04:05Z");
  assert.equal(now(), "new");
  assert.match(await status(), />Working</);
  await until("2026-01-04T04:20Z");
  assert.equal(now(), "late", "judged again");
});

test("whoever is done earlier resumes the job, and it stays that way", async (t) => {
  const { store, api, until, status } = await start(t);
  const maintenance = "0 2 * * 0 for 2 hours; 0 6 * * 0 for 1 hour";
  await api("PUT", "/jobs", { name: "export", maintenance, public: "Export" });
  const now = () => store.jobs()[0]?.state.status;
  await until("2026-01-04T02:10Z");
  assert.equal(now(), "paused");
  await api("POST", "/jobs/1/resume");
  await until("2026-01-04T03:00Z");
  assert.equal(now(), "new");
  assert.doesNotMatch(await status(), /Planned maintenance/);
  await until("2026-01-04T06:10Z");
  assert.equal(now(), "paused");

  // Somebody's own pause doesn't end with the maintenance.
  await api("POST", "/jobs/1/pause", { by: "Sam" });
  assert.match(await status(), />Paused</);
  await until("2026-01-04T08:00Z");
  assert.equal(now(), "paused");
  assert.match(await status(), />Paused</);
  assert.match(store.jobs()[0]?.state.reason ?? "", /^Paused by/);
});

test("a pause of somebody's own neither ends a maintenance early nor brings it back", async (t) => {
  const { store, api, until, status } = await start(t);
  const job = { name: "export", public: "Export" };
  const maintenance = "0 2 * * 0 for 2 hours; 0 3 * * 0 for 5 hours";
  await api("PUT", "/jobs", { ...job, maintenance });
  const state = () => store.jobs()[0]?.state;
  await until("2026-01-04T02:10Z");
  await api("POST", "/jobs/1/pause", { until: "2026-01-04T02:40:00Z" });
  await until("2026-01-04T02:50Z");
  assert.deepEqual([state()?.status, state()?.until], ["paused", at("2026-01-04T04:00Z")]);
  // It is done with both that go on, whichever paused it.
  await until("2026-01-04T03:30Z");
  await api("POST", "/jobs/1/resume");
  await until("2026-01-04T03:40Z");
  assert.equal(state()?.status, "new");

  // A longer one goes on, and the page says only what is sure.
  await until("2026-01-11T02:10Z");
  await api("PUT", "/jobs", { ...job, maintenance: "0 2 * * 0 for 3 hours" });
  assert.match(await status(), /Planned maintenance until 11 Jan, 04:00 UTC/);
  await until("2026-01-11T04:10Z");
  assert.equal(state()?.until, at("2026-01-11T05:00Z"));
});

test("a failure in the first moment is quiet, and a clock that was ahead ends no watch", async (t) => {
  const { store, api, until, sent } = await start(t);
  await api("PUT", "/jobs", { name: "export", maintenance: "0 2 * * 0 for 2 hours" });
  const state = () => store.jobs()[0]?.state;
  await until("2026-01-04T01:59:30Z");
  const fail = (iso: string) =>
    store.write(() => store.ping(1, { job: "export", env: "production", state: "fail" }, at(iso)));
  await fail("2026-01-04T02:00:00.400Z");
  assert.equal(state()?.status, "paused");
  await until("2026-01-04T05:00Z");
  assert.deepEqual([state()?.status, sent], ["new", []]);

  await store.write(() => store.tick(at("2026-01-25T03:00Z")));
  assert.equal(state()?.status, "paused");
  await store.write(() => store.tick(at("2026-01-04T05:01Z")));
  assert.equal(state()?.status, "new");
});

test("a ping can't set maintenance, or take it away", async (t) => {
  const { store, api, origin } = await start(t);
  const maintenance = "0 2 * * 0 for 2 hours";
  await api("PUT", "/jobs", { name: "export", maintenance });
  const key = store.projects()[0]?.keys[0]?.key;
  for (const given of ["", "0 3 * * 0 for 9 hours"]) {
    const query = new URLSearchParams({ schedule: "every 1 hour", maintenance: given });
    assert.equal((await fetch(`${origin}/p/${key}/export?${query.toString()}`)).status, 202);
  }
  assert.equal(store.jobs()[0]?.config.schedule, "every 1 hour");
  assert.equal(store.jobs()[0]?.config.maintenance, maintenance);
});
