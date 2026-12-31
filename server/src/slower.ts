import { setImmediate } from "node:timers/promises";
import { oneLine } from "./grouping.ts";
import { dropping } from "./noise.ts";
import { sameEnv, type Deploy, type Event, type Store } from "./store.ts";
import { about, share } from "./trace-pages.ts";
import { above, change, inSteps, nameOf, OTHER_RELEASES, type Counted } from "./traces.ts";
import { short } from "./web.ts";
import { hasNewName } from "./worse.ts";

const HOUR = 3_600_000;
/** The counts of an hour are read this long after it, as spans can come a little late. */
const LATE = 5 * 60_000;
/** How many whole hours after a deploy are compared. More than a day would run into its own start. */
const FEWEST = 3;
const MOST = 23;
/** Of two deploys this close, nobody knows which one it was. In hours. */
const APART = 3;
/** The most endpoints that are told for one deploy. How many more there are is said. */
const MAX_TOLD = 10;

/** What a time needs to say something: with fewer, a few slow ones by chance would be an alert. */
const MIN_REQUESTS = 100;
const MIN_MORE = 10;
/** What can get worse, and the smallest differences that people feel: a share of the requests, and
 * milliseconds. */
const FELT = { failed: 0.01, p50: 100, p95: 100 };
type Kind = keyof typeof FELT;
const valueOf = (of: Counted, what: Kind) =>
  what === "failed" ? of.failed / of.requests : (of[what] ?? 0);
/** The share that failed, or that took longer than half of them, or 95%, did before. */
const slowOf = (of: Counted, was: Counted, what: Kind) =>
  (what === "failed" ? of.failed : above(of, was, what === "p50" ? 0.5 : 0.95)) / of.requests;
/** Whether no more got slow than stopped failing. Failures are often fast, so that can be a repair. */
const isRepair = (now: Counted, was: Counted, what: Kind) =>
  slowOf(now, was, what) - slowOf(was, was, what) <=
  valueOf(was, "failed") - valueOf(now, "failed");
/** How many of these there are for each other one. */
const odds = (share: number) => share / (1 - share);

/**
 * Whether these are at least twice as many, and enough to be no chance. A time alone can jump when
 * little changed: with 4.5% that always take 2 seconds, 95% of all are fast, and with 6% they aren't.
 */
function hasMore(now: Counted, was: Counted, what: Kind): boolean {
  const [is, before] = [slowOf(now, was, what), slowOf(was, was, what)];
  return odds(is) >= 2 * odds(before) && (is - before) * now.requests >= MIN_MORE;
}

/**
 * What is clearly worse in every part of the time after than in every time before, if anything. A
 * time before with too few requests says nothing, so the caller decides which one must have enough.
 */
export function worse(after: Counted[], before: Counted[]): Kind | undefined {
  const known = before.filter(isEnough);
  if (!known.length || !after.every(isEnough)) return undefined;
  return (Object.keys(FELT) as Kind[]).find((what) =>
    after.every((now) =>
      known.every(
        (was) =>
          change(now, was, what) > 0 &&
          hasMore(now, was, what) &&
          !isRepair(now, was, what) &&
          valueOf(now, what) - valueOf(was, what) >= FELT[what],
      ),
    ),
  );
}
/** Whether nothing is worse any more, by less than what is told: at most half as much again. */
export const isOver = (now: Counted, was: Counted) =>
  isEnough(now) &&
  isEnough(was) &&
  (Object.keys(FELT) as Kind[]).every((what) => {
    const [is, before] = [valueOf(now, what), valueOf(was, what)];
    return (
      is - before < FELT[what] ||
      is <= 1.5 * before ||
      odds(slowOf(now, was, what)) <= 1.5 * odds(slowOf(was, was, what))
    );
  });
const isEnough = ({ requests }: Counted) => requests >= MIN_REQUESTS;

/** When the last whole hour ended whose counts are read. */
const endOf = (now: number) => Math.floor((now - LATE) / HOUR) * HOUR;
/** The first and the last hour of a time. */
type Span = [from: number, to: number];

/** Which hours are compared with which, after a deploy and until `now`. Nothing when it is too
 * early or too late to say something. What was marked as fixed since then is judged from there. */
export function spansOf(
  deploy: number,
  now: number,
  fixed = 0,
): { after: Span[]; before: Span[] } | undefined {
  // The hour of the deploy has some of both, so it is in none.
  const first = Math.ceil(Math.max(deploy, fixed) / HOUR);
  const last = endOf(now) / HOUR - 1;
  const count = last - first + 1;
  if (count < FEWEST || last - Math.ceil(deploy / HOUR) >= MOST) return undefined;
  const at = (part: number) => first + Math.floor((part * count) / 3);
  const end = Math.floor(deploy / HOUR) - 1;
  return {
    // Slow in only one part is a cold start, or came from something later.
    after: [0, 1, 2].map((part) => [at(part), at(part + 1) - 1]),
    before: [
      [end - 23, end],
      // It can have begun before the deploy, or come every day or week at this time.
      [end, end],
      [end - 2, end],
      [first - 24, last - 24],
      [first - 168, last - 168],
    ],
  };
}

/** When the error of an endpoint was marked as fixed. */
type Fixed = Map<number, number>;

interface Found {
  id: number;
  name: string;
  service: string;
  /** The first hour that was judged. */
  from: number;
  what: Kind;
  now: Counted;
  was: Counted;
}

/**
 * Tells once when endpoints are clearly slower, or fail clearly more often, since a deploy, and
 * closes that when it is over. Once an hour is enough, as requests are counted by the hour. All is
 * judged as it was when the last whole hour ended, so a deploy is always seen before the next one
 * takes its place.
 */
export async function compareEndpoints(store: Store, now: number): Promise<void> {
  const end = endOf(now);
  if (store.meta("slower") === String(end)) return;
  await close(store, now).catch((error: unknown) =>
    console.error("What is slower can't be closed:", error),
  );
  const deploys = store.rows(
    "SELECT * FROM deploys WHERE told IS NULL AND time BETWEEN ? AND ?",
    end - (MOST + 1) * HOUR,
    end,
  ) as unknown as Deploy[];
  const marked = store.rows(
    "SELECT -owner AS id, changed FROM issues WHERE owner < 0 AND status = 'fixed' AND changed > ?",
    end - (MOST + 1) * HOUR,
  ) as { id: number; changed: number }[];
  const fixed: Fixed = new Map(marked.map(({ id, changed }) => [id, changed]));
  for (const deploy of deploys) {
    // There can be many in a day, so others get their turn in between.
    await setImmediate();
    if (store.isClosing) return;
    await compare(store, deploy, now, fixed).catch((error: unknown) =>
      console.error(`The endpoints before and after ${deploy.release} can't be compared:`, error),
    );
  }
  // One that failed is tried again in the next hour, and not every minute.
  if (!store.isClosing) await store.write(() => store.meta("slower", String(end)));
}

async function compare(store: Store, deploy: Deploy, now: number, fixed: Fixed) {
  const found = spansOf(deploy.time, now) ? await slower(store, deploy, now, fixed) : [];
  // Some weren't looked at when Hoofbeat stops.
  if (found.length && !store.isClosing) await store.write(() => tell(store, deploy, found, now));
}

/** Reads the numbers of an endpoint from before a deploy. Its own version can have run on a few
 * machines for days, unless its name is that of one before. */
const beforeOf = (store: Store, deploy: Deploy) => {
  const only = hasNewName(store, deploy, nameOf) ? ["release <> ?", nameOf(deploy.release)] : [];
  return (id: number, [from, to]: Span) => store.traces.sum(id, from, to, ...only);
};

/** Reads those from after it. Another version can still run somewhere, and "other" can be any. */
const sinceOf =
  (store: Store, release: string, id: number) =>
  ([from, to]: Span) =>
    store.traces.sum(
      id,
      from,
      to,
      `release IN ('', ?) AND release <> '${OTHER_RELEASES}'`,
      nameOf(release),
    );

/** Those that got worse, the one with the most requests first. */
async function slower(store: Store, deploy: Deploy, until: number, fixed: Fixed): Promise<Found[]> {
  const { id, project, env, service, release, time } = deploy;
  // What is deployed later, or was shortly before, can be the cause where it runs.
  const others = store.rows(
    `SELECT DISTINCT service FROM deploys
     WHERE project = ? AND same_env(env) = ? AND id <> ? AND time > ? AND time < ?`,
    project,
    sameEnv(env),
    id,
    time - APART * HOUR,
    endOf(until),
  );
  const endpoints = store.rows(
    `SELECT id, name, service FROM endpoints
     WHERE project = ?1 AND env = ?2 AND last >= ?3 AND ?4 IN ('', service)
       AND NOT EXISTS (SELECT 1 FROM json_each(?5) WHERE value IN ('', service))`,
    project,
    sameEnv(env),
    Math.ceil(time / HOUR),
    service,
    JSON.stringify(others.map((one) => one["service"])),
  ) as unknown as Pick<Found, "id" | "name" | "service">[];
  const sumBefore = beforeOf(store, deploy);
  const all = await inSteps(endpoints, (endpoint): Found | undefined => {
    if (store.isClosing) return undefined;
    const spans = spansOf(time, until, fixed.get(endpoint.id));
    if (!spans) return undefined;
    const { after, before } = spans;
    const since = sinceOf(store, release, endpoint.id);
    const now = since([after[0]![0], after[2]![1]]);
    const day = sumBefore(endpoint.id, before[0]!);
    // Most end here. The day before must have enough, or nobody knows what is usual.
    if (!worse([now], [day])) return undefined;
    const known = [day, ...before.slice(1).map((span) => sumBefore(endpoint.id, span))].filter(
      isEnough,
    );
    const what = worse(after.map(since), known);
    if (!what) return undefined;
    const [was = day] = known.toSorted((a, b) => valueOf(b, what) - valueOf(a, what));
    return { ...endpoint, from: after[0]![0], what, now, was };
  });
  return all.flatMap((one) => one ?? []).sort((a, b) => b.now.requests - a.now.requests);
}

/** Such as "GET /cart is slower since 1.4.2: typically about 510 ms, and at most 120 ms before". */
function says({ name, what, now, was }: Found, release: string): string {
  const words = (of: Counted) => (what === "failed" ? share(of) : about(of[what]));
  const [how, is] = {
    failed: ["fails more often", `about ${words(now)} of its requests`],
    p50: ["is slower", `typically about ${words(now)}`],
    p95: ["is slower", `1 in 20 takes over about ${words(now)}`],
  }[what];
  // The longest that is told apart is "> 46 s", and the shortest "< 1 ms".
  const since = is!.replace(/(over )?about > /, "over ");
  const before = words(was) === "0%" ? "none" : `at most ${words(was).replace("< ", "")}`;
  return `${name.slice(0, 70)} ${how} since ${short(release).slice(0, 50)}: ${since}, and ${before} before`;
}

function tell(store: Store, deploy: Deploy, found: Found[], now: number) {
  const { id, project, env, release } = deploy;
  // It can be gone by now, and another server can have told it.
  if (!store.rows("SELECT 1 FROM deploys WHERE id = ? AND told IS NULL", id).length) return;
  const rules = store.filters(project).flatMap(({ rule, off }) => (off ? [] : rule));
  // Read once, as there can be many of both.
  const all = store.rows(
    "SELECT owner, env, status, changed, releases FROM issues WHERE project = ? AND owner < 0",
    project,
  );
  const issues = new Map(all.map((issue) => [issue["owner"], issue]));
  const events = found.flatMap((one): (Found & { event: Event; said: string })[] => {
    // Before it is cut: half a secret can't be recognised. Anyone with the public key can choose it.
    const said = says({ ...one, name: store.redactData(oneLine(one.name)) }, release);
    const event: Event = {
      time: now,
      kind: "error",
      type: "Slower",
      env: env,
      release,
      level: "warning",
      message: said,
      // Nobody else can know it, and send an error that this one would be counted under.
      data: { format: "check", fingerprint: [store.secret(`slower ${one.id}`)] },
    };
    if (one.service) event.service = one.service;
    const known = issues.get(-one.id);
    if (known) event.env = String(known["env"]);
    // One that is open is known, and one that somebody ignored is not wanted. It can have been marked
    // as fixed since it was compared.
    const isNews =
      !known ||
      (known["status"] === "fixed" &&
        Number(known["changed"]) <= one.from * HOUR &&
        !(JSON.parse(String(known["releases"])) as string[]).includes(release));
    return isNews && !dropping(event, rules) ? [{ ...one, event, said }] : [];
  });
  const more = events.length - MAX_TOLD;
  for (const [index, { id: endpoint, event, said }] of events.slice(0, MAX_TOLD).entries()) {
    const [issue = 0] = store.addEvents(project, [event], { isOwn: true });
    // It stays closed in the moment that it was fixed. An hour later, this is tried again.
    if (store.issue(issue)?.status !== "open") continue;
    const others = !index && more > 0 ? `, and ${more} more endpoints got worse` : "";
    store.run(
      "UPDATE issues SET title = ?, deploy = ?, sure = 1, owner = ? WHERE id = ?",
      said + others,
      id,
      -endpoint,
      issue,
    );
    store.run("UPDATE deploys SET told = 1 WHERE id = ?", id);
  }
}

/**
 * Closes what is over: a whole day of the release that runs now is as the one before the deploy that
 * was told. Less than a day would leave out the hours in which it is slow. What can't be judged stays
 * open, and so does what a person opened again.
 */
async function close(store: Store, now: number) {
  const place = `deploys.project = issues.project AND same_env(deploys.env) = same_env(issues.env)
    AND deploys.service IN ('', endpoints.service)`;
  const open = store.rows(
    `SELECT issues.id, endpoints.id AS endpoint, deploy AS told,
       (SELECT id FROM deploys WHERE ${place} ORDER BY time DESC, id DESC LIMIT 1) AS latest
     FROM issues JOIN deploys AS told ON told.id = deploy JOIN endpoints ON endpoints.id = -owner
     WHERE status = 'open' AND owner < 0 AND (changed IS NULL OR changed < back)`,
  ) as Record<"id" | "endpoint" | "told" | "latest", number>[];
  const last = endOf(now) / HOUR - 1;
  const done = await inSteps(open, ({ id, endpoint, ...ids }) => {
    const [told, runs] = [ids.told, ids.latest].map(
      (one) => store.rows("SELECT * FROM deploys WHERE id = ?", one)[0] as unknown as Deploy,
    );
    if (!told || !runs || last - 23 < Math.ceil(runs.time / HOUR)) return [];
    const day = sinceOf(store, runs.release, endpoint)([last - 23, last]);
    const end = Math.floor(told.time / HOUR) - 1;
    return isOver(day, beforeOf(store, told)(endpoint, [end - 23, end])) ? id : [];
  });
  const over = done.flat();
  if (over.length)
    await store.write(() => {
      for (const id of over)
        if (store.issue(id)?.status === "open") store.resolve(id, "fixed", "Hoofbeat", now);
    });
}
