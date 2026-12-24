import { withContext } from "./core.ts";
import { reportAnswer } from "./http.ts";
import "./index.ts";

interface App {
  addHook(name: any, hook: (...input: any[]) => void): unknown;
}

/** Reports the errors of a Fastify app. Call it before `listen()`. */
export function watch<T extends App>(app: T): T {
  app.addHook("onRequest", (_request, _reply, done) => withContext(done));
  app.addHook("onError", (request, reply, error, done) => {
    reportAnswer(error, request.method, request.routeOptions?.url, reply.raw);
    done();
  });
  return app;
}
