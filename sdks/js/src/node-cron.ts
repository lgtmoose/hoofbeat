import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { options, tell, watched } from "./jobs.ts";
import type { AnyFunction } from "./jobs.ts";

/** node-cron looks for a task's file next to the file that calls it, and that would be this one. */
function fromCaller(task: string, wrapper: AnyFunction): string {
  const at = { stack: "" };
  Error.captureStackTrace(at, wrapper); // Starts at what called the wrapper.
  const [, place = ""] = at.stack.split("\n");
  const [, file] = /(file:\/\/.+|(?:[a-z]:)?[/\\].+):\d+:\d+/i.exec(place) ?? [];
  if (!file || task.startsWith("file://")) return task;
  return resolve(dirname(file.startsWith("file://") ? fileURLToPath(file) : file), task);
}

/** Watches each job that is made with what this returns: `const cron = watch(nodeCron)`. */
export function watch<T extends { schedule: AnyFunction; createTask?: AnyFunction }>(cron: T): T {
  if (!cron.createTask) {
    tell("node-cron", "only version 4 is supported, so its jobs are not watched");
    return cron;
  }
  const wrap = (make: AnyFunction) => {
    const wrapper = (expression: unknown, work: unknown, given: Record<string, any> = {}) => {
      const { name, timezone, maxExecutions, maxRandomDelay: delay } = given;
      if (typeof work === "string") {
        tell(name ?? work, "not watched, because it is in a file of its own");
        return make(expression, fromCaller(work, wrapper), given);
      }
      const settings = name ? options(name, expression, timezone, maxExecutions) : {};
      // With both kinds of day node-cron runs when both are right, and others when one is.
      if (settings.schedule)
        settings.schedule = settings.schedule.replace(/^(\S+ \S+ (?!\* )\S+ \S+ )(?!\*$)/, "$1+");
      if (delay > 0) settings.grace = 300 + Math.ceil(delay / 1000);
      return make(expression, watched(name, work, settings), given);
    };
    return wrapper;
  };
  return { ...cron, schedule: wrap(cron.schedule), createTask: wrap(cron.createTask) };
}
