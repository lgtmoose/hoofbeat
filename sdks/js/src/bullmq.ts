import { beat } from "./core.ts";
import { once, options } from "./jobs.ts";
import type { AnyFunction } from "./jobs.ts";

/** The errors that BullMQ itself knows a job by that isn't done yet: it goes back to the queue. */
const isMoved = (error: any): boolean =>
  ["DelayedError", "WaitingError", "WaitingChildrenError"].includes(error?.name) ||
  error?.message === "bullmq:rateLimitExceeded";

/** Watches a worker: `new Worker("mail", watch(async (job) => { ... }))`. */
export function watch<T extends AnyFunction>(processor: T): T {
  const watched = async (...input: any[]) => {
    const { queueName, name, repeatJobKey, opts } = input[0];
    // Older versions made up a key. A job scheduler's own ID says more than the name of its jobs.
    const isOwn = repeatJobKey && !/^[0-9a-f]{32}$|:.*:/.test(repeatJobKey);
    const job = `${queueName}/${isOwn ? repeatJobKey : name}`;
    let moved: unknown;
    const work = async () => {
      try {
        return await processor(...input);
      } catch (error) {
        if (!isMoved(error)) throw error;
        moved = error;
      }
    };
    const { pattern, every, tz, endDate, limit } = opts?.repeat ?? {};
    const result = await (opts?.repeat
      ? beat(job, work, options(job, pattern ?? every, tz, endDate ?? limit))
      : once(job, work));
    if (moved) throw moved;
    return result;
  };
  // BullMQ counts the parameters to see if the worker can be cancelled.
  return Object.defineProperty(watched, "length", { value: processor.length }) as unknown as T;
}
