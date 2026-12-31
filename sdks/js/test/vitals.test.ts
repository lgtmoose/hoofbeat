import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { init as start } from "../src/browser.ts";
import { init, platform } from "../src/core.ts";
import { measure } from "../src/vitals.ts";

/** Stands in for the browser. What it says of a page that nobody touched and that moved nothing. */
let entries: Record<string, object[]>;
let supported: string[];
let page: EventTarget & { visibilityState: string; prerendering?: boolean };
let interactionCount: number | undefined;
let sent: Record<string, unknown>[];
const define = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

class Observer {
  static get supportedEntryTypes() {
    return supported;
  }
  #type = "";
  observe({ type }: { type: string }) {
    this.#type = type;
  }
  takeRecords() {
    return entries[this.#type] ?? [];
  }
  disconnect() {}
}

beforeEach(() => {
  entries = {
    paint: [{}],
    navigation: [{ activationStart: 0 }],
    "largest-contentful-paint": [{ startTime: 500 }, { startTime: 1234.5 }],
  };
  supported = ["largest-contentful-paint", "layout-shift", "event", "first-input"];
  interactionCount = 0;
  sent = [];
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  define("document", page);
  define("location", { pathname: "/orders/17" });
  define("navigator", { userAgent: "X11; Linux", maxTouchPoints: 0 });
  define("PerformanceObserver", Observer);
  define("addEventListener", page.addEventListener.bind(page));
  define("removeEventListener", page.removeEventListener.bind(page));
  define("performance", {
    now: () => 0,
    getEntriesByType: (type: string) => entries[type] ?? [],
    get interactionCount() {
      return interactionCount;
    },
  });
  platform.fetch = (url, options) => {
    sent.push({ url, options, ...(JSON.parse(options.body as string) as object) });
    return Promise.reject(new Error("The server is down."));
  };
  init({ dsn: "http://key@localhost:1/1", env: "test", release: "1.2.3", uncaught: false });
});
const see = (state: string) => {
  page.visibilityState = state;
  page.dispatchEvent(new Event("visibilitychange"));
};
const numbers = () => sent.map(({ lcp, inp, cls }) => ({ lcp, inp, cls }));
const shift = (startTime: number, value: number, hadRecentInput = false) => ({
  startTime,
  value,
  hadRecentInput,
});
const input = (interactionId: number, duration: number) => ({ interactionId, duration });

test("what a page was like is sent once, when it is first hidden", () => {
  measure();
  assert.deepEqual(sent, []);
  define("location", { pathname: "/another/page" });
  see("hidden");
  see("visible");
  see("hidden");
  page.dispatchEvent(new Event("pagehide"));
  assert.equal(sent.length, 1);
  const { url, options, ...body } = sent[0] as { url: string; options: RequestInit };
  assert.equal(url, "http://localhost:1/v1/vitals?key=key");
  assert.equal(options.keepalive, true);
  assert.equal(options.headers, undefined, "or the browser asks the server first");
  const place = { path: "/orders/17", device: "desktop", env: "test", release: "1.2.3" };
  assert.deepEqual(body, { ...place, lcp: 1235, cls: 0 }, "nobody touched it, so there is no INP");
});

test("a page that is left without being hidden first is sent too", () => {
  measure((path) => path.replace(/\d+/, ":order"));
  page.dispatchEvent(new Event("pagehide"));
  assert.equal(sent[0]?.["page"], "/orders/:order");
});

test("a page whose name can't be made is sent without one, and the app is told once", (t) => {
  const told = t.mock.method(console, "warn", () => undefined);
  for (let n = 0; n < 2; n++) {
    measure(() => {
      throw new Error("no router yet");
    });
    page.dispatchEvent(new Event("pagehide"));
  }
  assert.deepEqual(
    sent.map((one) => [one["path"], one["page"], one["lcp"]]),
    Array(2).fill(["/orders/17", undefined, 1235]),
  );
  assert.equal(told.mock.callCount(), 1);
  assert.match(String(told.mock.calls[0]?.arguments[0]), /name the page: Error: no router yet/);
});

test("the browser's init() without options doesn't stop the app, and nothing is sent", (t) => {
  define("window", { fetch: () => undefined });
  t.after(() => define("window", undefined));
  for (const nothing of [undefined, null]) start(nothing as unknown as Parameters<typeof start>[0]);
  page.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(sent, []);
});

test("CLS is the worst group of shifts", () => {
  const of = (...shifts: object[]) => {
    entries["layout-shift"] = shifts;
    measure();
    page.dispatchEvent(new Event("pagehide"));
    return sent.pop()?.["cls"];
  };
  assert.equal(of(shift(100, 0.1), shift(1000, 0.1), shift(2000, 0.15)), 0.2, "a second between");
  assert.equal(of(shift(100, 0.1), shift(1000, 0.1), shift(1999, 0.1)), 0.3);
  // Always less than a second apart, but longer than 5 seconds, which begin with the first shift.
  assert.equal(of(...[900, 1800, 2700, 3600, 4500, 5400].map((at) => shift(at, 0.1))), 0.6);
  assert.equal(of(...[100, 1000, 1900, 2800, 3700, 4600, 5100].map((at) => shift(at, 0.1))), 0.6);
  assert.equal(of(shift(100, 0.1), shift(200, 0.5, true)), 0.1, "one after an input is expected");
});

test("INP is the worst interaction, less one for every 50", () => {
  const of = (count: number | undefined, ...inputs: object[]) => {
    interactionCount = count;
    entries["event"] = inputs;
    entries["first-input"] = [input(1, 8)];
    measure();
    page.dispatchEvent(new Event("pagehide"));
    return sent.pop()?.["inp"];
  };
  assert.equal(of(1), 8, "a fast one is known from the first input");
  const events = [input(2, 300), input(2, 80), input(0, 900), input(3, 200), input(4, 100)];
  assert.equal(of(49, ...events), 300, "one interaction is several events, and a hover is none");
  assert.equal(of(50, ...events), 200);
  assert.equal(of(100, ...events), 100);
  assert.equal(of(5000, ...events), 8);
  assert.equal(of(undefined, ...events), 300, "how many there were isn't known");
  const many = Array.from({ length: 1000 }, (_, n) => input(n + 1, n + 40));
  assert.equal(of(1000, ...many), 1030, "only the 10 slowest are remembered");
});

test("what the browser can't tell is left out, and never 0", () => {
  const leave = () => page.dispatchEvent(new Event("pagehide"));
  supported = ["largest-contentful-paint"];
  measure();
  leave();
  assert.deepEqual(numbers(), [{ lcp: 1235, inp: undefined, cls: undefined }]);
  supported = ["layout-shift", "event"];
  entries["paint"] = [];
  measure();
  leave();
  assert.equal(sent.length, 1, "nothing was painted yet");
  entries["paint"] = [{}];
  leave();
  assert.deepEqual(numbers()[1], { lcp: undefined, inp: undefined, cls: 0 });
});

test("a page that was hidden while it loaded has no LCP from then on", () => {
  // Safari and Firefox may not say when a page was hidden.
  page.visibilityState = "hidden";
  measure();
  page.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(sent, [], "nobody saw it");
  see("visible");
  see("hidden");
  assert.deepEqual(numbers(), [{ lcp: undefined, inp: undefined, cls: 0 }]);
  // Chromium does, also of the time before this script ran.
  page.visibilityState = "visible";
  entries["visibility-state"] = [
    { name: "visible", startTime: 0 },
    { name: "hidden", startTime: 800 },
  ];
  measure();
  see("hidden");
  assert.equal(numbers()[1]?.lcp, 500);
});

test("a page that is hidden before anything is painted has no LCP either", () => {
  measure();
  entries["paint"] = [];
  see("hidden");
  assert.deepEqual(sent, []);
  // It is opened after minutes, in a browser that doesn't say when it was hidden.
  see("visible");
  entries["paint"] = [{}];
  entries["largest-contentful-paint"] = [{ startTime: 1e9 }];
  see("hidden");
  assert.deepEqual(numbers(), [{ lcp: undefined, inp: undefined, cls: 0 }]);
});

test("a page that was prepared before it was opened counts from then", () => {
  Object.assign(page, { visibilityState: "hidden", prerendering: true });
  entries["visibility-state"] = [{ name: "hidden", startTime: 0 }];
  measure();
  entries["navigation"] = [{ activationStart: 1000 }];
  see("visible");
  see("hidden");
  assert.equal(numbers()[0]?.lcp, 235);
});

test("a page that was prepared and then opened in the background has no LCP", () => {
  for (const state of ["hidden", "visible"]) {
    Object.assign(page, { visibilityState: "hidden", prerendering: true });
    entries["visibility-state"] = [{ name: "hidden", startTime: 0 }];
    measure();
    entries["navigation"] = [{ activationStart: 1000 }];
    Object.assign(page, { visibilityState: state, prerendering: false });
    page.dispatchEvent(new Event("prerenderingchange"));
    // Somebody looks at it after minutes.
    see("visible");
    entries["largest-contentful-paint"] = [{ startTime: 300_000 }];
    entries["visibility-state"].push({ name: "hidden", startTime: 400_000 });
    see("hidden");
  }
  assert.deepEqual(
    numbers().map(({ lcp }) => lcp),
    [undefined, 299_000],
  );
});

test("the kind of device", () => {
  const of = (userAgent: string, maxTouchPoints = 5) => {
    define("navigator", { userAgent, maxTouchPoints });
    measure();
    page.dispatchEvent(new Event("pagehide"));
    return sent.pop()?.["device"];
  };
  assert.equal(of("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile/15E148 Safari/604.1"), "phone");
  assert.equal(of("Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/140 Mobile Safari"), "phone");
  assert.equal(of("Mozilla/5.0 (Linux; Android 15; SM-X910) Chrome/140 Safari"), "tablet");
  assert.equal(of("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari"), "tablet");
  assert.equal(of("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari", 0), "desktop");
  assert.equal(of("Mozilla/5.0 (Windows NT 10.0) Chrome/140", 10), "desktop");
});
