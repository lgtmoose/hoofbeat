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
  const known = play({}, [[50, "fail", "b"]], 60_000);
  assert.equal(known.status, "failing");
  const failed = hear([firstMoment(DEFAULTS, 1)], { state: "fail", run: "b" }, 50_000).moments.at(
    -1,
  )!;
  const { moments } = hear([{ ...failed, at: 0 }], { state: "ok", run: "a" }, 70_000, 40_000);
  assert.equal(moments.at(-1)?.state.status, "failing");
});
