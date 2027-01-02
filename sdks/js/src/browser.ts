// For browsers: reports what nothing catches, with the steps that led to it. It keeps nothing on
// the device and says nothing about the visitor, unless the app calls setUser().
import { addStep, capture, countSession, describe } from "./core.ts";
import { init as start, platform, quietly, reported } from "./core.ts";
import type { Options } from "./core.ts";
import { measure } from "./vitals.ts";

export { addStep, capture, flush, setTag, setUser } from "./core.ts";
export type { Attributes, Options } from "./core.ts";

const A_MINUTE = 20;
const OF_ONE_KIND = 5;
const EXTENSION = /(?:chrome|moz|safari|safari-web|ms-browser)-extension:\/\//;
/** Browsers report this as an error, and the page works as usual. */
const HARMLESS = /^ResizeObserver loop/;

/**
 * Without the query of an address, because a script in the page itself has the page's address. A
 * query can hold anything but a space, and the line may go on after it, so only the line's last
 * numbers stay. And short: when a page is left, the browser limits what is still sent.
 */
const shorten = (stack: string) =>
  stack.slice(0, 20_000).replace(/(:\/\/[^\s?#]+)[?#].*?(?=(?::\d+){0,2}\)?$)/gm, "$1");

let started = false;
let crashed = false;
let session: ReturnType<typeof countSession> | undefined;
let recent: number[] = [];
const kinds = new Map<string, number>();

/** Whether the page itself went wrong. */
function isOwn(message: string, stack: string): boolean {
  // Where it was thrown. Firefox and Safari write function@file.
  const place = stack.split("\n").find((line) => /^\s*at |^[^\s@]*@\w/.test(line)) ?? "";
  return !EXTENSION.test(place) && !HARMLESS.test(message);
}

/** An error in a loop must not send forever. */
function allows(type: string, message: string, stack: string): boolean {
  if (!isOwn(message, stack)) return false;
  const now = Date.now();
  recent = recent.filter((time) => now - time < 60_000);
  const kind = `${type} ${message} ${stack}`.slice(0, 1000);
  const count = kinds.get(kind) ?? 0;
  if (recent.length >= A_MINUTE || count >= OF_ONE_KIND) return false;
  if (kinds.size >= 200) kinds.clear();
  kinds.set(kind, count + 1);
  recent.push(now);
  return true;
}

function report(error: unknown): void {
  // A session is one load of the page, and crashes once at most.
  const { message, stack } = describe(error);
  if (!crashed && isOwn(message, stack)) {
    crashed = true;
    void session?.then((crash) => crash());
  }
  if (reported.has(error as object)) return;
  void capture(error, { "hoofbeat.uncaught": true });
}

/** What is sent of a path. See the option `path`. */
let clean = (path: string) => path;

/** An address without its query, and without the host if it is the page's own. */
function place(address: string, base: string): string {
  const { origin, host, pathname, protocol } = new URL(address, base);
  // The path is the whole content there, or another address.
  if (/^(data|blob):/.test(protocol)) return protocol;
  return (origin === location.origin ? "" : host) + clean(pathname);
}

/** `button#pay`. Never its text or value, which can be personal. */
const click = quietly((event: Event) => {
  const [target] = event.composedPath();
  if (!(target instanceof Element)) return;
  const element = target.closest("a,button,input,select,textarea,[role=button]") ?? target;
  const id = element.id || element.getAttribute("name") || element.getAttribute("data-testid");
  addStep(`click ${element.localName}${id ? `#${id}` : ""}`);
});

let page = "";
const visit = quietly(() => {
  if (page !== location.pathname) addStep(`page ${clean(location.pathname)}`);
  page = location.pathname;
});

function watchPages(): void {
  for (const name of ["pushState", "replaceState"] as const) {
    const original = history[name];
    history[name] = function (...input) {
      original.apply(this, input);
      visit();
    };
  }
  addEventListener("popstate", visit);
  visit();
}

function watchFetch(): void {
  const original = window.fetch;
  const failed = quietly(
    (input: RequestInfo | URL, base: string, method: string | undefined, how: string) => {
      const [address, own] = input instanceof Request ? [input.url, input.method] : [String(input)];
      addStep(`fetch ${(method ?? own ?? "GET").toUpperCase()} ${place(address, base)} ${how}`);
    },
  );
  window.fetch = function (this: unknown, ...input) {
    const [address, options] = input;
    const base = document.baseURI;
    // The page gets this promise and not the first one, or an error it forgot would go unseen.
    return original.apply(this as Window, input).then(
      (response) => {
        if (response.status >= 400) failed(address, base, options?.method, String(response.status));
        return response;
      },
      (error: unknown) => {
        if ((error as Error | undefined)?.name !== "AbortError")
          failed(address, base, options?.method, "failed");
        throw error;
      },
    );
  };
}

export interface BrowserOptions extends Omit<Options, "uncaught"> {
  /** The share of page loads whose speed is measured, from 0 to 1. All of them by default. */
  vitals?: number;
  /** Names the page for that, from its path. By default, IDs in the path become `:id`. */
  page?: (path: string) => string | undefined;
  /** Changes each path before anything is sent, to leave out the secret of a private link. */
  path?: (path: string) => string;
}

/** Call it once, before the rest of the page starts. */
export function init(options: BrowserOptions): void {
  // A server that renders the page may load this too, and has settings of its own.
  if (typeof window === "undefined") return;
  const { vitals = 1, page: named, path: change, ...rest } = options ?? {};
  start({ ...rest, uncaught: false });
  if (change)
    clean = (path) => {
      let changed: unknown;
      // Without an answer, the path as it is can have the secret in it.
      quietly(() => (changed = change(path)))();
      return typeof changed === "string" ? changed : "/(hidden)";
    };
  if (started) return;
  started = true;
  // The step that says it can be gone by then. As long as that is at most.
  const path = () => clean(location.pathname).slice(0, 200);
  const { fetch: send } = window;
  // Or the browser may send the address of the page along.
  platform.fetch = (url, options) => send(url, { referrerPolicy: "origin", ...options });
  Object.assign(platform, { keepalive: true, stack: shorten, allows, page: path });
  session = countSession();
  addEventListener("error", (event) => {
    const { message, filename, lineno, colno } = event;
    // Without a file it is another site's script, and the browser doesn't say more.
    if (!event.error && !filename) return;
    // What it throws need not be an error that says where it comes from.
    if (EXTENSION.test(filename)) return;
    const stack = `at ${filename}:${lineno}:${colno}`;
    report(event.error ?? Object.assign(new Error(message), { stack }));
  });
  addEventListener("unhandledrejection", (event) => report(event.reason));
  document.addEventListener("click", click, { capture: true, passive: true });
  quietly(watchPages)();
  quietly(watchFetch)();
  if (Math.random() < vitals) quietly(measure)(named, clean(location.pathname));
}

/**
 * Makes an error boundary with your own React: `const Boundary = errorBoundary(React)`, and then
 * `<Boundary fallback={<p>Something went wrong.</p>}>`.
 */
export function errorBoundary(React: {
  Component: any;
}): new (props: { children?: any; fallback?: any }) => any {
  return class HoofbeatBoundary extends React.Component {
    state = { failed: false };
    static getDerivedStateFromError() {
      return { failed: true };
    }
    componentDidCatch(error: unknown, info?: { componentStack?: string | null }) {
      // In development, React also passes it to the window first.
      if (reported.has(error as object)) return;
      const stack = shorten(info?.componentStack ?? "")
        .trim()
        .slice(0, 2000);
      void capture(error, { "hoofbeat.component_stack": stack });
    }
    render() {
      const { state, props } = this as unknown as { state: { failed: boolean }; props: any };
      return (state.failed ? props.fallback : props.children) ?? null;
    }
  };
}
