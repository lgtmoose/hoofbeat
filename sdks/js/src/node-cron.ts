import { options, watched } from "./jobs.ts";
import type { AnyFunction } from "./jobs.ts";

/** Watches each job that is made with what this returns: `const cron = watch(nodeCron)`. */
export function watch<T extends { schedule: AnyFunction; createTask?: AnyFunction }>(cron: T): T {
  const wrap =
    (make: AnyFunction) =>
    (
      expression: unknown,
      work: unknown,
      given: {
        name?: string;
        timezone?: string;
        maxExecutions?: number;
        maxRandomDelay?: number;
      } = {},
    ) => {
      const { name, timezone, maxExecutions, maxRandomDelay: delay } = given;
      const settings = name ? options(name, expression, timezone, maxExecutions) : {};
      // With both kinds of day node-cron runs when both are right, and others when one is.
      if (settings.schedule)
        settings.schedule = settings.schedule.replace(/^(\S+ \S+ (?!\* )\S+ \S+ )(?!\*$)/, "$1+");
      if (delay && delay > 0) settings.grace = 300 + Math.ceil(delay / 1000);
      return make(expression, watched(name, work, settings), given);
    };
  const { schedule, createTask } = cron;
  return {
    ...cron,
    schedule: wrap(schedule),
    ...(createTask && { createTask: wrap(createTask) }),
  };
}
