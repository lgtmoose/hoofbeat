// What the job libraries share: how a job is run, and how its schedule is said to Hoofbeat.
import { beat, currentContext, report, reported, withContext } from "./core.ts";
import type { JobOptions } from "./core.ts";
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
  const schedule = `${given as string}`;
  const minutes = interval(schedule);
  const fields = schedule.trim().replaceAll("?", "*").split(/\s+/);
  // Some libraries start with a field for seconds. A run may start late anyway.
  if (fields.length === 6 && /^\d+$/.test(fields[0] ?? "")) fields.shift();
  let text = fields.length === 5 || /^@\w+$/.test(fields[0] ?? "") ? fields.join(" ") : "";
  if (minutes > 0) text = Number.isInteger(minutes) ? `every ${minutes} minutes` : "";
  if (text && !ends) {
    // These libraries use the server's own timezone when none is given, and Hoofbeat uses UTC.
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return { schedule: text, timezone: typeof timezone === "string" ? timezone : own };
  }
  const why = ends ? "its schedule ends or skips days" : `can't use the schedule "${schedule}"`;
  tell(job, `${why}, so you hear about it when it fails, but not when it doesn't run`);
  return {};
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
export const once = <T>(job: string, work: () => T | Promise<T>): Promise<T> =>
  withContext(async () => {
    try {
      return await work();
    } catch (error) {
      const isKnown = error instanceof Error && (reported.has(error) || isMoved(error));
      if (!isKnown) await report(error, { "hoofbeat.job": job }, currentContext());
      throw error;
    }
  });

/** BullMQ's way to say that a job isn't done yet: it goes back to the queue. */
export const isMoved = (error: unknown): boolean =>
  error instanceof Error &&
  (/^(?:Delayed|RateLimit|Waiting|WaitingChildren)Error$/.test(error.name) ||
    error.message.startsWith("bullmq:"));
