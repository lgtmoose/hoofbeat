import { followRequests, routeOf } from "./express-request.ts";
import { reportAnswer } from "./http.ts";
import "./index.ts";

interface App {
  use(handler: (error: any, request: any, response: any, next: any) => void): unknown;
}

/** Reports the errors of an Express app. Call it after the routes, before your error handlers. */
export function watch<T extends App>(app: T): T {
  followRequests(app);
  // Express knows an error handler by its four parameters.
  app.use((error, request, response, next) => {
    reportAnswer(error, request.method, routeOf(request), response);
    next(error);
  });
  return app;
}
