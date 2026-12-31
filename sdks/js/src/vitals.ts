// How fast a page was for its visitor: LCP, INP and CLS, as web.dev defines them. They are sent once,
// when the page is first hidden or left. What the browser can't tell is left out.
import { current, platform, quietly, warn } from "./core.ts";

/** What the browser says of a paint, a shift or an input. */
interface Entry extends PerformanceEntry {
  value: number;
  hadRecentInput: boolean;
  interactionId?: number;
}

/** Roughly. An iPad calls itself a Mac, but a Mac can't be touched. */
function deviceOf({ userAgent, maxTouchPoints }: Navigator): string {
  const isPad = /iPad|Tablet|Android(?!.*Mobile)/i.test(userAgent);
  if (isPad || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return "tablet";
  return /Mobi/i.test(userAgent) ? "phone" : "desktop";
}

export function measure(named?: (path: string) => string | undefined): void {
  // Of the page that was loaded, whatever a single-page app shows by the time it is left.
  const { pathname: path } = location;
  const { target, settings } = current();
  const device = deviceOf(navigator);
  if (!target) return;
  const isHidden = () => document.visibilityState === "hidden";
  let wasSeen = !isHidden();
  // A page that is prepared before somebody opens it is hidden too, and its time starts then.
  let hiddenFirst = wasSeen || (document as { prerendering?: boolean }).prerendering ? Infinity : 0;
  // Such as in a tab in the background. What is painted then can be minutes later.
  let wasOpenedHidden = false;
  document.addEventListener("prerenderingchange", () => (wasOpenedHidden = isHidden()));

  const paints: number[] = [];
  let [cls, group, first, last] = [0, 0, 0, -Infinity];
  /** The slowest interactions: how long each took, by its ID. */
  const slow = new Map<number, number>();
  const ends: (() => void)[] = [];
  const observe = (type: string, read: (entry: Entry) => void) => {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) return false;
    const all = (entries: PerformanceEntry[]) => (entries as Entry[]).forEach(read);
    const observer = new PerformanceObserver((list) => all(list.getEntries()));
    const options = { type, buffered: true, durationThreshold: 40 };
    observer.observe(options);
    ends.push(() => {
      all(observer.takeRecords());
      observer.disconnect();
    });
    return true;
  };
  // The browser says nothing more after the first input.
  observe("largest-contentful-paint", ({ startTime }) => paints.push(startTime));
  const knowsShifts = observe("layout-shift", ({ startTime, value, hadRecentInput }) => {
    if (hadRecentInput) return;
    // Shifts less than a second apart are one group, for 5 seconds at most. The worst one counts.
    if (startTime - last >= 1000 || startTime - first >= 5000) [group, first] = [0, startTime];
    last = startTime;
    group += value;
    cls = Math.max(cls, group);
  });
  const interact = ({ interactionId: id, duration }: Entry) => {
    if (!id) return;
    slow.set(id, Math.max(duration, slow.get(id) ?? 0));
    if (slow.size > 10) slow.delete([...slow].reduce((a, b) => (b[1] < a[1] ? b : a))[0]);
  };
  observe("event", interact);
  // Also when it took less than the 40 ms above.
  observe("first-input", interact);

  const send = () => {
    for (const end of ends) end();
    const entriesOf = (type: string) =>
      performance.getEntriesByType(type) as (PerformanceEntry & { activationStart?: number })[];
    const opened = entriesOf("navigation")[0]?.activationStart ?? 0;
    // Not every browser knows this. Without it, the page can have been hidden before this ran.
    const hidden =
      entriesOf("visibility-state").find((one) => one.name === "hidden" && one.startTime >= opened)
        ?.startTime ?? hiddenFirst;
    const paint = wasOpenedHidden ? undefined : paints.filter((time) => time < hidden).pop();
    // The worst, without one for every 50 interactions.
    const { interactionCount = 0 } = performance as { interactionCount?: number };
    const times = [...slow.values()].sort((a, b) => b - a);
    const inp = times[Math.min(Math.floor(interactionCount / 50), times.length - 1)];
    const numbers = {
      lcp: paint === undefined ? paint : Math.max(0, Math.round(paint - opened)),
      inp,
      cls: knowsShifts ? Math.round(cls * 1e4) / 1e4 : undefined,
    };
    if (Object.values(numbers).every((value) => value === undefined)) return;
    let page: string | undefined;
    try {
      page = named?.(path);
    } catch (error) {
      warn(`can't name the page: ${String(error)}`);
    }
    const { env, release } = settings;
    const place = { path, page, device, env, release };
    // As plain text and without headers, or the browser would first ask the server whether it may.
    void platform
      .fetch(`${target.origin}/v1/vitals?key=${target.key}`, {
        method: "POST",
        body: JSON.stringify({ ...place, ...numbers }),
        keepalive: true,
      })
      .catch(() => undefined);
  };
  const leave = quietly(({ type, timeStamp }: Event) => {
    if (type !== "pagehide" && !isHidden()) wasSeen = true;
    // Before anything was painted, there is nothing to say.
    else if (wasSeen && performance.getEntriesByType("paint").length) {
      // Only once, also if the page is shown again.
      removeEventListener("pagehide", leave);
      removeEventListener("visibilitychange", leave);
      send();
    } else hiddenFirst = Math.min(hiddenFirst, timeStamp);
  });
  addEventListener("pagehide", leave);
  addEventListener("visibilitychange", leave);
}
