import assert from "node:assert/strict";
import { test } from "node:test";
import { Cron } from "croner";
import { learnSchedule } from "../src/learn.ts";
import {
  accept,
  broken,
  DEFAULTS,
  isBroken,
  MIN_USUAL,
  newJob,
  onPing,
  onTick,
  parseRules,
  pause,
  resume,
  usualOf,
  type JobState,
  type JobConfig,
} from "../src/rules.ts";

const SECOND = 1000;
const MINUTE = 60_000;
const DAY = 86_400_000;
const begin = Date.parse("2026-02-02T00:00Z"); // A Monday.

/** The starts of a job with a schedule, each a few seconds late, as in real life. */
function starts(schedule: string, days: number, timezone = "UTC", from = begin): number[] {
  const cron = new Cron(schedule, { timezone, paused: true });
  const found: number[] = [];
  let slot = cron.nextRun(new Date(from - 1));
  while (slot && slot.getTime() < from + days * DAY) {
    found.push(slot.getTime() + ((found.length * 7919) % 40) * SECOND);
    slot = cron.nextRun(slot);
  }
  return found;
}
const learn = (given: number[], days: number, timezone = "UTC", from = begin) =>
  learnSchedule(given, { timezone, grace: 300 }, from + days * DAY)?.schedule;

test("a schedule is found again from when the runs started", () => {
  const cases: [string, number, string?][] = [
    ["* * * * *", 1.3],
    ["*/5 * * * *", 6],
    ["3-59/15 * * * *", 5],
    ["20 * * * *", 5],
    ["10 */6 * * *", 5],
    ["10 2-23/8 * * *", 5],
    ["0 3 * * *", 10],
    ["30 2 * * *", 80, "America/New_York"], // The clocks change on 8 March, and 2:30 isn't there.
    ["0 3 * * *", 80, "Europe/Amsterdam"],
    ["45 23 * * 1-5", 20],
    ["0 6 * * 0", 30],
    ["0 4 15 * *", 88],
  ];
  for (const [schedule, days, timezone] of cases)
    assert.equal(learn(starts(schedule, days, timezone), days, timezone), schedule, schedule);
});

test("a run by hand, one that was missed and a clock that is behind don't matter", () => {
  const daily = starts("0 3 * * *", 40);
  assert.equal(learn([...daily, begin + 5.6 * DAY], 40), "0 3 * * *");
  assert.equal(learn(daily.toSpliced(20, 1), 40), "0 3 * * *");
  assert.equal(learn(starts("0 3 * * *", 40).map((time) => time - 5 * SECOND), 40), "0 3 * * *"); // prettier-ignore
});

test("one short pause is fine after some days", () => {
  const often = starts("*/5 * * * *", 7).toSpliced(900, 3);
  assert.equal(learn(often, 7), "*/5 * * * *");
  assert.equal(learn(often.slice(880), 7, "UTC"), undefined, "too soon to say");
});

test("a program that waits between two runs gets an interval", () => {
  const loop = Array.from({ length: 700 }, (_, index) => begin + index * (5 * MINUTE + 900));
  assert.equal(learn(loop, (loop.at(-1)! - begin) / DAY), "every 5 minutes");
  const slow = Array.from({ length: 60 }, (_, index) => begin + index * 121 * MINUTE);
  assert.equal(learn(slow, (slow.at(-1)! - begin) / DAY), "every 121 minutes");
  const hourly = Array.from({ length: 26 }, (_, index) => begin + index * 3605_000);
  assert.equal(learn(hourly, (hourly.at(-1)! - begin) / DAY), "every 1 hours");
});

test("nothing is suggested when the runs don't say enough", () => {
  assert.equal(learn([], 5), undefined);
  assert.equal(learn(starts("0 3 * * *", 5), 5), undefined, "it may not run in the weekend");
  assert.equal(learn(starts("*/5 * * * *", 0.5), 0.5), undefined, "it may not run at night");
  assert.equal(learn(starts("*/5 8-17 * * *", 6), 6), undefined, "it doesn't run at night");
  assert.equal(learn(starts("*/5 8-17 * * *", 6), 5.5), undefined, "also when asked at noon");
  for (const schedule of ["*/5 * * * 1-5", "0 * * * 1-5"])
    assert.equal(learn(starts(schedule, 9.5), 9.5), undefined, "it rests in the weekend");
  assert.equal(learn(starts("*/5 0-3,5-23 * * *", 6), 5.5), undefined, "it rests an hour a night");
  const late = starts("0 3 * * *", 20).map((time, index) => time + (index % 4 ? 0 : 3 * MINUTE));
  assert.equal(learn(late, 20), "0 3 * * *");
  const strict = { timezone: "UTC", grace: 60 };
  assert.equal(learnSchedule(late, strict, begin + 20 * DAY), undefined, "it would alert");
  const early = starts("* * * * *", 2).map((time) => time - (time % MINUTE) - 25 * SECOND);
  const short = learnSchedule(early, { timezone: "UTC", grace: 10 }, begin + 2 * DAY);
  assert.equal(short?.schedule, "every 1 minutes", "each would count for the minute before");
  const week = starts("0 * * * 1-5", 5);
  assert.equal(learnSchedule(week, { timezone: "UTC", grace: 300 }, begin + 5.23 * DAY), undefined);
  assert.equal(learn(starts("0 3 * * *", 20), 30), undefined, "it stopped");
  const spread = [61, 125, 130, 185, 128, 62, 122, 190, 63, 124, 126, 181];
  const daily = starts("0 3 * * *", 12).map((time, index) => time + spread[index]! * SECOND);
  assert.equal(learn(daily, 12), "1 3 * * *", "from one to three minutes later");
  const monthly = ["02-15T04:00:02", "03-15T04:00:05", "04-15T04:00:09"];
  const times = monthly.map((time) => Date.parse(`2026-${time}Z`));
  const april = learnSchedule(times, { timezone: "UTC", grace: 300 }, times[2]! + 5 * DAY);
  assert.equal(april?.schedule, "0 4 15 * *", "a few seconds later by chance");
  assert.equal(learn(starts("0 9,17 * * *", 20), 20), undefined);
  const random = Array.from({ length: 300 }, (_, index) => begin + ((index * 7919) % 9000) * 100_000 / 3); // prettier-ignore
  assert.equal(learn(random, 4), undefined);
  const ancient = [Date.parse("1700-01-01T00:00Z"), ...starts("*/5 * * * *", 3)];
  const from = performance.now();
  learn(ancient, 3); // One wrong clock must not keep the server busy.
  assert.ok(performance.now() - from < 2000);
  const same = Array.from({ length: 50 }, () => begin);
  assert.equal(learn(same, 20), undefined);
});

test("a suggestion that is taken raises no alert while the job goes on like that", () => {
  for (const [schedule, days] of [
    ["*/10 * * * *", 4],
    ["0 3 * * *", 20],
    ["45 23 * * 1-5", 20],
  ] as const) {
    // prettier-ignore
    const all = starts(schedule, days + 14);
    const now = begin + days * DAY;
    const config = { ...DEFAULTS, schedule: learn(all.filter((time) => time < now), days) }; // prettier-ignore
    assert.ok(config.schedule);
    let state = newJob(config, now);
    const later = all.filter((time) => time >= now);
    for (let time = now; time < now + 14 * DAY; time += MINUTE / 2) {
      while ((later[0] ?? Infinity) <= time)
        state = onPing(config, state, { state: "ok" }, later.shift()!);
      state = onTick(config, state, time);
      assert.ok(!isBroken(state.status), `${schedule}: ${state.reason}`);
    }
  }
});

/** Plays finished runs, and gives what was wrong with each. */
function runs(config: Partial<JobConfig>, all: (number | undefined)[], isTime = false) {
  const full = { ...DEFAULTS, ...config };
  let state = newJob(full, begin);
  const found = all.map((value, index) => {
    const given = isTime ? { duration: value } : { metrics: { rows: value } };
    const ping = { state: "ok" as const, ...(value !== undefined && given) } as Parameters<typeof onPing>[2]; // prettier-ignore
    const broke = broken(full, state, ping);
    state = onPing(full, state, ping, begin + index * DAY);
    return broke;
  });
  return { state, found: found.filter(Boolean) };
}
const usualRows = Array.from({ length: 30 }, (_, index) => 3800 + ((index * 37) % 41) * 10);

test("a number that is far outside what is usual breaks its rule", () => {
  const rules = "rows usual";
  assert.deepEqual(parseRules("rows usual, x > 1").map(({ name, is }) => [name, is]), [["rows", "usual"], ["x", ">"]]); // prettier-ignore
  assert.throws(() => parseRules("rows usual 3"), /is not a rule/);
  const { state, found } = runs({ rules }, [...usualRows, 3]);
  assert.deepEqual(found, ["rows is 3 and is usually 3800 to 4190"]);
  assert.equal(state.status, "failing");
  assert.deepEqual(state.odd, { rows: 3 });
  // What was wrong once is wrong again, and a bit more or less isn't.
  assert.equal(runs({ rules }, [...usualRows, 3, 4000, 3]).found.length, 2);
  assert.deepEqual(runs({ rules }, [...usualRows, 4500, 3500]).found, []);
  assert.deepEqual(runs({ rules }, [...usualRows, undefined]).found, ["rows wasn't sent and is usually 3800 to 4190"]); // prettier-ignore
  assert.deepEqual(runs({ rules: "duration usual" }, [2, 3, 2, 2, 3, 2, 2, 3, 2, 2, 9, 60], true).found, ["duration is 60 and is usually 2 to 9 seconds"]); // prettier-ignore
});

test("nothing is unusual before there are enough runs", () => {
  const few = usualRows.slice(0, MIN_USUAL - 1);
  assert.deepEqual(runs({ rules: "rows usual" }, [...few, 3]).found, []);
  assert.equal(runs({ rules: "rows usual" }, [...few, 4000, 3]).found.length, 1);
});

test("only the numbers of good runs are learned", () => {
  const rules = "rows > 0, rows usual";
  const { state } = runs({ rules }, [0, 0, 0, ...usualRows]);
  assert.ok(!state.seen!["rows"]!.includes(0));
  assert.equal(runs({ rules }, [0, 0, 0, ...usualRows, 5]).found.at(-1), "rows is 5 and is usually 3800 to 4190"); // prettier-ignore
  const errors = usualOf({ ...state, seen: { rows: usualRows.map((_, index) => (index < 3 ? index * 2 : 0)) } }, "rows"); // prettier-ignore
  assert.deepEqual([errors!.to, errors!.high], [4, 8], "nearly always 0");
  assert.equal(usualOf({ ...state, seen: { duration: usualRows.map((_, index) => index % 5) } }, "duration")!.low, 0); // prettier-ignore
});

test("a quiet weekend is usual when it was one before", () => {
  const weeks = Array.from({ length: 35 }, (_, day) => (day % 7 > 4 ? 0 : 4000 + day));
  assert.deepEqual(runs({ rules: "rows usual" }, weeks).found, []);
});

test("somebody can say that an odd number is fine", () => {
  const { state } = runs({ rules: "rows usual" }, [...usualRows, 9000]);
  const next = accept({ ...DEFAULTS, rules: "rows usual" }, state, begin + 40 * DAY);
  assert.deepEqual([state.status, next.status, next.last?.[0]?.ok], ["failing", "ok", true]);
  assert.equal(next.lastGood, begin + 30 * DAY, "when it finished, not when somebody looked");
  assert.equal(next.odd, undefined);
  const config = { ...DEFAULTS, rules: "rows usual" };
  const good = onPing(config, next, { state: "ok", metrics: { rows: 9100 } }, begin + 90 * DAY);
  assert.equal(good.status, "ok");
  // Not when something else was wrong with it, or is since.
  const both = { ...DEFAULTS, rules: "rows usual, rows < 5000" };
  const wrong = runs(both, [...usualRows, 9000]).state;
  assert.equal(accept(both, wrong, begin + 40 * DAY).status, "failing");
  const failed = onPing(config, state, { state: "run" }, begin + 40 * DAY);
  const stuck = onTick(config, failed, begin + 50 * DAY);
  const still = accept(config, { ...stuck, undo: state.undo! }, begin + 50 * DAY);
  assert.deepEqual([still.status, still.last?.[0]?.ok, still.fine?.length], ["failing", true, 1]);
  const again = resume(config, pause(config, state, "Sam", begin + 40 * DAY), begin + 41 * DAY);
  const worse = onPing(config, again, { state: "fail" }, begin + 42 * DAY);
  assert.equal(worse.odd, undefined, "only that of the last run is asked about");
  assert.equal(accept(config, worse, begin + 43 * DAY).status, "failing");
  // It doesn't make everything fine.
  assert.ok(usualOf(next, "rows")!.low > 2000);
});

test("names and values can be anything", () => {
  const rules = "__proto__ usual, constructor usual, rows usual";
  const config = { ...DEFAULTS, rules };
  let state = newJob(config, begin);
  for (let index = 0; index < 60; index++) {
    const metrics = JSON.parse(`{"__proto__": ${index % 3}, "constructor": 1, "rows": ${index % 2 ? 1e308 : -1e308}}`) as Record<string, number>; // prettier-ignore
    state = JSON.parse(JSON.stringify(onPing(config, state, { state: "ok", metrics }, begin + index))) as typeof state; // prettier-ignore
    assert.equal(state.status, "ok");
  }
  assert.equal(Object.keys(state.seen!).length, 3);
  assert.equal(state.seen!["rows"]!.length, 50);
});

test("an accepted run counts with the good ones before it", () => {
  const config = { ...DEFAULTS, rules: "rows usual", recoveries: 3 };
  const run = (state: JobState, rows: number, at: number, how: "ok" | "fail" = "ok") =>
    onPing(config, state, { state: how, metrics: { rows } }, begin + at * MINUTE);
  let state = newJob(config, begin);
  for (let index = 0; index < 20; index++) state = run(state, 4000 + index, index);
  state = run(state, 4000, 20, "fail");
  for (const at of [21, 22]) state = run(state, 4000, at);
  state = run(state, 9000, 23);
  assert.equal(state.status, "failing");
  assert.equal(accept(config, state, begin + 24 * MINUTE).status, "ok", "the third in a row");
});

test("an accepted run no longer counts toward the next alert", () => {
  const config = { ...DEFAULTS, rules: "rows usual", failures: 3, schedule: "0 * * * *" };
  let state = newJob(config, begin);
  for (let hour = 0; hour < 20; hour++)
    state = onPing(config, state, { state: "ok", metrics: { rows: 4000 + hour } }, begin + hour * 60 * MINUTE); // prettier-ignore
  state = onPing(config, state, { state: "ok", metrics: { rows: 9000 } }, begin + 20 * 60 * MINUTE);
  const missed = (hour: number) =>
    (state = onTick(config, state, begin + (hour + 0.5) * 60 * MINUTE));
  assert.equal(missed(21).bad, 2);
  state = accept(config, state, begin + 21.6 * 60 * MINUTE);
  assert.deepEqual([state.bad, missed(22).status, missed(23).status], [1, "ok", "late"]);
});

test("a job is as if an accepted run had been a good one", () => {
  const config = { ...DEFAULTS, rules: "rows usual", schedule: "0 * * * *" };
  const at = (hour: number) => begin + hour * 60 * MINUTE;
  let state = newJob(config, begin);
  for (let hour = 0; hour < 20; hour++)
    state = onPing(config, state, { state: "ok", metrics: { rows: 4000 + hour } }, at(hour));
  // It started again, so it hasn't had many good ones in a row.
  const slow = { ...config, recoveries: 3 };
  const fresh = resume(slow, pause(slow, state, "a test", at(19.1)), at(19.2));
  const once = onPing(slow, fresh, { state: "ok", metrics: { rows: 4000 } }, at(20));
  const odd = onPing(slow, once, { state: "ok", metrics: { rows: 9000 } }, at(21));
  assert.equal(odd.status, "failing");
  assert.equal(accept(slow, odd, at(21.1)).status, "ok");
  // One missed run since is too little for an alert.
  const calm = { ...config, failures: 2 };
  const strange = onPing(calm, state, { state: "ok", metrics: { rows: 9000 } }, at(20));
  const late = onTick(calm, strange, at(21.5));
  assert.equal(late.status, "late");
  const after = accept(calm, late, at(21.6));
  assert.deepEqual([after.status, after.bad, after.broke], ["ok", 1, at(21)]);
  assert.equal(onTick(calm, after, at(22.5)).broke, at(21));
  // It was late before, and is still.
  const gone = onTick(slow, onPing(slow, state, { state: "ok", metrics: { rows: 4000 } }, at(20)), at(21.5)); // prettier-ignore
  const again = onPing(slow, gone, { state: "ok", metrics: { rows: 9000 } }, at(21.6));
  assert.deepEqual([gone.status, again.status], ["late", "failing"]);
  const half = accept(slow, again, at(21.7));
  assert.deepEqual([half.status, half.good, half.reason], ["failing", 1, gone.reason]);
  // With an alert for each, it stays late since then.
  const strict = onTick(config, onPing(config, state, { state: "ok", metrics: { rows: 9000 } }, at(20)), at(21.5)); // prettier-ignore
  const still = accept(config, strict, at(21.6));
  assert.deepEqual([still.status, still.bad, still.broke], ["late", 1, at(21)]);
});
