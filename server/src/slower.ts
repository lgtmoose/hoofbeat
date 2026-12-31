import { setImmediate } from "node:timers/promises";
import { oneLine } from "./grouping.ts";
import { dropping } from "./noise.ts";
import { sameEnv, type Deploy, type Event, type Store } from "./store.ts";
import { say } from "./speed-pages.ts";
import { about, share } from "./trace-pages.ts";
import { above, change, inSteps, nameOf, OTHER_RELEASES, type Counted } from "./traces.ts";
import { isFastAgain, MAIN_RELEASE, PAGE_OWNERS, slowerOf, type Speeds } from "./vitals.ts";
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
/** The most endpoints, and pages, that are told for one deploy. How many more there are is said. */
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

/** When the error with this owner was marked as fixed. */
type Fixed = Map<number, number>;

interface One {
  id: number;
  name: string;
  service?: string;
  /** The device of a page. */
  place?: string;
}
interface Found extends One {
  /** The first hour that was judged. */
  from: number;
  said: string;
  count: number;
}

/** What is compared: endpoints, or pages on one device each. */
interface Subject<T> {
  table: "endpoints" | "pages";
  /** Its bit in the column `told` of a deploy. Pages can have enough loads long after endpoints. */
  told: 1 | 2;
  /** The owner of its errors is minus the sum of this and its ID. */
  owners: number;
  /** What says which deploys belong together. */
  by: "service" | "release";
  /** Which deploys close to the one ?3 can be the cause as well. */
  near: string;
  /** Those of a project and environment that ran since an hour, and that no deploy but this one can
   * have made worse: ?4 is its service or release, and ?5 are those of the ones close to it. */
  chosen: string;
  /** Which deploys can be the one that runs now, for the endpoint or page ?3. */
  runs: string;
  sum: (store: Store, ...where: [number, number, number, string?, ...string[]]) => T;
  count: (of: T) => number;
  /** What is worse since a release, if anything. */
  says: (release: string, now: T, after: T[], before: T[]) => string | undefined;
  /** Whether that is over. The title says what was told. */
  isOver: (now: T, was: T, title: string) => boolean;
}
const ENDPOINTS: Subject<Counted> = {
  table: "endpoints",
  told: 1,
  owners: 0,
  by: "service",
  near: "1",
  chosen: `SELECT id, name, service FROM endpoints WHERE project = ?1 AND env = ?2 AND last >= ?3
    AND ?4 IN ('', service)
    AND NOT EXISTS (SELECT 1 FROM json_each(?5) WHERE value IN ('', service))`,
  runs: "service IN ('', (SELECT service FROM endpoints WHERE id = ?3))",
  sum: (store, ...where) => store.traces.sum(...where),
  count: ({ requests }) => requests,
  says: (release, now, after, before) => {
    const what = worse(after, before);
    if (!what) return undefined;
    const [was = now] = before
      .filter(isEnough)
      .toSorted((a, b) => valueOf(b, what) - valueOf(a, what));
    const words = (of: Counted) => (what === "failed" ? share(of) : about(of[what]));
    const [how, is] = {
      failed: ["fails more often", `about ${words(now)} of its requests`],
      p50: ["is slower", `typically about ${words(now)}`],
      p95: ["is slower", `1 in 20 takes over about ${words(now)}`],
    }[what] as [string, string];
    return sentence(how, release, is, words(was));
  },
  isOver,
};
/** They don't say of which service they are, so any other deploy can be the cause, or run now. Those
 * of the same release are one rollout, and only the first of them is told. */
const PAGES: Subject<Speeds> = {
  table: "pages",
  told: 2,
  owners: PAGE_OWNERS,
  by: "release",
  near: "(id < ?3 OR name_of(release) <> (SELECT name_of(release) FROM deploys WHERE id = ?3))",
  chosen: `SELECT id, name, ' on ' || device || 's' AS place FROM pages
    WHERE project = ?1 AND env = ?2 AND last >= ?3
      AND NOT EXISTS (SELECT 1 FROM json_each(?5))`,
  runs: `(${MAIN_RELEASE}) IN ('', name_of(release))`,
  sum: (store, ...where) => store.vitals.sum(...where),
  count: ({ loads }) => loads,
  says: (release, now, after, before) => {
    const [vital, was] = slowerOf(after, before) ?? [];
    if (!vital || !was) return undefined;
    const [how, is] = vital === "lcp" ? ["loads slower", "takes"] : ["answers slower", "waits"];
    const over = `1 in 4 ${is} over about ${say(vital, now[vital].p75)}`;
    return sentence(how!, release, over, say(vital, was.p75));
  },
  isOver: (now, was, title) =>
    isFastAgain(now, was, title.includes(" answers slower since ") ? "inp" : "lcp"),
};

/** Such as "is slower since 1.4.2: typically about 510 ms, and at most 120 ms before". */
function sentence(how: string, release: string, is: string, was: string): string {
  // The longest that is told apart is "> 46 s", and the shortest "< 1 ms".
  const since = is.replace(/(over )?about > /, "over ");
  const before = was === "0%" ? "none" : `at most ${was.replace("< ", "")}`;
  return `${how} since ${short(release).slice(0, 50)}: ${since}, and ${before} before`;
}

/**
 * Tells once when endpoints are clearly slower, or fail clearly more often, since a deploy, or
 * pages load or answer slower for their visitors, and closes that when it is over. Once an hour is
 * enough, as all is counted by the hour. It is judged as it was when the last whole hour ended, so a
 * deploy is always seen before the next one takes its place.
 */
export async function compareEndpoints(store: Store, now: number): Promise<void> {
  const end = endOf(now);
  if (store.meta("slower") === String(end)) return;
  const isLeftOpen = (error: unknown) => console.error("What is slower can't be closed:", error);
  await close(store, ENDPOINTS, now).catch(isLeftOpen);
  await close(store, PAGES, now).catch(isLeftOpen);
  const deploys = store.rows(
    "SELECT * FROM deploys WHERE coalesce(told, 0) < 3 AND time BETWEEN ? AND ?",
    end - (MOST + 1) * HOUR,
    end,
  ) as unknown as Deploy[];
  const marked = store.rows(
    "SELECT owner, changed FROM issues WHERE owner < 0 AND status = 'fixed' AND changed > ?",
    end - (MOST + 1) * HOUR,
  ) as { owner: number; changed: number }[];
  const fixed: Fixed = new Map(marked.map(({ owner, changed }) => [owner, changed]));
  for (const deploy of deploys) {
    // There can be many in a day, so others get their turn in between.
    await setImmediate();
    if (store.isClosing) return;
    await compare(store, deploy, now, fixed);
  }
  // One that failed is tried again in the next hour, and not every minute.
  if (!store.isClosing) await store.write(() => store.meta("slower", String(end)));
}

async function compare(store: Store, deploy: Deploy, now: number, fixed: Fixed) {
  if (!spansOf(deploy.time, now)) return;
  const failed = (error: unknown) => {
    console.error(`What ran before and after ${deploy.release} can't be compared:`, error);
    return [];
  };
  const endpoints = await slower(store, ENDPOINTS, deploy, now, fixed).catch(failed);
  const pages = await slower(store, PAGES, deploy, now, fixed).catch(failed);
  // Some weren't looked at when Hoofbeat stops. Written together, they are one message.
  if ((endpoints.length || pages.length) && !store.isClosing)
    await store
      .write(() => {
        tell(store, ENDPOINTS, deploy, endpoints, now);
        tell(store, PAGES, deploy, pages, now);
      })
      .catch(failed);
}

/** Whether no deploy before had this name: for pages, also none of another service. */
const isNewOf = <T>(store: Store, { by }: Subject<T>, deploy: Deploy) =>
  hasNewName(store, by === "service" ? deploy : { ...deploy, service: "" }, nameOf);

/** Reads the numbers of one from before a deploy. Its own version can have run on a few
 * machines for days, unless its name is that of one before. */
const beforeOf = <T>(store: Store, subject: Subject<T>, deploy: Deploy) => {
  const { sum } = subject;
  const only = isNewOf(store, subject, deploy) ? ["release <> ?", nameOf(deploy.release)] : [];
  return (id: number, [from, to]: Span) => sum(store, id, from, to, ...only);
};

/** Reads those from after it. Another version can still run somewhere, and "other" can be any. */
const sinceOf =
  <T>(store: Store, { sum }: Subject<T>, release: string, id: number) =>
  ([from, to]: Span) =>
    sum(
      store,
      id,
      from,
      to,
      `release IN ('', ?) AND release <> '${OTHER_RELEASES}'`,
      nameOf(release),
    );

/** Those that got worse, the most used one first. */
async function slower<T>(
  store: Store,
  subject: Subject<T>,
  deploy: Deploy,
  until: number,
  fixed: Fixed,
): Promise<Found[]> {
  const { id, project, env, release, time } = deploy;
  if (isTold(store, subject, id)) return [];
  // What is deployed later, or was shortly before, can be the cause where it runs.
  const others = store.rows(
    `SELECT DISTINCT ${subject.by} AS one FROM deploys
     WHERE project = ?1 AND same_env(env) = ?2 AND id <> ?3 AND time > ?4 AND time < ?5 AND ${subject.near}`,
    project,
    sameEnv(env),
    id,
    time - APART * HOUR,
    endOf(until),
  );
  const chosen = store.rows(
    subject.chosen,
    project,
    sameEnv(env),
    Math.ceil(time / HOUR),
    deploy[subject.by],
    JSON.stringify(others.map(({ one }) => one)),
  ) as unknown as One[];
  const sumBefore = beforeOf(store, subject, deploy);
  // Many can still have had the version before that open, which hides that this one was slow already.
  const hasOwn = subject.by === "release" && !isNewOf(store, subject, deploy);
  const all = await inSteps(chosen, (one): Found | undefined => {
    if (store.isClosing) return undefined;
    const spans = spansOf(time, until, fixed.get(-one.id - subject.owners));
    if (!spans) return undefined;
    const { after, before } = spans;
    const since = sinceOf(store, subject, release, one.id);
    const now = since([after[0]![0], after[2]![1]]);
    const day = sumBefore(one.id, before[0]!);
    // Most end here. The day before must have enough, or nobody knows what is usual.
    if (!subject.says(release, now, [now], [day])) return undefined;
    const known = [day, ...before.slice(1).map((span) => sumBefore(one.id, span))];
    if (hasOwn) known.push(...before.map(since));
    const said = subject.says(release, now, after.map(since), known);
    return said ? { ...one, from: after[0]![0], said, count: subject.count(now) } : undefined;
  });
  return all.flatMap((one) => one ?? []).sort((a, b) => b.count - a.count);
}

/** Whether it was told what got worse with a deploy, or the deploy is gone. */
const isTold = <T>(store: Store, { told }: Subject<T>, deploy: number) =>
  !store.rows("SELECT 1 FROM deploys WHERE id = ? AND coalesce(told, 0) & ? = 0", deploy, told)
    .length;

function tell<T>(store: Store, subject: Subject<T>, deploy: Deploy, found: Found[], now: number) {
  const { id, project, env, release } = deploy;
  // Another server can have told it by now.
  if (!found.length || isTold(store, subject, id)) return;
  const rules = store.filters(project).flatMap(({ rule, off }) => (off ? [] : rule));
  // Read once, as there can be many of both.
  const all = store.rows(
    "SELECT owner, env, status, changed, releases FROM issues WHERE project = ? AND owner < 0",
    project,
  );
  const issues = new Map(all.map((issue) => [issue["owner"], issue]));
  const events = found.flatMap((one): { owner: number; event: Event; said: string }[] => {
    const owner = -one.id - subject.owners;
    // Before it is cut: half a secret can't be recognised. Anyone with the public key can choose it.
    const name = store.redactData(oneLine(one.name)).slice(0, 70);
    const said = `${name}${one.place ?? ""} ${one.said}`;
    const event: Event = {
      time: now,
      kind: "error",
      type: "Slower",
      env: env,
      release,
      level: "warning",
      message: said,
      // Nobody else can know it, and send an error that this one would be counted under.
      data: { format: "check", fingerprint: [store.secret(`slower ${-owner}`)] },
    };
    if (one.service) event.service = one.service;
    const known = issues.get(owner);
    if (known) event.env = String(known["env"]);
    // One that is open is known, and one that somebody ignored is not wanted. It can have been marked
    // as fixed since it was compared.
    const isNews =
      !known ||
      (known["status"] === "fixed" &&
        Number(known["changed"]) <= one.from * HOUR &&
        !(JSON.parse(String(known["releases"])) as string[]).includes(release));
    return isNews && !dropping(event, rules) ? [{ owner, event, said }] : [];
  });
  const more = events.length - MAX_TOLD;
  for (const [index, { owner, event, said }] of events.slice(0, MAX_TOLD).entries()) {
    const [issue = 0] = store.addEvents(project, [event], { isOwn: true });
    // It stays closed in the moment that it was fixed. An hour later, this is tried again.
    if (store.issue(issue)?.status !== "open") continue;
    const others = !index && more > 0 ? `, and ${more} more ${subject.table} got worse` : "";
    store.run(
      "UPDATE issues SET title = ?, deploy = ?, sure = 1, owner = ? WHERE id = ?",
      said + others,
      id,
      owner,
      issue,
    );
    store.run("UPDATE deploys SET told = coalesce(told, 0) | ? WHERE id = ?", subject.told, id);
  }
}

/**
 * Closes what is over: a whole day of the release that runs now is as the one before the deploy that
 * was told. Less than a day would leave out the hours in which it is slow. What can't be judged stays
 * open, and so does what a person opened again.
 */
async function close<T>(store: Store, subject: Subject<T>, now: number) {
  const { table, owners } = subject;
  const open = store.rows(
    `SELECT issues.id, title, ${table}.id AS one, deploy
     FROM issues JOIN ${table} ON ${table}.id = -owner - ${owners}
     WHERE status = 'open' AND owner < 0 AND (changed IS NULL OR changed < back)`,
  ) as { id: number; title: string; one: number; deploy: number }[];
  const last = endOf(now) / HOUR - 1;
  const done = await inSteps(open, ({ id, title, one, deploy }) => {
    const [told] = store.rows("SELECT * FROM deploys WHERE id = ?", deploy) as unknown as Deploy[];
    if (!told) return [];
    // Until a day after a deploy, most loads can be from before it.
    const [runs] = store.rows(
      `SELECT * FROM deploys WHERE project = ?1 AND same_env(env) = ?2 AND id >= ?4 AND ${subject.runs}
       ORDER BY time DESC, id DESC LIMIT 1`,
      told.project,
      sameEnv(told.env),
      one,
      deploy,
    ) as unknown as Deploy[];
    if (!runs || last - 23 < Math.ceil(runs.time / HOUR)) return [];
    const day = sinceOf(store, subject, runs.release, one)([last - 23, last]);
    const end = Math.floor(told.time / HOUR) - 1;
    return subject.isOver(day, beforeOf(store, subject, told)(one, [end - 23, end]), title)
      ? id
      : [];
  });
  const over = done.flat();
  if (over.length)
    await store.write(() => {
      for (const id of over)
        if (store.issue(id)?.status === "open") store.resolve(id, "fixed", "Hoofbeat", now);
    });
}
