import { currentContext, newContext, origins, report, reported, withContext } from "./core.ts";
import "./index.ts";

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Next.js calls this for each error on the server: export it from `instrumentation.ts`. */
export async function onRequestError(
  error: unknown,
  request: { method?: string; path?: string },
  context: { routePath?: string },
): Promise<void> {
  if (isObject(error) && reported.has(error)) return;
  // Routes on the edge runtime end with the name of their file, which isn't part of the address.
  const [, short, file] = /^(.+)(\/page|\/route)$/.exec(context.routePath ?? "") ?? [];
  const isFile = file && !request.path?.split("?")[0]?.endsWith(file);
  const route = isFile ? short : context.routePath;
  const attributes = { "http.request.method": request.method, "http.route": route };
  await report(error, attributes, (isObject(error) && origins.get(error)) || newContext());
}

/** Gives a route handler its own context: `export const GET = watch(async (request) => { ... })`. */
export const watch =
  <T extends unknown[], R>(handler: (...input: T) => R | Promise<R>) =>
  (...input: T): Promise<R> =>
    withContext(async () => {
      try {
        return await handler(...input);
      } catch (error) {
        if (isObject(error)) origins.set(error, currentContext());
        throw error;
      }
    });
