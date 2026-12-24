import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULTS,
  newJob,
  onOutage,
  onPing,
  onTick,
  pause,
  resume,
  wake,
  type JobConfig,
  type JobState,
  type PingInput,
} from "../src/rules.ts";

const at = (iso: string) => Date.parse(iso);
const MINUTE = 60_000;

/** Plays pings against the clock, checking the job every 10 seconds in between. */
function play(
  config: Partial<JobConfig>,
  start: string,
  pings: [string, PingInput["state"], Partial<PingInput>?][],
  end: string,
) {
  const full = { ...DEFAULTS, ...config };
  let state = newJob(full, at(start));
  const seen: string[] = [];
  const next = (after: JobState, now: number) => {
    if (after.status !== state.status)
      seen.push(`${new Date(now).toISOString().slice(5, 16)} ${after.status}`);
    state = after;
  };
  let now = at(start);
  for (const [time, kind, more] of [...pings, [end, "log"] as (typeof pings)[0]]) {
    for (; now < at(time); now += 10_000) next(onTick(full, state, now), now);
    if (time !== end) next(onPing(full, state, { state: kind, ...more }, at(time)), at(time));
  }
  return { state, seen };
}

test("a job that runs on time stays ok", () => {
  const { seen } = play(
    { schedule: "0 * * * *" },
    "2026-01-05T00:30Z",
    [
      ["2026-01-05T01:00Z", "run"],
      ["2026-01-05T01:10Z", "ok"],
      ["2026-01-05T02:01Z", "run"],
      ["2026-01-05T02:09Z", "ok"],
    ],
    "2026-01-05T03:04Z",
  );
  assert.deepEqual(seen, ["01-05T01:10 ok"]);
});

test("a run that never starts is late, with the reason in one sentence, then recovers", () => {
  const { state, seen } = play(
    { schedule: "0 2 * * *", grace: 600 },
    "2026-01-04T12:00Z",
    [["2026-01-05T02:00Z", "ok"]],
    "2026-01-06T02:15Z",
  );
  assert.deepEqual(seen, ["01-05T02:00 ok", "01-06T02:10 late"]);
  assert.equal(
    state.reason,
    "Expected a run at 6 Jan, 02:00 UTC (0 2 * * *), and none started within 10 minutes. Last good run: 5 Jan, 02:00 UTC.",
  );
  const back = onPing(
    { ...DEFAULTS, schedule: "0 2 * * *" },
    state,
    { state: "ok" },
    at("2026-01-06T03:00Z"),
  );
  assert.equal(back.status, "ok");
  assert.match(back.reason, /^Recovered after/);
});

test("a run that takes too long fails, and a later finish recovers it", () => {
  const { seen } = play(
    { limit: 1800 },
    "2026-01-05T00:00Z",
    [
      ["2026-01-05T01:00Z", "run", { run: "a" }],
      ["2026-01-05T02:00Z", "ok", { run: "a" }],
    ],
    "2026-01-05T03:00Z",
  );
  assert.deepEqual(seen, ["01-05T01:30 failing", "01-05T02:00 ok"]);
});

test("a run that crashed without a word is found when the next one starts", () => {
  const { state } = play(
    { schedule: "0 * * * *" },
    "2026-01-05T00:30Z",
    [
      ["2026-01-05T01:00Z", "run"],
      ["2026-01-05T02:00Z", "run"],
    ],
    "2026-01-05T02:01Z",
  );
  assert.equal(state.status, "failing");
  assert.match(state.reason, /never finished/);
});

test("runs that overlap are told apart by their ID", () => {
  const { seen, state } = play(
    { schedule: "0 * * * *" },
    "2026-01-05T00:30Z",
    [
      ["2026-01-05T01:00Z", "run", { run: "a" }],
      ["2026-01-05T02:00Z", "run", { run: "b" }],
      ["2026-01-05T02:20Z", "ok", { run: "a" }],
      ["2026-01-05T02:30Z", "ok", { run: "b" }],
    ],
    "2026-01-05T03:04Z",
  );
  assert.deepEqual(seen, ["01-05T02:20 ok"]);
  assert.deepEqual(state.runs, []);
});

test("finishing a long run does not count as starting the next one", () => {
  const { seen } = play(
    { schedule: "0 * * * *" },
    "2026-01-05T00:30Z",
    [
      ["2026-01-05T01:00Z", "run"],
      ["2026-01-05T02:03Z", "ok"],
    ],
    "2026-01-05T02:10Z",
  );
  assert.deepEqual(seen, ["01-05T02:03 ok", "01-05T02:05 late"]);
});

test("a clock that runs a few seconds fast does not cause a false alarm", () => {
  const { seen } = play(
    { schedule: "0 * * * *" },
    "2026-01-05T00:30Z",
    [
      ["2026-01-05T00:59:40Z", "ok"],
      ["2026-01-05T01:59:40Z", "ok"],
    ],
    "2026-01-05T02:50Z",
  );
  assert.deepEqual(seen, ["01-05T00:59 ok"]);
});

test("daily jobs survive both clock changes", () => {
  for (const [schedule, day, utc] of [
    ["30 2 * * *", "2026-03-08", ["07T07:30", "08T07:00", "09T06:30", "10T06:30"]],
    ["30 1 * * *", "2026-11-01", ["01T05:30", "02T06:30", "03T06:30"]],
  ] as const) {
    const month = day.slice(0, 8);
    const { seen } = play(
      { schedule, timezone: "America/New_York" },
      `${month}${utc[0].slice(0, 2)}T00:00Z`,
      utc.map((time) => [`${month}${time}Z`, "ok"]),
      `${month}${utc.at(-1)?.slice(0, 2)}T20:00Z`,
    );
    assert.equal(seen.length, 1, seen.join());
  }
});

test("an interval counts from the last sign of life", () => {
  const { seen } = play(
    { schedule: "every 5 minutes", grace: 60 },
    "2026-01-05T00:00Z",
    [
      ["2026-01-05T00:03Z", "ok"],
      ["2026-01-05T00:08Z", "ok"],
    ],
    "2026-01-05T00:20Z",
  );
  assert.deepEqual(seen, ["01-05T00:03 ok", "01-05T00:14 late"]);
});

test("thresholds: two failures to alert, two good runs to recover", () => {
  const { seen } = play(
    { failures: 2, recoveries: 2 },
    "2026-01-05T00:00Z",
    [
      ["2026-01-05T01:00Z", "ok"],
      ["2026-01-05T02:00Z", "fail"],
      ["2026-01-05T03:00Z", "ok"],
      ["2026-01-05T04:00Z", "fail"],
      ["2026-01-05T05:00Z", "fail"],
      ["2026-01-05T06:00Z", "ok"],
      ["2026-01-05T07:00Z", "ok"],
    ],
    "2026-01-05T08:00Z",
  );
  assert.deepEqual(seen, ["01-05T01:00 ok", "01-05T05:00 failing", "01-05T07:00 ok"]);
});

test("a ping that arrives twice counts once", () => {
  const { state } = play(
    { failures: 2 },
    "2026-01-05T00:00Z",
    [
      ["2026-01-05T01:00Z", "run", { run: "a" }],
      ["2026-01-05T01:00Z", "run", { run: "a" }],
      ["2026-01-05T01:01Z", "fail", { run: "a" }],
      ["2026-01-05T01:01Z", "fail", { run: "a" }],
      ["2026-01-05T01:01Z", "run", { run: "a" }],
    ],
    "2026-01-05T01:02Z",
  );
  assert.equal(state.bad, 1);
  assert.deepEqual(state.runs, []);
});

test("Hoofbeat's own outage alerts on nothing it could not have seen", () => {
  const config = { ...DEFAULTS, schedule: "0 * * * *", limit: 600 };
  const { state } = play(
    config,
    "2026-01-05T00:30Z",
    [
      ["2026-01-05T01:00Z", "ok"],
      ["2026-01-05T01:50Z", "run", { run: "long" }],
    ],
    "2026-01-05T01:55Z",
  );
  const back = at("2026-01-05T04:20Z");
  const after = onTick(config, onOutage(config, state, at("2026-01-05T01:55Z"), back), back);
  assert.equal(after.status, "ok");
  assert.deepEqual(after.runs, []);
  assert.equal(after.due, at("2026-01-05T05:00Z"));
  assert.equal(onTick(config, after, at("2026-01-05T05:00Z") + 6 * MINUTE).status, "late");
});

test("a second run with the same ID counts", () => {
  const { state } = play(
    {},
    "2026-01-05T00:00Z",
    [
      ["2026-01-05T01:00Z", "run", { run: "monday" }],
      ["2026-01-05T01:01Z", "ok", { run: "monday" }],
      ["2026-01-05T02:00Z", "run", { run: "monday" }],
      ["2026-01-05T02:01Z", "fail", { run: "monday" }],
    ],
    "2026-01-05T02:02Z",
  );
  assert.equal(state.status, "failing");
  assert.deepEqual(state.runs, []);
});

test("results count when a script sends only those, all with one ID", () => {
  const { state } = play(
    { failures: 3 },
    "2026-01-05T00:00Z",
    [
      ["2026-01-05T01:00Z", "fail", { run: "monday" }],
      ["2026-01-05T02:00Z", "fail", { run: "monday" }],
      ["2026-01-05T03:00Z", "fail", { run: "monday" }],
    ],
    "2026-01-05T03:01Z",
  );
  assert.equal(state.status, "failing");
});

test("a pause that ends just after a run started early for its slot expects the next one", () => {
  const config = { ...DEFAULTS, schedule: "0 * * * *" };
  const start = at("2026-01-05T01:00:00Z");
  const until = at("2026-01-05T01:59:59Z");
  const paused = pause(config, newJob(config, start), "Sam", start, until);
  assert.equal(paused.reason, "Paused by Sam until 5 Jan, 01:59 UTC.");
  const ran = onPing(config, paused, { state: "ok" }, until - 1000);
  assert.equal(ran.status, "paused");
  assert.equal(wake(config, ran, until - 1), ran);
  assert.equal(wake(config, ran, until).due, at("2026-01-05T03:00:00Z"));
  // An older ping says nothing about the next slot.
  const older = resume(config, onPing(config, paused, { state: "ok" }, start), until);
  assert.equal(older.due, at("2026-01-05T02:00:00Z"));
  // Paused again without a time, it stays so.
  assert.equal(wake(config, pause(config, paused, "Sam", start), until).status, "paused");
});

test("a pause until the next slot expects the run of that slot", () => {
  const config = { ...DEFAULTS, schedule: "0 2 * * *" };
  const start = at("2026-01-05T01:00:00Z");
  const until = at("2026-01-05T02:00:00Z");
  const tomorrow = at("2026-01-06T02:00:00Z");
  const paused = pause(config, newJob(config, start), "Sam", start, until);
  const woken = wake(config, paused, until + 900);
  assert.equal(woken.due, until);
  assert.equal(onTick(config, woken, until + 301_000).status, "late");
  assert.equal(onPing(config, paused, { state: "ok" }, until + 5000).due, tomorrow);
  // It came a little early, so it is not missing.
  const early = onPing(config, paused, { state: "ok" }, until - 5000);
  assert.equal(wake(config, early, until).due, tomorrow);
  // Hoofbeat was down when the pause ended, and can't know.
  const up = until + 60 * MINUTE;
  const back = onOutage(config, wake(config, paused, up), until - MINUTE, up);
  assert.equal(back.due, tomorrow);
  assert.equal(onTick(config, back, up).status, "new");
});

test("a job with an interval that is paused every day is still late when it stops", () => {
  const config = { ...DEFAULTS, schedule: "every 1 day" };
  const HOUR = 60 * MINUTE;
  let state = onPing(config, newJob(config, 0), { state: "ok" }, 12 * HOUR);
  /** Paused for an hour, every 6 hours. */
  const run = (from: number, to: number) => {
    for (let now = from; now < to; now += MINUTE) {
      state = onTick(config, wake(config, state, now), now);
      if (now % (6 * HOUR) === 0 && state.status !== "late")
        state = pause(config, state, "Sam", now, now + HOUR);
    }
  };
  run(13 * HOUR, 36 * HOUR);
  assert.equal(state.due, 36 * HOUR, "a day after its last run");
  // It was due in a pause, so it gets a whole day from the end of that one, and no more.
  run(36 * HOUR, 60 * HOUR);
  assert.deepEqual([state.status, state.due], ["new", 61 * HOUR]);
  // That is also when the pause of the next day ends.
  run(60 * HOUR, 62 * HOUR);
  assert.equal(state.status, "late");
  // A run during a pause moves it, and another schedule starts over.
  const paused = pause(config, newJob(config, 0), "Sam", HOUR);
  const ran = onPing(config, paused, { state: "ok" }, 2 * HOUR);
  assert.equal(resume(config, ran, 3 * HOUR).due, 26 * HOUR);
});

test("a pause keeps the history of a job, and forgets how it was judged", () => {
  const failed = onPing(DEFAULTS, newJob(DEFAULTS, 0), { state: "fail", run: "a" }, MINUTE);
  const paused = pause(DEFAULTS, failed, "Sam", 2 * MINUTE, 10 * MINUTE);
  const good = onPing(DEFAULTS, paused, { state: "ok", run: "b" }, 5 * MINUTE);
  const last = 10 * MINUTE - 5000;
  const bad = onPing(DEFAULTS, good, { state: "fail", run: "c" }, last);
  assert.deepEqual(
    [bad.status, bad.reason, bad.since, bad.due, bad.until],
    ["paused", paused.reason, paused.since, null, paused.until],
  );
  const now = 10 * MINUTE;
  assert.deepEqual(wake(DEFAULTS, bad, now), {
    ...newJob(DEFAULTS, now),
    lastGood: 5 * MINUTE,
    lastPing: last,
    done: { id: "c", state: "fail", at: last },
  });
  // The same ping again, just after the pause.
  assert.equal(onPing(DEFAULTS, bad, { state: "fail", run: "c" }, now + 5000).status, "new");
  assert.equal(onPing(DEFAULTS, bad, { state: "fail", run: "d" }, now + 5000).status, "failing");
});

test("a failure in the second in which a pause ends counts", () => {
  const until = at("2026-01-05T02:00:00Z");
  const paused = pause(DEFAULTS, newJob(DEFAULTS, until - MINUTE), "Sam", until - MINUTE, until);
  assert.equal(onPing(DEFAULTS, paused, { state: "fail" }, until - 1).status, "paused");
  assert.equal(onPing(DEFAULTS, paused, { state: "fail" }, until + 1).status, "failing");
});

test("a finish or a log around a pause doesn't hide that the next run is missing", () => {
  const config = { ...DEFAULTS, schedule: "0 * * * *" };
  const one = at("2026-01-05T01:00:00Z");
  const two = at("2026-01-05T02:00:00Z");
  const running = onPing(config, newJob(config, one - MINUTE), { state: "run" }, one);
  const stop = (state: JobState, now: number) => pause(config, state, "Sam", now);
  const cases = {
    "finished before the pause": () =>
      stop(onPing(config, running, { state: "ok" }, two - 40_000), two - 30_000),
    "finished during the pause": () =>
      onPing(config, stop(running, two - 90_000), { state: "ok" }, two - 40_000),
    "a log during the pause": () =>
      onPing(config, stop(running, two - 90_000), { state: "log" }, two - 40_000),
  };
  for (const [name, play] of Object.entries(cases)) {
    const resumed = resume(config, play(), two - 20_000);
    assert.equal(resumed.due, two, name);
    assert.equal(onTick(config, resumed, two + 301_000).status, "late", name);
  }
  // Finished after it.
  const resumed = resume(config, stop(running, two - 90_000), two - 60_000);
  const finished = onPing(config, resumed, { state: "ok" }, two - 40_000);
  assert.deepEqual([finished.status, finished.due], ["ok", two]);
  // One that never finishes is no news: it may have been stopped on purpose.
  const next = onPing(config, resumed, { state: "run" }, two);
  assert.deepEqual([next.status, next.runs.length], ["new", 1]);
});
