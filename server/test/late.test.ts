import assert from "node:assert/strict";
import { test } from "node:test";
import { firstMoment, hear, type Moment } from "../src/late.ts";
import { DEFAULTS, onTick, type JobConfig, type PingInput } from "../src/rules.ts";

type Sent = [made: number, state: PingInput["state"], run?: string, arrived?: number];

/** Sends pings at their time or later, with a tick each second, and returns how the job is then. */
function play(config: Partial<JobConfig>, sent: Sent[], end: number) {
  let past: Moment[] = [firstMoment({ ...DEFAULTS, ...config }, 1)];
  for (let now = 1000; now <= end; now += 1000) {
    const last = past.at(-1)!;
    const state = onTick(last.config, last.state, now);
    if (state !== last.state) past = [...past, { at: now, config: last.config, state }];
    for (const [made, kind, run, arrived = made] of sent)
      if (arrived * 1000 === now)
        past = hear(past, { state: kind, ...(run && { run }) }, now, made * 1000).moments;
  }
  const { status, runs, last, bad, due } = past.at(-1)!.state;
  return { status, bad, due, open: runs.map(({ id }) => id), last };
}

test("a late report has the same result as one in time", () => {
  const hour = { schedule: "every 60 seconds", grace: 10 };
  const cases: [string, Partial<JobConfig>, Sent[]][] = [
    ["an older success", {}, [[5, "ok", "a", 20], [10, "fail", "b"]]], // prettier-ignore
    ["an older failure", {}, [[5, "fail", "a", 20], [10, "ok", "b"]]], // prettier-ignore
    ["two failures", { failures: 2 }, [[5, "fail", "a", 20], [10, "fail", "b"]]], // prettier-ignore
    ["a start after its end", {}, [[5, "run", "a", 30], [9, "ok", "a", 20], [10, "ok", "b"]]], // prettier-ignore
    ["starts without an ID", {}, [[5, "run", "", 30], [7, "ok", "", 29], [10, "run", "", 28]]], // prettier-ignore
    ["one ID for two runs", {}, [[5, "run", "a"], [9, "fail", "a", 30], [12, "run", "a"]]], // prettier-ignore
    ["another run took too long", { limit: 20 }, [[2, "run", "b"], [5, "run", "a"], [19, "ok", "a", 30]]], // prettier-ignore
    ["a missed slot", hour, [[20, "ok", "a"], [70, "ok", "b", 95]]], // prettier-ignore
  ];
  for (const [name, config, sent] of cases) {
    const inTime = sent.map(([made, state, run = ""]): Sent => [made, state, run]);
    assert.deepEqual(play(config, sent, 100_000), play(config, inTime, 100_000), name);
  }
});

test("a report from before Hoofbeat started doesn't overrule what is newer", () => {
  const nightly = { ...DEFAULTS, schedule: "0 2 * * *" };
  const first = firstMoment(nightly, 1);
  const failed = hear([first], { state: "fail", run: "b" }, 50_000).moments.at(-1)!;
  let past: Moment[] = [{ ...failed, at: 0 }];
  for (const [run, made] of [
    ["a", 40_000],
    ["c", 45_000],
    ["e", 35_000],
  ] as const)
    // prettier-ignore
    past = hear(past, { state: "ok", run }, 70_000, made).moments;
  assert.equal(past.at(-1)?.state.status, "failing");
  // Its new schedule counts at once.
  const often = { state: "run", run: "d", config: { schedule: "every 5 minutes" } } as const;
  past = hear(past, often, 80_000, 60_000).moments;
  assert.equal(past.at(-1)?.state.due, 360_000);
});

test("a start that came in time is never late afterwards", () => {
  const minutely = { ...DEFAULTS, schedule: "every 60 seconds", grace: 10 };
  let past = [firstMoment(minutely, 1)];
  past = hear(past, { state: "run", run: "a" }, 5000).moments;
  past = hear(past, { state: "run", run: "b" }, 75_500).moments; // Due at 65, with 10 more.
  past = hear(past, { state: "ok", run: "a" }, 80_000, 60_200).moments;
  assert.notEqual(past.at(-1)?.state.status, "late");
});

test("a late end doesn't close an alert that is newer, about a run that didn't start", () => {
  const hourly = { ...DEFAULTS, schedule: "every 60 seconds", grace: 10 };
  const { state } = hear([firstMoment(hourly, 1)], { state: "run", run: "a" }, 5000).moments[1]!;
  const known = onTick(hourly, state, 80_000);
  assert.equal(known.status, "late");
  const past = [{ at: 0, config: hourly, state: known }];
  const after = hear(past, { state: "ok", run: "a" }, 81_000, 78_000).moments.at(-1)!.state;
  assert.deepEqual([after.status, after.runs], ["late", []]);
  // One whose start was lost, and that ended after the slot, is the run that was missing.
  const missing = hear(past, { state: "ok", run: "b" }, 81_000, 78_000).moments.at(-1)!.state;
  assert.equal(missing.status, "ok");
});

test("a late end stays with the attempt that was running then", () => {
  const first = firstMoment(DEFAULTS, 1);
  let past = hear([first], { state: "run", run: "today" }, 10_000).moments;
  past = hear(past, { state: "run", run: "today" }, 70_000).moments;
  const { mine } = hear(past, { state: "fail", run: "today" }, 71_500, 69_000);
  assert.equal(mine.timed.duration, 59);
  // Without one, the start was only slow to arrive.
  past = hear([first], { state: "run", run: "today" }, 70_000).moments;
  past = hear(past, { state: "ok", run: "today" }, 71_500, 69_000).moments;
  assert.deepEqual(past.at(-1)?.state.runs, []);
  // Also without an ID.
  for (const [made, open] of [
    [68_900, 0],
    [69_900, 1],
  ] as const) {
    // prettier-ignore
    past = hear([first], { state: "run", made }, 70_000).moments;
    past = hear(past, { state: "ok" }, 71_500, 69_000).moments;
    assert.equal(past.at(-1)?.state.runs.length, open);
  }
  // Also when its clock was set forward meanwhile.
  past = hear([first], { state: "run", run: "x" }, 70_000).moments;
  past = hear(past, { state: "ok", run: "x" }, 80_000, 20_000).moments;
  assert.deepEqual(past.at(-1)?.state.runs, []);
  // Also when only that start is known.
  const [known] = hear([first], { state: "run", run: "x" }, 70_000).moments.slice(-1);
  const end = hear([{ ...known!, at: 0 }], { state: "ok", run: "x" }, 71_500, 69_000);
  assert.equal(end.mine.timed.duration, 0);
  // An end without an ID isn't the end of a run that started later.
  const { state } = hear([{ ...known!, at: 0 }], { state: "ok" }, 71_500, 65_000).moments.at(-1)!;
  assert.deepEqual(state.runs, known!.state.runs);
});

test("a late end says nothing about a run whose own end may still come", () => {
  const config = { ...DEFAULTS, limit: 60 };
  let past = hear([firstMoment(config, 1)], { state: "run", run: "a" }, 5000).moments;
  past = hear(past, { state: "run", run: "b" }, 6000).moments;
  const known = [{ ...past.at(-1)!, at: 0 }];
  const { state } = hear(known, { state: "ok", run: "a" }, 69_000, 62_000, false).moments.at(-1)!;
  assert.deepEqual([state.status, state.runs.length], ["ok", 1]);
});

test("a late failure from before somebody resumed the job doesn't break it", () => {
  const state = { ...firstMoment(DEFAULTS, 1).state, since: 50_000 };
  const past = [{ at: 0, config: DEFAULTS, state, edited: 50_000, resumed: 50_000 }];
  const ping = { state: "fail", run: "a", config: { grace: 7 } } as const;
  const after = (made: number) => hear(past, ping, 60_000, made).moments.at(-1)!;
  assert.deepEqual(
    [after(40_000).state.status, after(40_000).config.grace],
    ["new", DEFAULTS.grace],
  );
  past[0]!.resumed = 0; // Only its settings were changed.
  assert.deepEqual(
    [after(40_000).state.status, after(40_000).config.grace],
    ["failing", DEFAULTS.grace],
  );
  assert.deepEqual([after(55_000).state.status, after(55_000).config.grace], ["failing", 7]);
});

test("what a tick has found isn't taken back for a moment", () => {
  const minutely = { ...DEFAULTS, schedule: "every 60 seconds", grace: 10 };
  const past = hear([firstMoment(minutely, 1)], { state: "run", run: "a" }, 5500).moments;
  const last = past.at(-1)!;
  const known = {
    ...last,
    ping: undefined,
    at: 75_900,
    state: onTick(minutely, last.state, 75_900),
  };
  assert.equal(known.state.status, "late");
  const { moments } = hear([...past, known], { state: "log" }, 75_950, 60_000);
  assert.equal(moments.at(-1)?.state.status, "late");
});
