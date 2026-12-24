// What the job libraries share: how a job is run, and how its schedule is said to Hoofbeat.
import { beat, currentContext, withContext } from "./core.ts";
import type { JobOptions } from "./core.ts";
import { reportFailure } from "./http.ts";
import "./index.ts";

export type AnyFunction = (...input: any[]) => any;

const UNITS: Record<string, number> = { minute: 1, hour: 60, day: 1440, week: 10_080 };
const told = new Set<string>();

/** Once for each job, because each of these is a job that isn't fully watched. */
export function tell(job: string, problem: string): void {
  const text = `Hoofbeat: ${job}: ${problem}`;
  if (told.size < 1000 && !told.has(text)) console.warn(text);
  told.add(text);
}

/** Milliseconds, "5 minutes" and "one hour", in minutes. */
function interval(schedule: string): number {
  const [, count = "", unit = ""] = /^(\d+|an?|one) (minute|hour|day|week)s?$/.exec(schedule) ?? [];
  return unit ? (Number(count) || 1) * (UNITS[unit] ?? 1) : Number(schedule) / 60_000;
}

/** The first and last value of each field, and its longest step. */
const FIELDS = [
  [0, 59, 60],
  [0, 23, 24],
  [1, 31, 31],
  [1, 12, 12],
  [0, 7, 7],
] as const;
const NAMES = ["", "", "", "janfebmaraprmayjunjulaugsepoctnovdec", "sunmontuewedthufrisat"];

/** A field in the words that Hoofbeat's server knows, or nothing. The libraries know more. */
function plain(field: string, index: number): string {
  const [least, most, longest] = FIELDS[index] ?? FIELDS[0];
  const numbers = field.replace(/([a-z]{3})([a-z]*)/gi, (_, name: string, rest: string) => {
    const place = (NAMES[index] ?? "").indexOf(name.toLowerCase()) / 3;
    return `${place + (index === 3 ? 1 : 0)}${/^l$/i.test(rest) ? "L" : ""}`;
  });
  const parts = numbers.split(",").map((part) => {
    const [all, from, to, step] = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part) ?? [];
    const special = index === 2 ? /^(?:LW?|\d+W)$/i : /^\d(?:L|#\d)$/i;
    if (!all) return (index === 2 || index === 4) && special.test(part) ? part : "";
    if (Number(step) > longest) return "";
    if (from && step && !to) return `${from}-${most}/${step}`;
    if (Number(from) > Number(to)) return step ? "" : `${from}-${most},${least}-${to}`;
    return part;
  });
  return parts.every(Boolean) ? parts.join(",") : "";
}

function cron(schedule: string): string {
  if (/^@(?:yearly|annually|monthly|weekly|daily|midnight|hourly)$/i.test(schedule))
    return schedule;
  const fields = schedule.replaceAll("?", "*").split(/\s+/);
  // Some libraries start with a field for seconds. A run may start late anyway.
  if (fields.length === 6 && /^\d+$/.test(fields[0] ?? "")) fields.shift();
  const all = fields.map(plain);
  const [, , date = "", , day = ""] = all;
  // With both kinds of day, the libraries don't agree on what a star or # means.
  if (date !== "*" && day !== "*" && /[*#]/.test(date + day)) return "";
  const text = all.join(" ");
  // The server keeps 200 characters.
  return all.length === 5 && all.every(Boolean) && text.length <= 200 ? text : "";
}

/** What node-schedule takes for a star, so that only the other kind of day counts. Not 0-6. */
export const ALL_DAYS = /\s1-31(?=\s+\S+\s+\S+\s*$)|\s[01]-7\s*$/g;

/**
 * A library's schedule in Hoofbeat's words. `ends` is set when the library stops or skips days by
 * itself, because Hoofbeat would then wait for a run that never comes.
 */
export function options(
  job: string,
  given: unknown,
  timezone: unknown,
  ends?: unknown,
): JobOptions {
  const schedule = `${given as string}`.trim();
  const minutes = interval(schedule);
  let text = cron(schedule);
  if (minutes > 0) text = Number.isInteger(minutes) ? `every ${minutes} minutes` : "";
  if (text && !ends) {
    // These libraries use the server's own timezone when none is given, and Hoofbeat uses UTC.
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return { schedule: text, timezone: typeof timezone === "string" ? timezone : own };
  }
  const why = ends ? "its schedule ends or skips days" : `can't use the schedule "${schedule}"`;
  tell(job, `${why}, so you hear about it when it fails, but not when it doesn't run`);
  return { schedule: "" }; // Takes away the one that the server may still have from before.
}

/** `work`, watched as a job. If that can't be done, it stays as it is. */
export function watched(name: string | undefined, work: unknown, settings: JobOptions): unknown {
  // node-schedule runs a generator in its own way.
  if (typeof work !== "function" || !name || work.prototype?.next) {
    tell(name || "a job without a name", "not watched. It needs a name and a function");
    return work;
  }
  return function (this: unknown, ...input: unknown[]) {
    return beat(name, () => work.apply(this, input), settings);
  };
}

/** Runs work that has no schedule: only its errors are reported. */
export const once = <T>(
  job: string,
  work: () => T | Promise<T>,
  isMoved: (error: unknown) => boolean = () => false,
): Promise<T> =>
  withContext(async () => {
    try {
      return await work();
    } catch (error) {
      if (!isMoved(error)) await reportFailure(error, { "hoofbeat.job": job }, currentContext());
      throw error;
    }
  });
