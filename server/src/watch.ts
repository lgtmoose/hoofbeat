// Checks that count events: tells when they stop, or when there are more or fewer than usual.
import type { Result, Site } from "./checks.ts";
import { duration, maintenanceOf, type JobConfig } from "./rules.ts";
import type { Event, Job, Store } from "./store.ts";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
/** What was sent now can still be on its way, and SDKs collect some before they send them. */
const DELAY = MINUTE;
/** How many weeks say what is usual. With the 30 days of a preview, all are within the usual 90. */
const WEEKS = 4;
const SHOWN = 30 * DAY;

/** The share of the numbers, on each side, that is left out: one bad week must not count. */
const CUT = 0.25;

/** What is usual, from the same time on the same weekday, and an hour or so around it. */
function usual(countAt: (index: number) => number, perWeek: number) {
  const weeks = Array.from({ length: WEEKS }, (_, week) =>
    [-1, 0, 1].map((near) => countAt((week + 1) * perWeek + near)),
  );
  // Before the first of them, nothing was sent yet, or it is deleted.
  const known = weeks.slice(0, weeks.findLastIndex((all) => all.some(Boolean)) + 1).flat();
  if (known.length < 6) return undefined;
  known.sort((a, b) => a - b);
  const cut = Math.round((known.length - 1) * CUT);
  const [from, to] = [known[cut] as number, known[known.length - 1 - cut] as number];
  // By chance alone, a number is rarely further off than four times its square root.
  const spread = Math.max(to - from, 4 * Math.sqrt(to + 1), to / 3);
  return { from, to, low: from - spread, high: to + spread };
}

/** What is wrong with the count of a window that ends at `end`. `countAt(1)` is the one before it. */
function judge(
  { expect = "some", least = 0, most = Infinity, minutes = 60 }: Site,
  { timezone }: JobConfig,
  countAt: (index: number) => number,
  end: number,
): string | undefined {
  const count = countAt(0);
  const start = `${count || "No"} event${count === 1 ? "" : "s"} in ${duration(minutes * 60)}`;
  if (expect === "some") return count ? undefined : start;
  if (expect === "limits") {
    if (count < least) return `${start}, expected at least ${least}`;
    return count > most ? `${start}, expected at most ${most}` : undefined;
  }
  const known = usual(countAt, (7 * DAY) / (minutes * MINUTE));
  if (!known || (count >= known.low && count <= known.high)) return undefined;
  const range = known.from === known.to ? known.to : `${known.from} to ${known.to}`;
  const day = new Intl.DateTimeFormat("en", { timeZone: timezone, weekday: "long" }).format(end);
  return `${start}, usually ${range} at this time on a ${day}`;
}

/** What the address of such a check looks for. */
export const searchOf = (url: string) => Object.fromEntries(new URL(url).searchParams);

/** Counts the events in windows before `end`, of which 0 is the last. */
async function tally(
  store: Store,
  { project, env, site }: Job,
  end: number,
  indexes: [from: number, to: number][],
) {
  const { url, minutes = 60 } = site as Site;
  const { kind, ...search } = searchOf(url);
  const size = minutes * MINUTE;
  const ranges = indexes.map(
    ([from, to]) => [end - (to + 1) * size + 1, end - from * size] as const,
  );
  const wanted = { ...search, kind: kind as Event["kind"] | undefined, project, env };
  const counts = await store.tally(wanted, size, end, ranges);
  return { counts, countAt: (index: number) => counts.get(index) ?? 0, size };
}

/** Planned work, or a time when Hoofbeat was down, explains why some are missing. */
const isPlanned = (config: JobConfig, from: number, to: number) =>
  (maintenanceOf(config, from)?.from ?? Infinity) < to;

/** Does a planned time that comes back leave enough for one count? */
export function hasRoom(config: JobConfig, minutes: number, now: number): boolean {
  let start = now;
  while (start < now + 15 * DAY) {
    const next = maintenanceOf(config, start);
    if (!next || next.from >= start + minutes * MINUTE) return true;
    start = next.until;
  }
  return false;
}

/** Runs such a check. */
export async function countEvents(store: Store, job: Job): Promise<Result> {
  const site = job.site as Site;
  const now = Date.now();
  const end = now - DELAY;
  const none = { seconds: 0, certificates: [], hasSent: false };
  // Without those that still wait for the event database, there would be too few.
  if (!(await store.isCaughtUp())) throw new Error("The newest events can't be counted yet.");
  const perWeek = (7 * DAY) / ((site.minutes ?? 60) * MINUTE);
  const past = Array.from({ length: WEEKS }, (_, week): [number, number] => {
    const same = (week + 1) * perWeek;
    return [same - 1, same + 1];
  });
  try {
    const { countAt, size } = await tally(store, job, end, [
      [0, 0],
      ...(site.expect === "usual" ? past : []),
    ]);
    const problem = judge(site, job.config, countAt, end);
    const isExplained =
      Number(store.meta("outage") ?? 0) > end - size || isPlanned(job.config, end - size, now);
    return {
      ...none,
      metrics: { events: countAt(0) },
      ...(problem && (isExplained ? { isUnsure: true } : { problem })),
    };
  } catch (error) {
    if (!String(error).includes("INTERRUPT")) throw error;
    return { ...none, problem: "Counting the events took too long. Choose fewer minutes" };
  }
}

export interface Preview {
  /** The first window that was looked at. */
  since: number;
  /** When it would have alerted, the newest first. */
  alerts: { time: number; reason: string }[];
}

/** When this check would have alerted in the last 30 days, looking once at each window. */
export async function preview(store: Store, job: Job, now: number): Promise<Preview | undefined> {
  const site = job.site as Site;
  const end = now - DELAY;
  const size = (site.minutes ?? 60) * MINUTE;
  await store.flushSoon();
  const all = (SHOWN + WEEKS * 7 * DAY) / size;
  const { counts, countAt } = await tally(store, job, end, [[0, all]]);
  if (!counts.size) return undefined;
  // Before the first event, it would only say that there is none.
  const first = Math.min(SHOWN / size - 1, Math.max(...counts.keys()));
  const alerts: Preview["alerts"] = [];
  let bad = 0;
  for (let index = first; index >= 0; index--) {
    const until = end - index * size;
    if (isPlanned(job.config, until - size, until)) continue;
    const reason = judge(site, job.config, (before) => countAt(index + before), until);
    bad = reason ? bad + 1 : 0;
    if (reason && bad === job.config.failures) alerts.unshift({ time: until, reason });
  }
  return { since: end - (first + 1) * size, alerts };
}
