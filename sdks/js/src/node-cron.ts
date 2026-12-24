import { options, watched } from "./jobs.ts";
import type { AnyFunction } from "./jobs.ts";

/** Watches each job that is made with what this returns: `const cron = watch(nodeCron)`. */
export function watch<T extends { schedule: AnyFunction; createTask?: AnyFunction }>(cron: T): T {
  const wrap =
    (make: AnyFunction) =>
    (
      expression: unknown,
      work: unknown,
      given: { name?: string; timezone?: string; maxExecutions?: number } = {},
    ) => {
      const { name, timezone, maxExecutions } = given;
      const settings = name ? options(name, expression, timezone, maxExecutions) : {};
      return make(expression, watched(name, work, settings), given);
    };
  const { schedule, createTask } = cron;
  return {
    ...cron,
    schedule: wrap(schedule),
    ...(createTask && { createTask: wrap(createTask) }),
  };
}
