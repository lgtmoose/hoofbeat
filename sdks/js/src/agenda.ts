import { beat } from "./core.ts";
import { once, options, tell } from "./jobs.ts";
import type { AnyFunction } from "./jobs.ts";

interface Definitions {
  [name: string]: { fn: AnyFunction };
}

/** With two parameters, the second one is a callback. */
const run = (work: AnyFunction, job: unknown) =>
  work.length === 2
    ? new Promise((resolve, reject) => {
        const done = (error?: Error) => (error ? reject(error) : resolve(undefined));
        Promise.resolve(work(job, done)).catch(reject);
      })
    : work(job);

const follow = (work: AnyFunction) => (job: { attrs: Record<string, any> }) => {
  const { name, repeatInterval, repeatAt, repeatTimezone, endDate, skipDays } = job.attrs;
  const repeat = repeatInterval ?? repeatAt;
  if (!repeat) return once(name, () => run(work, job));
  const settings = options(name, repeat, repeatTimezone, endDate ?? skipDays?.length);
  return beat(name, () => run(work, job), settings);
};

/** Watches each job of an Agenda. Call it before `start()`. */
export function watch<T extends object>(agenda: T): T {
  const inner = agenda as { definitions?: Definitions };
  if (!inner.definitions) {
    tell("Agenda", "this version is not supported, so its jobs are not watched");
    return agenda;
  }
  // Not define(): Agenda looks at who calls that, to find the file for a job in its own process.
  const wrap = (all: object, name: string | symbol, one: { fn: AnyFunction }) =>
    Reflect.set(all, name, { ...one, fn: follow(one.fn) });
  const watched: Definitions = {};
  for (const [name, one] of Object.entries(inner.definitions)) wrap(watched, name, one);
  inner.definitions = new Proxy<Definitions>(watched, { set: wrap });
  return agenda;
}
