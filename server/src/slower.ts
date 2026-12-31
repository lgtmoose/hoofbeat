import { describe } from "./grouping.ts";
import { dropping } from "./noise.ts";
import { sameEnv, type Deploy, type Event, type Store } from "./store.ts";
import { about, share } from "./trace-pages.ts";
import { change, inSteps, nameOf, type Numbers } from "./traces.ts";
import { short } from "./web.ts";

const HOUR = 3_600_000;
/** The counts of an hour are read this long after it, as spans can come a little late. */
const LATE = 5 * 60_000;
/** How many whole hours after a deploy are compared. More than a day would run into its own start. */
const FEWEST = 3;
const MOST = 23;
/** Of two deploys this close, nobody knows which one it was. In hours. */
const APART = 3;
/** A new version can run this many hours before its deploy is reported. */
const EARLY = 2;
/** The most endpoints that are told for one deploy. How many more there are is said. */
const MAX_TOLD = 10;

/** What a time needs to say something: with fewer, a few slow ones by chance would be an alert. */
const MIN_REQUESTS = 100;
const MIN_FAILED = 10;
/** What can get worse, and the smallest differences that people feel: a share of the requests, and
 * milliseconds. */
const FELT = { failed: 0.01, p50: 100, p95: 100 };
type Kind = keyof typeof FELT;
const valueOf = (of: Numbers, what: Kind) =>
  what === "failed" ? of.failed / of.requests : (of[what] ?? 0);

/**
 * What is clearly worse in every part of the time after than in every time before, if anything. A
 * time before with too few requests says nothing, so the caller decides which one must have enough.
 */
export function worse(after: Numbers[], before: Numbers[]): Kind | undefined {
  const known = before.filter(isEnough);
  if (!known.length || !after.every(isEnough)) return undefined;
  return (Object.keys(FELT) as Kind[]).find((what) =>
    after.every((now) =>
      known.every(
        (was) =>
          change(now, was, what) > 0 &&
          (what !== "failed" || now.failed >= MIN_FAILED) &&
          valueOf(now, what) - valueOf(was, what) >= FELT[what],
      ),
    ),
  );
}
const isEnough = ({ requests }: Numbers) => requests >= MIN_REQUESTS;

/** The first and the last hour of a time. */
type Span = [from: number, to: number];

/** Which hours are compared with which, after a deploy and until `now`. Nothing when it is too
 * early or too late to say something. */
export function spansOf(
  deploy: number,
  now: number,
): { after: Span[]; before: Span[] } | undefined {
  // The hour of the deploy has some of both, so it is in none.
  const [first, last] = [Math.ceil(deploy / HOUR), Math.floor((now - LATE) / HOUR) - 1];
  const count = last - first + 1;
  if (count < FEWEST || count > MOST) return undefined;
  const at = (part: number) => first + Math.floor((part * count) / 3);
  const end = Math.floor(deploy / HOUR) - 1;
  return {
    // Slow in only one part is a cold start, or came from something later.
    after: [0, 1, 2].map((part) => [at(part), at(part + 1) - 1]),
    before: [
      [end - 23, end],
      // It can have begun before the deploy, or come every day or week at this time.
      [end - 2, end],
      [first - 24, last - 24],
      [first - 168, last - 168],
    ],
  };
}

interface Found {
  id: number;
  name: string;
  service: string;
  what: Kind;
  now: Numbers;
  was: Numbers;
}

/**
 * Tells once when endpoints are clearly slower, or fail clearly more often, since a deploy, and
 * closes that when it is over. Once an hour is enough, as requests are counted by the hour.
 */
export async function compareEndpoints(store: Store, now: number): Promise<void> {
  const hour = String(Math.floor((now - LATE) / HOUR));
  if (store.meta("slower") === hour) return;
  await store.write(() => store.meta("slower", hour));
  await close(store, now);
  const deploys = store.rows(
    `SELECT * FROM deploys WHERE time BETWEEN ?1 AND ?2 AND NOT EXISTS (
       SELECT 1 FROM deploys AS other WHERE other.project = deploys.project AND other.id <> deploys.id
         AND same_env(other.env) = same_env(deploys.env)
         AND (other.service IN ('', deploys.service) OR deploys.service = '')
         AND other.time > deploys.time - ${APART * HOUR})
       AND NOT EXISTS (SELECT 1 FROM issues WHERE deploy = deploys.id AND owner < 0)`,
    now - (MOST + 2) * HOUR,
    now,
  ) as unknown as Deploy[];
  for (const deploy of deploys) {
    const spans = spansOf(deploy.time, now);
    if (!spans) continue;
    const found = await slower(store, deploy, spans);
    if (store.isClosing) return;
    if (found.length) await store.write(() => tell(store, deploy, found, now));
  }
}

/** Reads the numbers of an endpoint from before a deploy, without those of its own version. */
const beforeOf =
  (store: Store, { release, time }: Pick<Deploy, "release" | "time">, id: number) =>
  ([from, to]: Span) => {
    const only = `(release <> ? OR hour < ${Math.floor(time / HOUR) - EARLY})`;
    return store.traces.sum(id, from, to, only, nameOf(release));
  };

/** Those that got worse, the one with the most requests first. */
async function slower(
  store: Store,
  deploy: Deploy,
  { after, before }: { after: Span[]; before: Span[] },
): Promise<Found[]> {
  const { project, env, service, release } = deploy;
  const endpoints = store.rows(
    `SELECT id, name, service FROM endpoints
     WHERE project = ? AND env = ? AND last >= ? AND ? IN ('', service)`,
    project,
    sameEnv(env),
    after[0]![0],
    service,
  ) as unknown as Pick<Found, "id" | "name" | "service">[];
  const all = await inSteps(endpoints, (endpoint): Found | undefined => {
    if (store.isClosing) return undefined;
    // Another version can still run somewhere.
    const since = ([from, to]: Span) =>
      store.traces.sum(endpoint.id, from, to, "release IN ('', ?)", nameOf(release));
    const until = beforeOf(store, deploy, endpoint.id);
    const now = since([after[0]![0], after[2]![1]]);
    const day = until(before[0]!);
    // Most end here. The day before must have enough, or nobody knows what is usual.
    if (!worse([now], [day])) return undefined;
    const known = [day, ...before.slice(1).map(until)].filter(isEnough);
    const what = worse(after.map(since), known);
    if (!what) return undefined;
    const [was = day] = known.toSorted((a, b) => valueOf(b, what) - valueOf(a, what));
    return { ...endpoint, what, now, was };
  });
  return all.flatMap((one) => one ?? []).sort((a, b) => b.now.requests - a.now.requests);
}

/** Such as "GET /cart is slower since 1.4.2: typically about 510 ms, and at most 120 ms before". */
function says({ name, what, now, was }: Found, release: string): string {
  const words = (of: Numbers) => (what === "failed" ? share(of) : about(of[what]));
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
  const isTold = "SELECT 1 FROM issues WHERE deploy = ? AND owner < 0";
  if (!store.rows("SELECT 1 FROM deploys WHERE id = ?", id).length || store.rows(isTold, id).length)
    return;
  const rules = store.filters(project).flatMap(({ rule, off }) => (off ? [] : rule));
  // Spelled as the app does, because quiet environments go by that.
  const [spelled] = store.rows(
    `SELECT env FROM (SELECT env, project FROM jobs UNION ALL SELECT env, project FROM issues)
     WHERE project = ? AND same_env(env) = same_env(?) LIMIT 1`,
    project,
    env,
  );
  const events = found.flatMap((one): (Found & { event: Event; said: string })[] => {
    const said = says(one, release);
    const event: Event = {
      time: now,
      kind: "error",
      type: "Slower",
      env: String(spelled?.["env"] ?? env),
      release,
      level: "warning",
      message: said,
      // Nobody else can know it, and send an error that this one would be counted under.
      data: { format: "check", fingerprint: [store.secret(`slower ${one.id}`)] },
    };
    if (one.service) event.service = one.service;
    const [known] = store.rows(
      "SELECT env, status, releases FROM issues WHERE project = ? AND same_env(env) = same_env(?) AND hash = ?",
      project,
      env,
      describe(event).hash,
    );
    if (known) event.env = String(known["env"]);
    // One that is open is known, and one that somebody ignored is not wanted.
    const isNews =
      !known ||
      (known["status"] === "fixed" &&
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
  }
}

/** Closes what is over: in the last hours, it was as in the same hours of the day before the deploy. */
async function close(store: Store, now: number) {
  const open = store.rows(
    `SELECT issues.id, -owner AS endpoint, deploys.release, deploys.time
     FROM issues JOIN deploys ON deploys.id = deploy WHERE status = 'open' AND owner < 0`,
  ) as { id: number; endpoint: number; release: string; time: number }[];
  const last = Math.floor((now - LATE) / HOUR) - 1;
  const done = await inSteps(open, ({ id, endpoint, ...deploy }) => {
    const [first, end] = [Math.ceil(deploy.time / HOUR), Math.floor(deploy.time / HOUR) - 1];
    const back = Math.ceil((last - end) / 24) * 24;
    // With few requests, it takes more hours to know.
    for (const count of [FEWEST, 6, MOST]) {
      const from = Math.max(first, last - count + 1);
      const recent = store.traces.sum(endpoint, from, last);
      const before: Span[] = [
        [from - back, last - back],
        [end - 23, end],
      ];
      const was = before.map(beforeOf(store, deploy, endpoint)).find(isEnough);
      if (was && isEnough(recent)) return worse([recent], [was]) ? [] : id;
    }
    return [];
  });
  const over = done.flat();
  if (over.length)
    await store.write(() => {
      for (const id of over)
        if (store.issue(id)?.status === "open") store.resolve(id, "fixed", "Hoofbeat", now);
    });
}
