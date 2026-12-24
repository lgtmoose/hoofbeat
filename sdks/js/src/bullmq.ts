import { beat } from "./core.ts";
import { isMoved, once, options } from "./jobs.ts";
import type { AnyFunction } from "./jobs.ts";

/** Watches a worker: `new Worker("mail", watch(async (job) => { ... }))`. */
export function watch<T extends AnyFunction>(processor: T): T {
  const watched = async (...input: any[]) => {
    const { queueName, name, repeatJobKey, opts } = input[0];
    // Older versions made up a key. A job scheduler's own ID says more than the name of its jobs.
    const isOwn = repeatJobKey && !/^[0-9a-f]{32}$|:.*:/.test(repeatJobKey);
    const job = `${queueName}/${isOwn ? repeatJobKey : name}`;
    if (!opts?.repeat) return once(job, () => processor(...input));
    const { pattern, every, tz, endDate, limit } = opts.repeat;
    let moved: unknown;
    const work = async () => {
      try {
        return await processor(...input);
      } catch (error) {
        if (!isMoved(error)) throw error;
        moved = error;
      }
    };
    const result = await beat(job, work, options(job, pattern ?? every, tz, endDate ?? limit));
    if (moved) throw moved;
    return result;
  };
  // BullMQ counts the parameters to see if the worker can be cancelled.
  return Object.defineProperty(watched, "length", { value: processor.length }) as unknown as T;
}
