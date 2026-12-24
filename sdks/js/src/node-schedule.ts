import { options, watched } from "./jobs.ts";
import type { AnyFunction } from "./jobs.ts";

/** One field of a rule as cron writes it. Months count from 0 in a rule, and from 1 in cron. */
function field(value: any, add = 0): string {
  if (value === null || value === undefined) return "*";
  if (Array.isArray(value)) return value.map((one) => field(one, add)).join(",");
  if (typeof value !== "object") return String(Number(value) + add);
  const { start, end, step } = value as { start: number; end: number; step: number };
  if (step === 1) return `${start + add}-${end + add}`;
  const count = Math.ceil((end - start) / step);
  return Array.from({ length: count }, (_, index) => start + index * step + add).join(",");
}

function read(job: string, spec: any) {
  const rule = spec?.rule ?? spec;
  // A date is one run, so there is no next one to wait for.
  const isDate = typeof rule === "string" ? /:|^\d{4}-/.test(rule) : typeof rule !== "object";
  if (isDate || rule instanceof Date) return {};
  if (typeof rule === "string") return options(job, rule, spec.tz, spec.end);
  const { minute, hour, date, month, dayOfWeek, year } = rule;
  // Cron can't name a year, and means "or" when it has both kinds of day.
  const isCron = field(year) === "*" && (field(date) === "*" || field(dayOfWeek) === "*");
  const cron = [field(minute), field(hour), field(date), field(month, 1), field(dayOfWeek)];
  return options(job, isCron ? cron.join(" ") : JSON.stringify(rule), spec.tz, spec.end);
}

/** Watches each job that is made with what this returns: `const schedule = watch(nodeSchedule)`. */
export function watch<T extends { scheduleJob: AnyFunction }>(library: T): T {
  const scheduleJob = (...input: any[]) => {
    const name = input.length >= 3 && typeof input[0] === "string" ? input.shift() : undefined;
    const [spec, work, ...rest] = input;
    const settings = name ? read(name, spec) : {};
    const all = [...(name ? [name] : []), spec, watched(name, work, settings), ...rest];
    const job = library.scheduleJob(...all);
    const { reschedule } = job ?? {};
    if (name && reschedule)
      job.reschedule = (next: unknown) => {
        Object.assign(settings, { schedule: undefined }, read(name, next));
        return reschedule.call(job, next);
      };
    return job;
  };
  return { ...library, scheduleJob };
}
