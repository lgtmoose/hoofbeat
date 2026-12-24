import { warn } from "./core.ts";
import { followRequests, routeOf } from "./express-request.ts";
import { watch as watchFastify } from "./fastify.ts";
import { reportAnswer } from "./http.ts";

interface App {
  getHttpAdapter(): { getType(): string; getInstance(): any };
}
interface Filters {
  create: (...input: unknown[]) => {
    next: (error: unknown, host: { getArgByIndex(index: number): any }) => void;
  };
}

const watched = new WeakSet<object>();

/** Reports the errors of a NestJS app, on Express or Fastify. Call it before `init()` and `listen()`. */
export function watch<T extends App>(app: T): T {
  if ((app as { isInitialized?: boolean }).isInitialized) {
    warn("watch(app) came after app.init(), so no errors are reported. Call it before");
    return app;
  }
  const adapter = app.getHttpAdapter();
  if (adapter.getType() === "fastify") watchFastify(adapter.getInstance());
  else followRequests(adapter.getInstance());
  // Guards, pipes, middleware and handlers have one place in common, and it isn't public: where
  // Nest makes what passes an error to the app's filters. A filter of our own would replace them.
  const inner = app as { routesResolver?: { routerExceptionsFilter?: Filters } };
  const filters = inner.routesResolver?.routerExceptionsFilter;
  const shared = filters && (Object.getPrototypeOf(filters) as Filters);
  if (typeof shared?.create !== "function") {
    warn("this version of NestJS is not supported, so its errors are not reported");
    return app;
  }
  if (watched.has(shared)) return app;
  watched.add(shared);
  const { create } = shared;
  shared.create = function (...input) {
    const handler = create.apply(this, input);
    const { next } = handler;
    handler.next = function (error, host) {
      const [request, response] = [host.getArgByIndex(0), host.getArgByIndex(1)];
      const route = request?.routeOptions?.url ?? routeOf(request);
      reportAnswer(error, request.method, route, response.raw ?? response);
      return next.call(this, error, host);
    };
    return handler;
  };
  return app;
}
