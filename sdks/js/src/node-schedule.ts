import { options, watched } from "./jobs.ts";
import type { AnyFunction } from "./jobs.ts";

/** One field of a rule as cron writes it. Months count from 0 in a rule, and from 1 in cron. */
function field(value: any, add = 0): string {
  if (value === null || value === undefined) return "*";
  if (Array.isArray(value)) return value.map((one) => field(one, add)).join(",");
  if (typeof value !== "object") return String(Number(value) + add);
  // node-schedule leaves the end of a range out if it has steps.
  const last = value.step === 1 ? value.end : value.end - 1;
  return `${value.start + add}-${last + add}/${value.step}`;
}

function read(job: string, spec: any) {
  const rule = spec?.rule ?? spec;
  if (!rule || rule instanceof Date || /:|^\d{4}/.test(rule)) return {}; // A date: one run.
  if (typeof rule === "string") return options(job, rule, spec.tz, spec.end);
  const [date, day] = [field(rule.date), field(rule.dayOfWeek)];
  const cron = [field(rule.minute), field(rule.hour), date, field(rule.month, 1), day].join(" ");
  // Cron can't name a year, and means "or" when it has both kinds of day.
  const isCron = field(rule.year) === "*" && (date === "*" || day === "*");
  return options(job, isCron ? cron : JSON.stringify(rule), spec.tz, spec.end);
}

/** Watches each job that is made with what this returns: `const schedule = watch(nodeSchedule)`. */
export function watch<T extends { scheduleJob: AnyFunction }>(library: T): T {
  const scheduleJob = (...input: any[]) => {
    const name = input.length >= 3 && typeof input[0] === "string" ? input.shift() : undefined;
    const settings = name ? read(name, input[0]) : {};
    input[1] = watched(name, input[1], settings);
    const job = library.scheduleJob(...(name ? [name] : []), ...input);
    const { reschedule } = job ?? {};
    const change = (next: unknown) => {
      Object.assign(settings, { schedule: undefined }, read(name, next));
      return reschedule.call(job, next);
    };
    return name && job ? Object.assign(job, { reschedule: change }) : job;
  };
  return { ...library, scheduleJob };
}
