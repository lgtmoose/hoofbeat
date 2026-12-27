// Works out from its runs when a job runs. Only a suggestion: nothing alerts before somebody takes it.
import { Cron } from "croner";
import { intervalSeconds, type JobConfig } from "./rules.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;
/** The share of runs that must fit, as one can be started by hand or be missed. */
const FITS = 0.95;
/** The most runs that are looked at. */
export const LEARNED = 2000;

export interface Suggestion {
  schedule: string;
  runs: number;
  /** The first run that was looked at. */
  since: number;
}

/** What there is most of. */
function usual(values: number[]): number {
  const counts = new Map<number, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].reduce((best, one) => (one[1] > best[1] ? one : best))[0];
}

/** The minute, hour, day of the month and weekday on the clocks of a time zone. */
function clocksIn(timezone: string, times: number[]) {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  });
  return times.map((time) => {
    const parts = format.formatToParts(time);
    const of = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const weekday = new Date(Date.UTC(of("year"), of("month") - 1, of("day"))).getUTCDay();
    return { minute: of("minute"), hour: of("hour"), day: of("day"), weekday };
  });
}

/** How often it can have stopped for a while in this time, such as for an update, and not each night. */
const pausesIn = (span: number) => Math.min(2, Math.floor(span / (4 * DAY)));

/** Did a run start at nearly every time of the schedule until now, and hardly one at another time? */
function fits(
  schedule: string,
  timezone: string,
  starts: number[],
  gap: number,
  slack: number,
  now: number,
): boolean {
  const cron = new Cron(schedule, { timezone, paused: true });
  // Each time that it didn't run would have been an alert, and may be every night or weekend.
  const mostPauses = pausesIn(now - (starts[0] as number));
  const most = Math.ceil(starts.length * (1 - FITS));
  let pauses = 0;
  let isPaused = false;
  let behind = 0;
  let drift = 0;
  let rises = 0;
  // A clock can be a bit behind. Earlier than this, a ping counts for the time before.
  const early = Math.min(MINUTE / 2, gap / 10);
  let met = 0;
  let missed = 0;
  let index = 0;
  let slot = cron.nextRun(new Date((starts[0] as number) - 5 * MINUTE));
  // The last one may still start.
  while (slot && slot.getTime() < now - 5 * MINUTE && missed <= most && pauses <= mostPauses) {
    const time = slot.getTime();
    while ((starts[index] ?? Infinity) < time - early) index++;
    if ((starts[index] ?? Infinity) <= time + slack) {
      const offset = (starts[index++] as number) - time;
      if (offset > behind) rises++;
      if (met) drift += offset - behind;
      behind = offset;
      met++;
      isPaused = false;
    } else if (time >= (starts[0] as number)) {
      missed++;
      if (!isPaused) pauses++;
      isPaused = true;
    }
    slot = cron.nextRun(slot);
  }
  // A program that waits between two runs is a bit later each time, until it no longer fits.
  // A few runs can do that by chance, but not by much.
  const isDrifting = rises > met * 0.9 && (met >= 10 || drift > slack / 10);
  const isMet = met / (met + missed) >= FITS && met / starts.length >= FITS;
  return isMet && !isDrifting && !isPaused && pauses <= mostPauses;
}

/** A schedule that the starts of a job fit, if they say enough. */
export function learnSchedule(
  given: number[],
  { timezone, grace }: Pick<JobConfig, "timezone" | "grace">,
  now: number,
): Suggestion | undefined {
  const starts = given.toSorted((a, b) => a - b);
  const [since] = starts;
  if (since === undefined || starts.length < 3) return undefined;
  const gaps = starts.slice(1).map((time, index) => time - (starts[index] as number));
  const gap = gaps.toSorted((a, b) => a - b)[gaps.length >> 1] as number;
  const span = now - since;
  const minutes = Math.round(gap / MINUTE);
  const hours = Math.round(minutes / 60);
  const days = Math.round(gap / DAY);
  const step = (every: number, first: number, last: number) =>
    every === 1 ? "*" : `${first ? `${first}-${last}` : "*"}/${every}`;

  /** The schedules that this many minutes before most starts would be. */
  const schedules = (before: number) => {
    // A clock can be a bit behind.
    const clocks = clocksIn(
      timezone,
      starts.map((time) => time + 10_000 - before * MINUTE),
    );
    const most = (part: "minute" | "hour" | "day" | "weekday", every = Infinity) =>
      usual(clocks.map((clock) => (every < Infinity ? clock[part] % every : clock[part])));
    const tries: string[] = [];
    // Each needs enough days to show that it also runs at night, in the weekend and in every month.
    if (days >= 28 && days <= 31 && span > 58 * DAY)
      tries.push(`${most("minute")} ${most("hour")} ${most("day")} * *`);
    else if (days === 7 && span > 21 * DAY)
      tries.push(`${most("minute")} ${most("hour")} * * ${most("weekday")}`);
    else if (days === 1 && hours > 20 && span > 8 * DAY) {
      tries.push(`${most("minute")} ${most("hour")} * * *`);
      if (span > 14 * DAY) tries.push(`${most("minute")} ${most("hour")} * * 1-5`);
    } else if (span > DAY && minutes >= 60 && hours < 24 && 24 % hours === 0)
      tries.push(`${most("minute")} ${step(hours, most("hour", hours), 23)} * * *`);
    else if (span > DAY && minutes > 0 && minutes < 60 && 60 % minutes === 0)
      tries.push(`${step(minutes, most("minute", minutes), 59)} * * * *`);
    return tries;
  };
  // Later than its grace would be an alert.
  const slack = Math.min(5 * MINUTE, Math.max(gap / 4, 0.75 * MINUTE), grace * 1000);
  // It can start some minutes after its time, and not always the same.
  const cron = (minutes < 60 ? [0] : [0, 1, 2, 3, 4])
    .flatMap(schedules)
    .find((schedule) => fits(schedule, timezone, starts, gap, slack, now));
  if (cron) return { schedule: cron, runs: starts.length, since };

  const isSteady = (one: number) => Math.abs(one - gap) < Math.max(gap / 10, MINUTE / 2);
  const steady = gaps.filter(isSteady).length / gaps.length;
  const last = now - (starts.at(-1) as number);
  if (minutes < 1 || gap > 12 * 60 * MINUTE || span < DAY || steady < FITS || last > 2 * gap)
    return undefined;
  const count = Math.ceil(gap / MINUTE - 0.1);
  const pauses = gaps.filter((one) => one > count * MINUTE + slack).length;
  if (pauses > pausesIn(span) || starts.length * gap < FITS * span) return undefined;
  const schedule = count % 60 ? `every ${count} minutes` : `every ${count / 60} hours`;
  return intervalSeconds(schedule) ? { schedule, runs: starts.length, since } : undefined;
}
