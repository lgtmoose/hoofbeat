// Checks that count events: tells when they stop, or when there are more or fewer than usual. Also
// those of a metric, which tell when it is too high or too low.
import type { Result, Site } from "./checks.ts";
import { EVERY, isOver, numbersOf, merge, PART, STATS } from "./metrics.ts";
import { duration, maintenanceOf, nextDue, type JobConfig } from "./rules.ts";
import type { Event, Job, Store } from "./store.ts";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
/** Is it about what arrives here? Such a check asks no address. */
export const isWatched = (kind: Site["kind"] | null) => kind === "events" || kind === "metric";
/** What was sent now can still be on its way, and SDKs collect some before they send them. */
const DELAY = MINUTE;
/** How many weeks say what is usual. With the 30 days of a preview, all are within the usual 90. */
const WEEKS = 4;
const SHOWN = 30 * DAY;

/** The windows of one check: how many events each has, 0 being the last. */
interface Counted {
  countAt: (index: number) => number;
  /** From here on, events are deleted already. */
  gone: number;
  /** Was it planned that some would be missing then? */
  isClosed: (index: number) => boolean;
}
/** Around a day or half of one, it is another part of the week. */
const nearOf = (minutes: number) => (minutes <= 120 ? [-1, 0, 1] : [0]);

/** What is usual, from the same time on the same weekday, and shortly before and after it. */
function usual({ countAt, gone, isClosed }: Counted, minutes: number) {
  const perWeek = (7 * DAY) / (minutes * MINUTE);
  const near = nearOf(minutes);
  const weeks = Array.from({ length: WEEKS }, (_, week) => (week + 1) * perWeek)
    .filter((same) => same + (near.at(-1) as number) < gone)
    .map((same) => near.map((step) => same + step).filter((index) => !isClosed(index)))
    .filter((open) => open.length)
    .map((open) => open.map(countAt));
  if (weeks.filter((all) => all.some(Boolean)).length < 2) return undefined;
  // Before the first of them, nothing was sent yet.
  const first = weeks.findLastIndex((all) => all.some(Boolean));
  const known = weeks.slice(0, first + 1).flat();
  known.sort((a, b) => a - b);
  // As many on each side as a week has, so that one bad week doesn't count.
  const most = Math.max(...weeks.map((all) => all.length));
  const cut = first > 1 ? Math.min(most, Math.floor((known.length - 1) / 2)) : 0;
  const [from, to] = [known[cut] as number, known[known.length - 1 - cut] as number];
  // Hardly ever any, as at night.
  if (!to) return undefined;
  // By chance alone, a number is rarely further off than four times its square root.
  const spread = Math.max(to - from, 4 * Math.sqrt(to + 1), to / 3);
  return { from, to, low: from - spread, high: to + spread };
}

/** As a person reads it, and never long enough to be taken for the number of a card. */
const show = (value: number) =>
  Math.abs(value) < 1e12 ? String(value) : Number(value.toPrecision(12)).toExponential();

/** What a reason told about: too few, too many, or something else. */
function kindOf(reason = "") {
  if (/^(No|Only) /.test(reason)) return "few";
  return /^(Over )?-?\d/.test(reason) ? "many" : "other";
}
const isStop = (reason?: string) => kindOf(reason) === "few";

/**
 * What is wrong with the count of the last window. Without a reason, nobody can say: `before` is
 * what was wrong until now. `part` is about how much of the window went by before they stopped. With
 * limits, nobody knows how many are usual, so that is its start.
 */
function judge(
  { expect = "some", least = 0, most = Infinity, minutes = 60 }: Site,
  counted: Counted,
  before?: string,
): { reason?: string; part?: number } | undefined {
  const count = counted.countAt(0);
  const start = `${count || "No"} event${count === 1 ? "" : "s"} in ${duration(minutes * 60)}`;
  const few = count ? `Only ${start}` : start;
  if (expect === "some") return count ? undefined : { reason: start, part: 0 };
  if (expect === "limits") {
    if (count < least) return { reason: `${few}, expected at least ${least}`, part: 0 };
    return count > most ? { reason: `${start}, expected at most ${most}` } : undefined;
  }
  const known = usual(counted, minutes);
  if (known && (count < known.low || count > known.high)) {
    const range = known.from === known.to ? known.to : `${known.from} to ${known.to}`;
    return {
      reason: `${count < known.low ? few : start}, usually ${range} at this time of the week`,
      ...(count < known.low && { part: count / known.from }),
    };
  }
  // It isn't over because the night or closed hours began, but when about as many as usual arrive. What
  // was wrong by another rule, such as "some", doesn't count.
  const was = isStop(before) && /( in .*), usually (\d+)/.exec(before ?? "");
  // That number is only right for as many minutes.
  const old = was && start.endsWith(was[1] as string) ? Number(was[2]) : 1;
  // Halfway to the usual ones is enough, or it would stay open when there are a few less from now on.
  // The few that still arrived can be as usual in a quiet hour, so there it takes clearly more.
  const still = Number(/^Only (\d+)/.exec(before ?? "")?.[1] ?? 0);
  const quiet = known?.from ? Math.max(known.from, 3 * still) : old;
  const need = known && known.low > 0 ? (known.low + known.from) / 2 : quiet;
  return was && count < need ? {} : undefined;
}

/** What the address of such a check looks for. */
export const searchOf = (url: string) => Object.fromEntries(new URL(url).searchParams);

/** Counts the events in windows before `end`, of which 0 is the last. */
async function tally(
  store: Store,
  { project, env, site, config }: Job,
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
  const old = Math.max(store.cutUntil(project, env), Number(store.meta("pruned") ?? 0));
  const gone = Math.floor((end - old) / size);
  const closed = new Set<number>();
  // From the oldest on, as the next planned time is known until it is over.
  for (const [from, to] of config.maintenance ? indexes : [])
    for (let index = to; index >= from; index--) {
      // Working out the next planned time takes long, and a preview needs thousands of them.
      if (index % 10 === 0) await new Promise((resolve) => setImmediate(resolve));
      if (isPlanned(config, end - (index + 1) * size, end - index * size)) closed.add(index);
    }
  return {
    counts,
    countAt: (index: number) => counts.get(index) ?? 0,
    gone,
    isClosed: (index: number) => closed.has(index),
    size,
  };
}

/** Planned work, or a time when Hoofbeat was down, explains why some are missing. */
const isPlanned = (config: JobConfig, from: number, to: number) =>
  (maintenanceOf(config, from)?.from ?? Infinity) < to;

/**
 * When a window that begins at `start` or later can be counted, without any planned time in it.
 * That of a metric begins with a whole part of 5 minutes.
 */
export function nextRoom(
  config: JobConfig,
  minutes: number,
  start: number,
  isMetric = false,
): number | undefined {
  const step = isMetric ? PART : 1;
  // A moment more, as a count takes some time.
  const length = minutes * MINUTE + (isMetric ? PART : MINUTE) + DELAY;
  // Each step reads every part of the setting, in 0.1 ms. Frequent work may leave only the weekend.
  const most = 4000 / (config.maintenance ?? "").split(/[;\n]/).length;
  for (let [at, tries] = [start, 0]; tries < most; tries++) {
    const from = Math.ceil(at / step) * step;
    const next = maintenanceOf(config, from);
    if (!next || next.from >= from + length) return from + minutes * MINUTE + DELAY;
    at = next.until;
  }
  return undefined;
}

/** How long the counting took says nothing, so a run without a number has none. */
const none = { seconds: 0, certificates: [], hasSent: false, metrics: {} };
/** What is wrong until now. */
const reasonOf = ({ state: { status, reason } }: Job) =>
  status === "failing" ? reason : undefined;

/** When Hoofbeat was last back after it was down. */
const outageOf = (store: Store) => Number(store.meta("outage") ?? 0);

/** Says what is wrong since `start`, unless something else explains it. */
function tell(
  job: Job,
  now: number,
  start: number,
  found: { reason: string; broke: number; metrics?: Record<string, number> },
  /** Until when some can be missing. With `isSum`, they came later, all at once. */
  lost: number,
  isSum = false,
): Result {
  const { reason: problem, broke, metrics } = found;
  const before = reasonOf(job);
  const { calm = 0, quiet } = job.state;
  const over = quiet ? Math.min(quiet, now) : calm;
  const isExplained =
    (lost > start && (isStop(problem) || isSum)) ||
    over > start ||
    isPlanned(job.config, start, now);
  const all = { ...none, ...(metrics && { metrics }) };
  // Too many are over when they stop. It counts again soon, and that alerts, as it is another trouble.
  if (!isExplained && before && kindOf(before) !== kindOf(problem))
    return { ...all, isOther: true };
  if (!isExplained) return { ...all, problem, broke };
  const { minutes = 60, kind } = job.site as Site;
  const room = nextRoom(job.config, minutes, Math.max(lost, over, start), kind === "metric");
  return { ...all, again: room ?? null };
}

/** Runs a check of a metric: one number of the last whole parts of 5 minutes. */
export async function measure(store: Store, job: Job): Promise<Result> {
  const { url, minutes = 60, least = -Infinity, most = Infinity } = job.site as Site;
  const now = Date.now();
  const last = Math.floor((now - DELAY) / PART) - 1;
  const first = last + 1 - (minutes * MINUTE) / PART;
  const { stat: given, label, ...only } = searchOf(url);
  const { project, env } = job;
  const where = { ...only, project, env };
  const start = first * PART;
  // Some are sent once a day, and one of those can be late or get lost.
  const week = now - 7 * DAY;
  const fail = (problem: string) => ({ ...none, problem });
  const isGone = (one: string) => one === EVERY || label!.startsWith(`${one}=`);
  if (label && store.metrics.list(week, where, now).some(({ leftOut }) => leftOut.some(isGone)))
    return fail(
      `The label ${label.split("=")[0]} had too many values, so it is left out for a week and can't be checked`,
    );
  const [known] = store.metrics.list(week, { ...where, label }, now);
  const outage = outageOf(store);
  if (!known) {
    // Also when its address is wrong, and what is right would never be found out.
    const reason = `No numbers of ${[...Object.values(only), label].filter(Boolean).join(", ")} came in a week`;
    // Most come at least once a day, so there is time for that after an outage.
    return tell(job, now, start, { reason, broke: week }, outage + DAY);
  }
  const all = store.metrics.list(start, { ...where, label }, now);
  const { name, kind, unit } = all[0] ?? known;
  if (all.some((one) => one.kind !== kind || one.unit !== unit))
    return fail(
      `${name} is sent with several kinds or units, so add both to its address, such as &kind=gauge&unit=ms`,
    );
  const stat = given ?? (Object.keys(STATS[kind])[0] as string);
  const sets = all.flatMap((one) => one.sets);
  const course = await store.metrics.course(sets, first, last, 1);
  const point = merge(course.values());
  const exact = numbersOf(kind, point)[stat];
  // Three times 0.1 is a little more than 0.3.
  const value = exact ? Number(exact.toPrecision(12)) : (exact ?? null);
  if (exact === undefined && all.length) return fail(`${name} is a ${kind}, which has no ${stat}`);
  if (value === null && point.count)
    return fail(`${name} has no boundaries, so nobody knows its ${stat}`);
  // It would never say anything, also when nothing comes any more.
  if (
    (kind === "counter" || stat === "count") &&
    least <= 0 &&
    most === Infinity &&
    least > -Infinity
  )
    return fail(
      `The ${stat} of ${name} is never below 0, so the lowest that is right must be more`,
    );
  const time = `in ${duration(minutes * 60)}`;
  // Short, but on the same side of the limits.
  const sideOf = (one: number) => [one < least, one > most].join();
  const short = Array.from({ length: 7 }, (_, n) => Number((value ?? 0).toPrecision(6 + n)));
  const shown = show(short.find((one) => sideOf(one) === sideOf(value ?? 0)) ?? 0);
  const metrics = value === null ? undefined : { [stat]: value };
  // Nobody knows how high it is then, so it is never too low.
  const over = isOver(point, stat);
  // Nothing at all is never too high.
  const few = value === null ? "No value" : `Only ${shown} for the ${stat}`;
  const isFew = least > -Infinity && !over && (value ?? -Infinity) < least;
  const reason = isFew
    ? `${few} of ${name} ${time}, expected at least ${show(least)}`
    : most < Infinity &&
      (over || (value ?? -Infinity) > most) &&
      `${over ? "Over " : ""}${shown} for the ${stat} of ${name} ${time}, expected at most ${show(most)}`;
  if (reason) {
    // What apps counted while Hoofbeat was down came right after it. Is it too high without that too?
    const back = Math.floor(outage / PART);
    const rest = [...course].filter(([part]) => part !== back && part !== back + 1);
    const own = numbersOf(kind, merge(rest.map(([, one]) => one)))[stat] ?? 0;
    const isSum = (stat === "sum" || stat === "count") && !(own > most);
    const lost = outage + (isSum ? PART : 0);
    // Too many are over when they stop, and what caused it is mostly near the end.
    const broke = isFew ? start : (last + 1) * PART;
    const found = { reason, broke, ...(metrics && { metrics }) };
    return tell(job, now, start, found, lost, isSum);
  }
  return { ...none, ...(metrics && { metrics }) };
}

/** Runs a check of events. `slow` keeps since when one can't be counted, and when it was last tried. */
export async function countEvents(
  store: Store,
  job: Job,
  slow: Map<number, [since: number, last: number]>,
): Promise<Result> {
  const site = job.site as Site;
  const now = Date.now();
  const end = now - DELAY;
  const before = reasonOf(job);
  // A backup or another query can be the reason, so only what goes on is told.
  const wait = (problem: string): Result => {
    const [first, last] = slow.get(job.id) ?? [now, now];
    // After a pause or a change, it is something new.
    const every = (nextDue(job.config, now) ?? now) - now;
    const since = now - last > every + 15 * MINUTE ? now : first;
    slow.set(job.id, [since, now]);
    if (kindOf(before) !== "other" || now - since < 60 * MINUTE)
      return { ...none, again: now + MINUTE };
    return { ...none, problem };
  };
  // Without those that still wait for the event database, there would be too few.
  if (!(await store.isCaughtUp()))
    return wait("The newest events can't be counted: more arrive than Hoofbeat can store in time");
  const { minutes = 60 } = site;
  const near = nearOf(minutes);
  const past = Array.from({ length: WEEKS }, (_, week): [number, number] => {
    const same = ((week + 1) * 7 * DAY) / (minutes * MINUTE);
    return [same + (near[0] as number), same + (near.at(-1) as number)];
  });
  try {
    const counted = await tally(store, job, end, [
      [0, 0],
      ...(site.expect === "usual" ? past : []),
    ]);
    slow.delete(job.id);
    const metrics = { events: counted.countAt(0) };
    const found = judge(site, counted, before);
    if (!found) return { ...none, metrics };
    if (!found.reason) return { ...none, again: null };
    const start = end - counted.size;
    const broke = start + (found.part ?? 1) * counted.size;
    // Or some were deleted to make room.
    const lost = Math.max(outageOf(store), store.cutUntil(job.project, job.env));
    return tell(job, now, start, { reason: found.reason, broke, metrics }, lost);
  } catch (error) {
    if (!isTooMuch(error)) throw error;
    return wait("Counting the events took too long. Choose fewer minutes");
  }
}

/** Did the event database need too long, or too much memory? */
export const isTooMuch = (error: unknown) => /INTERRUPT|Out of Memory/.test(String(error));

export interface Preview {
  /** The first window that was looked at. */
  since: number;
  /** When it would have alerted, the newest first. */
  alerts: { time: number; reason: string }[];
}

/** When this check would have alerted in the last 30 days, looking once at each window. Undefined
 * when there is too little to say it. */
export async function preview(store: Store, job: Job, now: number): Promise<Preview | undefined> {
  const site = job.site as Site;
  const end = now - DELAY;
  const size = (site.minutes ?? 60) * MINUTE;
  await store.flushSoon();
  const all = (SHOWN + (site.expect === "usual" ? WEEKS * 7 * DAY : 0)) / size;
  const { counts, countAt, gone, isClosed } = await tally(store, job, end, [[0, all]]);
  if (!counts.size) return undefined;
  // Before the first event, it would only say that there is none.
  const first = Math.min(SHOWN / size, gone, Math.max(...counts.keys()) + 1) - 1;
  // The check itself looks more often, so its failures in a row can be within one of these.
  const next = nextDue(job.config, now) ?? 0;
  const every = (nextDue(job.config, next) ?? next) - next;
  const most = 1 + Math.round(((job.config.failures - 1) * every) / size);
  const alerts: Preview["alerts"] = [];
  let bad = 0;
  let last: string | undefined;
  let since: number | undefined;
  for (let index = first; index >= 0; index--) {
    // With 5 minutes at a time, there are thousands.
    if (index % 100 === 0) await new Promise((resolve) => setImmediate(resolve));
    const until = end - index * size;
    if (isClosed(index)) continue;
    const counted = {
      countAt: (before: number) => countAt(index + before),
      gone: gone - index,
      isClosed: (before: number) => isClosed(index + before),
    };
    if (!since && site.expect === "usual" && !usual(counted, size / MINUTE)) continue;
    since ??= until - size;
    const found = judge(site, counted, bad >= most ? last : undefined);
    if (found && !found.reason) continue;
    const reason = found?.reason;
    // Too many that turn into too few are another alert. See `isOther`.
    if (reason && bad >= most && kindOf(last) !== kindOf(reason)) bad = most - 1;
    last = reason;
    bad = reason ? bad + 1 : 0;
    if (reason && bad === most) alerts.unshift({ time: until, reason });
  }
  return since ? { since, alerts } : undefined;
}
