import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import {
  DEFAULTS,
  maintenanceOf,
  newJob,
  onOutage,
  onPing,
  onTick,
  pause,
  restart,
  resume,
  windowsOf,
  type JobConfig,
  type JobState,
  type PingInput,
} from "../src/rules.ts";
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
    "Sat Jan 31 2026 22:00 for 2 hours",
    "Jan 31 2026 22:00 UTC for 2 hours",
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

/** Plays pings against the clock, and says when the job became late or failing, and well again. */
function play(
  given: Partial<JobConfig>,
  pings: [string, PingInput["state"], string?][],
  end: string,
  start = "2026-01-04T00:00Z",
) {
  const config = { ...DEFAULTS, ...given };
  let state = newJob(config, at(start));
  const seen: string[] = [];
  const next = (after: JobState, now: number) => {
    if (after.status !== state.status)
      seen.push(`${new Date(now).toISOString().slice(8, 16)} ${after.status}`);
    state = after;
  };
  const left = [...pings];
  for (let now = at(start); now <= at(end); now += MINUTE / 2) {
    while (left[0] && at(left[0][0]) <= now) {
      const [time, kind, run] = left.shift() ?? ["", "ok"];
      next(onPing(config, state, { state: kind, ...(run && { run }) }, at(time)), at(time));
    }
    next(onTick(config, state, now), now);
  }
  return { state, seen };
}
const NIGHTLY = "0 2 * * * for 2 hours";

test("what goes wrong during a maintenance doesn't count", () => {
  const during = play(
    { maintenance: NIGHTLY, schedule: "0 * * * *" },
    [
      ["2026-01-04T01:00Z", "ok"],
      ["2026-01-04T02:00Z", "fail"],
      ["2026-01-04T03:59:59Z", "fail"],
      ["2026-01-04T04:00Z", "ok"],
      ["2026-01-04T05:00Z", "fail"],
    ],
    "2026-01-04T05:01Z",
  );
  assert.deepEqual(during.seen, ["04T01:00 ok", "04T05:00 failing"]);

  // It started then and never finished, or should have started then.
  const { seen } = play(
    { maintenance: NIGHTLY, schedule: "30 2 * * *", limit: 3600 },
    [["2026-01-04T02:30Z", "run", "a"]],
    "2026-01-06T00:00Z",
  );
  assert.deepEqual(seen, []);
});

test("what was wrong before a maintenance is still wrong after it", () => {
  const monthly = { schedule: "0 1 4 * *", maintenance: NIGHTLY };
  assert.deepEqual(play(monthly, [["2026-01-04T01:00Z", "fail"]], "2026-01-06T00:00Z").seen, [
    "04T01:00 failing",
  ]);
  // A good run counts at any time.
  const well = play(
    monthly,
    [
      ["2026-01-04T01:00Z", "fail"],
      ["2026-01-04T03:00Z", "ok"],
    ],
    "2026-01-06T00:00Z",
  );
  assert.deepEqual(well.seen, ["04T01:00 failing", "04T03:00 ok"]);
  // Bad runs are counted across it.
  const twice = play(
    { ...monthly, schedule: "0 5 * * *", failures: 2 },
    [
      ["2026-01-04T05:00Z", "fail"],
      ["2026-01-05T05:00Z", "fail"],
    ],
    "2026-01-05T06:00Z",
  );
  assert.deepEqual(twice.seen, ["05T05:00 failing"]);
  // A run that began before it, and never finished.
  const hangs = play(
    { limit: 3600, maintenance: NIGHTLY },
    [["2026-01-04T01:30Z", "run", "a"]],
    "2026-01-04T06:00Z",
  );
  assert.deepEqual(hangs.seen, ["04T04:00 failing"]);
});

test("a dead job is late in spite of a maintenance every night", () => {
  // It was due before the maintenance.
  const slot = play(
    { schedule: "30 1 * * *", grace: 3600, maintenance: NIGHTLY },
    [],
    "2026-01-04T12:00Z",
  );
  assert.deepEqual(slot.seen, ["04T04:00 late"]);
  // An interval begins again after it, but not every night.
  const interval = (hours: number, last: string, more: Partial<JobConfig> = {}) =>
    play(
      { schedule: `every ${hours} hours`, maintenance: NIGHTLY, ...more },
      [[last, "ok"]],
      "2026-01-05T12:00Z",
    ).seen.slice(1);
  assert.deepEqual(interval(1, "2026-01-04T01:00Z"), ["04T05:05 late"]);
  assert.deepEqual(interval(3, "2026-01-04T01:30Z"), ["04T07:05 late"]);
  assert.deepEqual(interval(23, "2026-01-04T01:00Z"), ["05T04:05 late"]);
  assert.deepEqual(interval(24, "2026-01-04T01:00Z", { grace: 6 * 3600 }), ["05T10:00 late"]);
  const nights = play(
    { schedule: "every 24 hours", failures: 3, maintenance: NIGHTLY },
    [["2026-01-04T01:00Z", "ok"]],
    "2026-01-07T05:00Z",
  );
  assert.deepEqual(nights.seen, ["04T01:00 ok", "07T04:05 late"]);
  // One that was moved into the next maintenance is due after that.
  const maintenance = "0 2 * * * for 2 hours; 0 5 * * * for 1 hour";
  assert.deepEqual(
    play(
      { schedule: "every 90 minutes", maintenance },
      [["2026-01-04T01:00Z", "ok"]],
      "2026-01-04T07:00Z",
    ).seen,
    ["04T01:00 ok", "04T06:05 late"],
  );
  // Three that overlap are one.
  const three = "30 4 * * * for 2 hours; 0 6 * * * for 2 hours; 30 7 * * * for 4 hours";
  assert.deepEqual(
    play(
      { schedule: "every 90 minutes", maintenance: three },
      [["2026-01-04T03:00Z", "ok"]],
      "2026-01-04T14:00Z",
      "2026-01-04T03:00Z",
    ).seen,
    ["04T03:00 ok", "04T13:05 late"],
  );
  // Only the slot before it was missed, and not those during it.
  const often = play(
    { schedule: "*/5 * * * *", failures: 3, maintenance: NIGHTLY },
    [["2026-01-04T01:50Z", "ok"]],
    "2026-01-04T05:00Z",
    "2026-01-04T01:50Z",
  );
  assert.deepEqual(often.seen, ["04T01:50 ok", "04T04:10 late"]);
  // Each miss still takes an interval.
  assert.deepEqual(interval(1, "2026-01-04T01:00Z", { failures: 3 }), ["04T07:05 late"]);
});

test("a maintenance that takes longer, or another right after it, moves an interval again", () => {
  const job = { ...DEFAULTS, schedule: "every 10 minutes" };
  const [short, long] = ["2 hours", "4 hours"].map((time) => ({
    ...job,
    maintenance: `0 2 * * * for ${time}`,
  })) as [JobConfig, JobConfig];
  const both = { ...job, maintenance: `${NIGHTLY}; 0 4 * * * for 2 hours` };
  for (const [first, then] of [[short, long] as const, [both, both] as const]) {
    let state = onPing(
      first,
      newJob(first, at("2026-01-04T01:00Z")),
      { state: "ok" },
      at("2026-01-04T01:55Z"),
    );
    for (let now = at("2026-01-04T01:55Z"); now < at("2026-01-04T06:15Z"); now += MINUTE / 2)
      state = onTick(now < at("2026-01-04T03:50Z") ? first : then, state, now);
    assert.deepEqual([state.status, state.due], ["ok", at("2026-01-04T06:10Z")]);
    assert.equal(onTick(then, state, at("2026-01-04T06:16Z")).status, "late");
  }
});

test("each fresh time gets a whole interval after a maintenance, and a miss before it counts", () => {
  const weekly = "0 2 * * 0 for 2 hours";
  const config = { ...DEFAULTS, schedule: "every 1 hour", maintenance: weekly };
  const tick = (state: JobState, iso: string) => onTick(config, state, at(iso));
  let state = onPing(
    config,
    newJob(config, at("2026-01-04T01:00Z")),
    { state: "ok" },
    at("2026-01-04T01:30Z"),
  );
  state = tick(state, "2026-01-04T02:00Z");
  assert.equal(state.due, at("2026-01-04T05:00Z"));
  // Paused before it could ping, and resumed a week later.
  state = pause(config, state, "Sam", at("2026-01-04T04:30Z"));
  state = resume(config, state, at("2026-01-11T01:30Z"));
  assert.equal(tick(state, "2026-01-11T02:00Z").due, at("2026-01-11T05:00Z"));

  // Hoofbeat was down for all of it.
  const slow = { ...config, schedule: "every 3 hours" };
  const ran = onPing(
    slow,
    newJob(slow, at("2026-01-04T01:00Z")),
    { state: "ok" },
    at("2026-01-04T01:30Z"),
  );
  const back = onOutage(slow, ran, at("2026-01-04T01:55Z"), at("2026-01-04T04:01Z"));
  assert.equal(back.due, at("2026-01-04T07:00Z"));

  // An outage that hid nothing doesn't give a dead job another interval.
  const daily = { ...config, schedule: "every 24 hours", maintenance: NIGHTLY };
  let dead = onPing(
    daily,
    newJob(daily, at("2026-01-04T01:00Z")),
    { state: "ok" },
    at("2026-01-04T01:00Z"),
  );
  dead = tick(onTick(daily, dead, at("2026-01-04T02:00Z")), "2026-01-04T04:00Z");
  dead = onOutage(daily, dead, at("2026-01-05T00:00Z"), at("2026-01-05T00:02Z"));
  dead = onTick(daily, dead, at("2026-01-05T02:00Z"));
  assert.equal(onTick(daily, dead, at("2026-01-05T04:06Z")).status, "late");

  // It was entered after a run began.
  const began = onPing(
    DEFAULTS,
    newJob(DEFAULTS, at("2026-01-04T02:00Z")),
    { state: "run" },
    at("2026-01-04T02:05Z"),
  );
  const entered = { ...DEFAULTS, limit: 3600, maintenance: weekly };
  assert.equal(onTick(entered, began, at("2026-01-04T04:01Z")).status, "new");

  // Each night has its own slot, and a maintenance that is still to come moves nothing.
  const nightly = { ...DEFAULTS, schedule: "30 2 * * *", maintenance: NIGHTLY };
  let slot = newJob(nightly, at("2026-01-04T01:00Z"));
  for (const second of ["00", "01", "02"])
    slot = onTick(nightly, slot, at(`2026-01-04T02:00:${second}Z`));
  assert.equal(slot.due, at("2026-01-05T02:30Z"));
  const hourly = { ...DEFAULTS, schedule: "0 * * * *", failures: 2, maintenance: weekly };
  slot = onTick(hourly, newJob(hourly, at("2026-01-04T00:30Z")), at("2026-01-04T01:06Z"));
  assert.deepEqual([slot.bad, slot.due], [1, at("2026-01-04T02:00Z")]);

  // One miss before two that follow each other is one.
  const twice = play(
    { schedule: "*/5 * * * *", failures: 2, maintenance: `${NIGHTLY}; 0 4 * * * for 2 hours` },
    [["2026-01-04T01:50Z", "ok"]],
    "2026-01-04T07:00Z",
    "2026-01-04T01:50Z",
  );
  assert.deepEqual(twice.seen, ["04T01:50 ok", "04T06:05 late"]);

  // The same for an interval, and when the work is cut short.
  let owed = newJob({ ...config, failures: 2 }, at("2026-01-04T00:55Z"));
  owed = tick(owed, "2026-01-04T02:00Z");
  assert.deepEqual([owed.owed, owed.due], [at("2026-01-04T01:55Z"), at("2026-01-04T05:00Z")]);
  owed = onTick({ ...config, failures: 2 }, owed, at("2026-01-04T04:00Z"));
  assert.deepEqual([owed.bad, owed.owed, owed.due], [1, undefined, at("2026-01-04T05:00Z")]);
  // Paused from before it until after it.
  let away = pause(slow, ran, "Sam", at("2026-01-04T01:45Z"));
  away = resume(slow, away, at("2026-01-04T04:10Z"));
  assert.equal(away.due, at("2026-01-04T07:00Z"));

  // It pinged while it was paused, after the maintenance, so it had none since.
  const half = { ...DEFAULTS, schedule: "every 12 hours", maintenance: NIGHTLY };
  away = pause(half, newJob(half, at("2026-01-04T00:30Z")), "Sam", at("2026-01-04T01:00Z"));
  away = onPing(half, away, { state: "ok" }, at("2026-01-04T14:30Z"));
  away = resume(half, away, at("2026-01-04T15:00Z"));
  assert.equal(onTick(half, away, at("2026-01-05T02:00Z")).due, at("2026-01-05T16:00Z"));
  // A check with no schedule has no next time.
  const bare = { ...DEFAULTS, maintenance: weekly };
  const result = { state: "ok", isCheck: true, isRepeatable: true } as const;
  assert.equal(onPing(bare, newJob(bare, 0), result, at("2026-01-04T02:30Z")).due, null);

  // Paused for weeks, with the only one in the first.
  const rare = {
    ...DEFAULTS,
    schedule: "every 30 days",
    maintenance: "2026-01-06T02:00 for 2 hours",
  };
  away = pause(rare, newJob(rare, at("2026-01-04T00:00Z")), "Sam", at("2026-01-05T00:00Z"));
  assert.equal(resume(rare, away, at("2026-01-25T00:00Z")).due, at("2026-02-05T04:00Z"));

  // Only the first maintenance in a pause starts an interval again, and a line of a log none.
  const often = { ...DEFAULTS, schedule: "every 7 days", maintenance: NIGHTLY };
  away = pause(often, newJob(often, at("2026-01-04T01:00Z")), "Sam", at("2026-01-04T01:30Z"));
  assert.equal(resume(often, away, at("2026-01-09T12:00Z")).due, at("2026-01-11T04:00Z"));
  away = pause(half, newJob(half, at("2026-01-04T01:00Z")), "Sam", at("2026-01-04T01:30Z"));
  away = onPing(half, away, { state: "log" }, at("2026-01-04T05:00Z"));
  assert.equal(resume(half, away, at("2026-01-04T06:00Z")).due, at("2026-01-04T16:00Z"));
  // One miss just before a later maintenance is one.
  const once = play(
    { schedule: "every 21 hours", grace: 7200, failures: 2, maintenance: NIGHTLY },
    [["2026-01-04T01:00Z", "ok"]],
    "2026-01-06T12:00Z",
    "2026-01-04T01:00Z",
  );
  assert.deepEqual(once.seen, ["04T01:00 ok", "06T00:00 late"]);

  // The work stopped one run, and the next went well during it.
  const again = play(
    { limit: 3600, maintenance: NIGHTLY },
    [
      ["2026-01-04T01:50Z", "run", "a"],
      ["2026-01-04T03:00Z", "run", "b"],
      ["2026-01-04T03:10Z", "ok", "b"],
    ],
    "2026-01-04T06:00Z",
  );
  assert.deepEqual(again.seen, ["04T03:10 ok"]);
  // A run that started just before its slot has met it.
  const early = { ...DEFAULTS, schedule: "0 5 * * *" };
  const met = onPing(early, newJob(early, 0), { state: "run" }, at("2026-01-04T04:59:40Z"));
  assert.equal(restart(early, met, at("2026-01-04T04:59:50Z")).due, at("2026-01-05T05:00Z"));
  // An order that was sent during work that ended early is neither counted nor sent again.
  const excused = { state: "fail", isCheck: true, isExcused: true } as const;
  const sent = onPing(slow, newJob(slow, 0), excused, at("2026-01-04T05:00Z"));
  assert.deepEqual([sent.status, sent.due], ["new", at("2026-01-04T08:00Z")]);

  // The end of the last run, or a line of a log, doesn't.
  const finish = onPing(
    early,
    { ...met, met: at("2026-01-04T00:05Z") },
    { state: "ok" },
    at("2026-01-04T04:59:30Z"),
  );
  assert.equal(restart(early, finish, at("2026-01-04T04:59:40Z")).due, at("2026-01-04T05:00Z"));
  // Two that overlap were entered after a slot that the first covers.
  const covered = { ...early, schedule: "30 2 * * *", grace: 7200 };
  const overlap = "2026-01-04T02:00 for 2 hours; 2026-01-04T03:00 for 2 hours";
  const later = { ...covered, maintenance: overlap };
  slot = onTick(later, newJob(covered, at("2026-01-04T01:00Z")), at("2026-01-04T03:30Z"));
  assert.deepEqual([slot.owed, slot.due], [undefined, at("2026-01-05T02:30Z")]);
  // The clock was ahead when it pinged last.
  const ahead = { ...newJob(slow, 0), met: at("2026-01-25T00:00Z") };
  assert.equal(restart(slow, ahead, at("2026-01-04T05:00Z")).due, at("2026-01-04T08:00Z"));

  const missed = (minute: string) =>
    play(
      { schedule: "every 24 hours", maintenance: weekly },
      [[`2026-01-03T01:${minute}Z`, "ok"]],
      "2026-01-04T05:00Z",
      `2026-01-03T01:${minute}Z`,
    ).seen.slice(1);
  assert.deepEqual(missed("57"), ["04T04:00 late"]);
  assert.deepEqual(missed("59"), []);
});

test("a check that runs during each maintenance runs again at the end", () => {
  const config = { ...DEFAULTS, schedule: "every 1 day", maintenance: NIGHTLY };
  const start = newJob(config, at("2026-01-04T02:30Z"));
  const ping = { state: "fail", isCheck: true, isRepeatable: true } as const;
  const during = onPing(config, start, ping, at("2026-01-04T02:30Z"));
  assert.deepEqual([during.status, during.due], ["new", at("2026-01-04T04:00Z")]);
  const after = onPing(config, during, ping, at("2026-01-04T04:00Z"));
  assert.deepEqual([after.status, after.due], ["failing", at("2026-01-05T04:00Z")]);
  const order = onPing(config, start, { ...ping, isRepeatable: false }, at("2026-01-04T02:30Z"));
  assert.equal(order.due, at("2026-01-05T02:30Z"));
});

test("an earlier end and an outage of Hoofbeat's find nothing that was missed", () => {
  const start = at("2026-01-04T01:00Z");
  for (const schedule of ["30 2 * * *", "every 10 minutes"]) {
    const config = { ...DEFAULTS, schedule, limit: 60 };
    const planned = { ...config, maintenance: "2026-01-04T02:00 for 4 hours" };
    let state = onPing(planned, newJob(planned, start), { state: "ok" }, at("2026-01-04T01:55Z"));
    state = onTick(planned, state, at("2026-01-04T02:01Z"));
    state = onPing(planned, state, { state: "run", run: "a" }, at("2026-01-04T02:30Z"));
    state = onTick(planned, state, at("2026-01-04T03:29Z"));
    const [now, down] = [at("2026-01-04T03:30Z"), at("2026-01-04T06:04Z")];
    assert.equal(onTick(config, state, now).status, "ok", schedule);
    const back = onOutage(planned, state, at("2026-01-04T05:50Z"), down);
    assert.equal(onTick(planned, back, down).status, "ok", schedule);
  }
});

test("a job is quiet during its maintenance, and the status page says so", async (t) => {
  const { store, api, until, status, sent, time } = await start(t);
  const job = { name: "export", schedule: "every 10 minutes", grace: 60 };
  const maintenance = "0 2 * * 0 for 2 hours";
  const [refused, { error }] = await api("PUT", "/jobs", { ...job, maintenance: "tonight" });
  assert.equal(refused, 400);
  assert.match(error, /"tonight" is not a time for maintenance/);
  assert.equal((await api("PUT", "/jobs", { ...job, maintenance, public: "Export" }))[0], 201);
  const ping = (state: "ok" | "fail") =>
    store.write(() => store.ping(1, { job: "export", env: "production", state }, time.now));
  const now = () => store.jobs()[0]?.state.status;

  await until("2026-01-04T00:05Z");
  const words = /Planned maintenance from 4 Jan, 02:00 UTC until 4 Jan, 04:00 UTC\./;
  assert.match(await status(), words);
  assert.match(await status(), />Working</);
  for (
    ;
    time.now < at("2026-01-04T02:00Z");
    await until(new Date(time.now + 600_000).toISOString())
  )
    await ping("ok");
  await ping("fail");
  assert.match(await status(), />Maintenance</);
  assert.match(await status(), words);
  await until("2026-01-04T04:05Z");
  assert.deepEqual([now(), sent], ["ok", []]);
  assert.match(await status(), />Working</);
  // It is over at once when the setting is changed.
  await api("PUT", "/jobs", { name: "export", maintenance: "0 4 * * * for 5 hours" });
  await ping("fail");
  assert.equal(now(), "ok");
  await api("PUT", "/jobs", { name: "export", maintenance: null });
  await ping("fail");
  assert.equal(now(), "failing");
});

test("another schedule and a clock that was ahead don't undo a maintenance", async (t) => {
  const { store, api, until } = await start(t);
  const job = { name: "export", schedule: "every 1 hour", grace: 60 };
  await api("PUT", "/jobs", { ...job, maintenance: "0 2 * * 0 for 2 hours" });
  const state = () => store.jobs()[0]?.state;
  await until("2026-01-04T01:30Z");
  await store.write(() =>
    store.ping(1, { job: "export", env: "production", state: "ok" }, at("2026-01-04T01:30Z")),
  );
  await store.write(() => store.tick(at("2026-01-25T03:00Z")));
  await store.write(() => store.tick(at("2026-01-04T01:30:30Z")));
  assert.equal(state()?.due, at("2026-01-04T02:30:30Z"));
  await until("2026-01-04T03:00Z");
  assert.equal(state()?.due, at("2026-01-04T05:00Z"));
  await api("PUT", "/jobs", { name: "export", schedule: "every 10 minutes" });
  await until("2026-01-04T03:10Z");
  assert.deepEqual([state()?.status, state()?.due], ["ok", at("2026-01-04T04:10Z")]);
  // A clock that goes back leaves a paused job alone.
  await api("POST", "/jobs/1/pause");
  await store.write(() => store.tick(at("2026-01-04T03:05Z")));
  assert.equal(state()?.due, null);
  await api("POST", "/jobs/1/resume");
  await until("2026-01-04T03:12Z");
  assert.equal(state()?.due, at("2026-01-04T04:10Z"));
  // More for later doesn't cut this one short.
  const more = "0 2 * * 0 for 2 hours; 2026-01-31T22:00 for 90 minutes";
  const moved = state()?.moved;
  await api("PUT", "/jobs", { name: "export", maintenance: more });
  assert.deepEqual([state()?.due, state()?.moved], [at("2026-01-04T04:10Z"), moved]);
  // The work is done while it is paused, but the job doesn't come back.
  await api("POST", "/jobs/1/pause");
  await api("PUT", "/jobs", { name: "export", maintenance: null });
  await api("POST", "/jobs/1/resume");
  await until("2026-01-04T03:22Z");
  assert.equal(state()?.status, "new");
  await until("2026-01-04T03:25Z");
  assert.equal(state()?.status, "late");
});

test("a miss before a maintenance is told, also when the clock steps back in it", async (t) => {
  const { store, api, until } = await start(t);
  const maintenance = "0 2 * * 0 for 2 hours";
  await api("PUT", "/jobs", { name: "export", schedule: "58 1 * * *", maintenance });
  const state = () => store.jobs()[0]?.state;
  await until("2026-01-04T03:00Z");
  assert.equal(state()?.owed, at("2026-01-04T01:58Z"));
  await store.write(() => store.tick(at("2026-01-04T02:59:00Z")));
  await until("2026-01-04T04:01Z");
  assert.equal(state()?.status, "late");
  assert.match(state()?.reason ?? "", /^Expected a run at 4 Jan, 01:58 UTC/);
});

test("another end changes only a job that this maintenance moved, and another schedule forgets", async (t) => {
  const { store, api, until, time } = await start(t);
  const maintenance = "0 2 * * * for 2 hours";
  await api("PUT", "/jobs", { name: "report", schedule: "every 30 days", maintenance });
  await until("2026-01-05T02:30Z");
  const due = at("2026-02-03T04:00Z");
  assert.equal(store.jobs()[0]?.state.due, due);
  await api("PUT", "/jobs", { name: "report", maintenance: null });
  assert.equal(store.jobs()[0]?.state.due, due);

  await api("PUT", "/jobs", {
    name: "report",
    schedule: "20 2 * * *",
    maintenance: "22 2 * * * for 1 hour",
  });
  const ping = (state: "run" | "ok", schedule?: string) =>
    store.write(() =>
      store.ping(
        1,
        { job: "report", env: "production", state, ...(schedule && { config: { schedule } }) },
        time.now,
      ),
    );
  await until("2026-01-06T02:00Z");
  await ping("run");
  await until("2026-01-06T02:40Z");
  assert.equal(store.jobs()[0]?.state.owed, at("2026-01-06T02:20Z"));
  await ping("ok", "0 5 * * *");
  assert.equal(store.jobs()[0]?.state.owed, undefined);
});

test("one that ends early still starts an interval again only once", async (t) => {
  const { store, api, until } = await start(t);
  const put = (maintenance: string | null) =>
    api("PUT", "/jobs", { name: "export", schedule: "every 24 hours", maintenance });
  await put("0 2 * * * for 2 hours");
  await until("2026-01-04T03:00Z");
  await put(null);
  assert.equal(store.jobs()[0]?.state.due, at("2026-01-05T03:00Z"));
  await put("2026-01-05T02:00 for 2 hours");
  await until("2026-01-05T04:06Z");
  assert.equal(store.jobs()[0]?.state.status, "late");
});

test("a dead job is late after the second maintenance, also when that ends early", async (t) => {
  const { store, api, until, time } = await start(t);
  const put = (maintenance: string | null) =>
    api("PUT", "/jobs", { name: "export", schedule: "every 24 hours", maintenance });
  await put("0 2 * * * for 2 hours");
  await store.write(() =>
    store.ping(1, { job: "export", env: "production", state: "ok" }, time.now),
  );
  await until("2026-01-05T03:00Z");
  assert.equal(store.jobs()[0]?.state.due, at("2026-01-05T04:00Z"));
  await put(null);
  await until("2026-01-05T03:06Z");
  assert.equal(store.jobs()[0]?.state.status, "late");
});

test("a check that failed during a maintenance runs again when that ends early", async (t) => {
  const { store, api, until, time } = await start(t);
  const check = { name: "home", url: "https://home.example/", schedule: "every 1 day" };
  const [made, { error }] = await api("PUT", "/checks", { ...check, maintenance: NIGHTLY });
  assert.equal(made, 201, error);
  await until("2026-01-04T02:30Z");
  const ping = { job: "home", env: "production", state: "fail" } as const;
  await store.write(() => store.ping(1, { ...ping, isCheck: true, isRepeatable: true }, time.now));
  assert.equal(store.jobs()[0]?.state.due, at("2026-01-04T04:00Z"));
  await api("PUT", "/checks", { name: "home", maintenance: null });
  assert.equal(store.jobs()[0]?.state.due, time.now);
});

test("a maintenance that grew, was entered late or was missed can end early", async (t) => {
  const { store, api, until, time } = await start(t);
  const put = (body: object) => api("PUT", "/jobs", { name: "export", ...body });
  const state = () => store.jobs()[0]?.state;
  await put({ schedule: "0 5 * * *", limit: 3600, maintenance: "2026-01-04T02:00 for 4 hours" });
  await until("2026-01-04T03:00Z");
  await put({ maintenance: "2026-01-04T02:00 for 6 hours" });
  await until("2026-01-04T04:00Z");
  await put({ maintenance: null });
  assert.equal(state()?.due, at("2026-01-04T05:00Z"));

  await until("2026-01-04T04:10Z");
  await store.write(() =>
    store.ping(1, { job: "export", env: "production", state: "run", run: "a" }, time.now),
  );
  await put({ maintenance: "2026-01-04T04:00 for 30 minutes" });
  await until("2026-01-04T04:35Z");
  await put({ maintenance: "2026-02-04T04:00 for 30 minutes", schedule: "0 9 * * *" });
  await until("2026-01-04T06:00Z");
  assert.equal(state()?.status, "new");

  // Hoofbeat was down when it began.
  await put({ schedule: "55 * * * *", maintenance: "2026-01-04T06:30 for 6 hours" });
  await until("2026-01-04T06:20Z");
  time.now = at("2026-01-04T07:05Z");
  await until("2026-01-04T07:30Z");
  assert.equal(state()?.due, at("2026-01-04T12:55Z"));
  await put({ maintenance: null });
  assert.equal(state()?.due, at("2026-01-04T07:55Z"));
});

test("planning work keeps the tools of an MCP server to compare with after it", async (t) => {
  const { store, api } = await start(t);
  const check = { name: "agents", url: "https://mcp.example/", kind: "mcp" };
  const [made, { error }] = await api("PUT", "/checks", check);
  assert.equal(made, 201, error);
  const tools = () => store.rows("SELECT tools FROM check_state")[0]?.["tools"];
  await store.write(() => store.run("UPDATE check_state SET tools = ?", '[["find","1"]]'));
  const due = store.jobs()[0]?.state.due;
  await api("PUT", "/checks", { ...check, maintenance: "0 2 * * 0 for 2 hours" });
  assert.equal(store.jobs()[0]?.state.due, due, "it could send an order again");
  assert.equal(tools(), '[["find","1"]]');
  await api("PUT", "/checks", { ...check, url: "https://other.example/" });
  assert.notEqual(tools(), '[["find","1"]]');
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
