// Gives each Express request its context, and remembers the pattern of its route.
import { warn, withContext } from "./core.ts";

interface Request {
  method?: string;
  baseUrl?: string;
  params?: Record<string, unknown>;
  route?: { path: unknown };
}
type Handle = (request: any, response: any, next?: any) => unknown;

const routes = new WeakMap<object, () => string | undefined>();
export const routeOf = (request: object): string | undefined => routes.get(request)?.();

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** Puts names back into a path: /shops/7 becomes /shops/:id. */
function pattern(path: string, params: Record<string, unknown> = {}): string {
  let parts = path.split("/");
  const isIn = (text: string) => parts.some((part) => decode(part) === text);
  for (const [name, value] of Object.entries(params)) {
    const texts = [value].flat().map((one) => `${(one as string | undefined) ?? ""}`);
    // A wildcard's value spans several parts.
    for (const text of texts.flatMap((one) => (isIn(one) ? one : one.split("/")))) {
      if (!text) continue;
      parts = isIn(text)
        ? parts.map((part) => (decode(part) === text ? `:${name}` : part))
        : parts.map((part) => (part[0] === ":" ? part : part.replace(text, `:${name}`)));
    }
  }
  return parts.join("/");
}

/**
 * Express only knows the pattern of the last router, and forgets where that one was mounted
 * before an error arrives here. So this notes both when Express sets them.
 */
function followRoute(request: Request): void {
  if (routes.has(request)) return;
  let { baseUrl, route } = request;
  let mounted: string | undefined;
  const patterns = new Map([["", ""]]);
  const define = (name: string, get: () => unknown, set: (value: any) => void) =>
    Object.defineProperty(request, name, { configurable: true, enumerable: true, get, set });
  define(
    "baseUrl",
    () => baseUrl,
    (value: string) => {
      const from = baseUrl ?? "";
      // Longer means that a router is entered, with its own params. Shorter means that it is left.
      if (typeof value === "string" && value !== from && value.startsWith(from))
        patterns.set(
          value,
          (patterns.get(from) ?? "") + pattern(value.slice(from.length), request.params),
        );
      baseUrl = value;
    },
  );
  define(
    "route",
    () => route,
    (value: Request["route"]) => {
      mounted = patterns.get(baseUrl ?? "");
      route = value;
    },
  );
  routes.set(request, () => {
    if (!route) return undefined;
    const path = [route.path].flat().join("|");
    return (mounted ?? "") + (path === "/" && mounted ? "" : path);
  });
}

/** Gives each request of an Express app its own context. */
export function followRequests(app: object): void {
  const target = app as { handle: Handle };
  const { handle } = target;
  target.handle = function (this: unknown, request, response, next) {
    return withContext(() => {
      try {
        followRoute(request);
      } catch (problem) {
        warn(problem);
      }
      return handle.call(this, request, response, next);
    });
  };
}
