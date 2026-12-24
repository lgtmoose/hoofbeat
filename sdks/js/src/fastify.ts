import { warn, withContext } from "./core.ts";
import { reportAnswer } from "./http.ts";
import "./index.ts";

interface App {
  addHook(name: any, hook: (...input: any[]) => void): unknown;
  after(work: (error: any, done: (error?: any) => void) => void): unknown;
}

const start = (_request: unknown, _reply: unknown, done: () => void) => withContext(done);

/**
 * Puts `start` before the hooks that were there earlier, also those of plugins. What they set would
 * belong to the whole program otherwise, and Fastify has no public way to add a hook in front.
 */
function moveToFront(instance: object): void {
  const inner = (name: string): any => {
    const symbols = Object.getOwnPropertySymbols(instance);
    return (instance as any)[symbols.find((one) => one.description === name) ?? ""];
  };
  const hooks: unknown[] = inner("fastify.hooks").onRequest;
  hooks.unshift(...hooks.splice(hooks.indexOf(start), 1));
  for (const child of inner("fastify.children")) moveToFront(child);
}

/** Reports the errors of a Fastify app. Call it before `listen()`. */
export function watch<T extends App>(app: T): T {
  app.addHook("onRequest", start);
  app.after((error, done) => {
    try {
      moveToFront(app);
    } catch {
      warn("this version of Fastify is not supported: call watch(app) before you add hooks");
    }
    done(error);
  });
  app.addHook("onError", (request, reply, error, done) => {
    reportAnswer(error, request.method, request.routeOptions?.url, reply.raw);
    done();
  });
  return app;
}
