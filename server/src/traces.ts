// Counts every request that a trace tells of, and keeps the details of only a few. The counts are
// in SQLite, one row for each endpoint, hour and release. The details are events of the kind "trace".
import { setImmediate } from "node:timers/promises";
import { MAX_DATA, sameEnv, type Event, type Filter, type Store } from "./store.ts";

/** Where something comes from. */
export interface Place {
  env: string;
  service?: string | undefined;
  release?: string | undefined;
}

export interface Span {
  /** Its own ID, a dash and that of its parent, if it has one. */
  ids: string;
  name: string;
  /** Milliseconds from the first span that came with it. */
  at: number;
  ms: number;
  failed?: true;
  /** Counted as a request of an endpoint. */
  request?: true;
  attributes: Record<string, unknown>;
  /** How many more it had. */
  leftOut?: number;
}

interface Request {
  /** The method and the pattern of the address, such as "GET /orders/:id". */
  endpoint: string;
  time: number;
  ms: number;
  hasFailed: boolean;
}

/** What one sender said of a trace at once. */
export interface TracePart extends Place {
  trace: string;
  time: number;
  requests: Request[];
  /** Their details, which are made only for what is kept. */
  spans: ((clean: <T>(value: T) => T) => Span)[];
}

const HOUR = 3_600_000;
/** The most that one request adds to the total time. Anyone can send a longer one. */
const MAX_MS = 24 * HOUR;
/** In hours. */
const WEEK = 168;
/** The most endpoints that a project may use in a day. A name with an ID in it would make more. */
const MAX_ENDPOINTS = 1000;
/** The most releases of an endpoint in an hour, and the most characters of one. */
const MAX_RELEASES = 10;
const MAX_RELEASE = 100;
/** The name of a release, as it is counted. */
export const nameOf = (release: string) => release.slice(0, MAX_RELEASE).toWellFormed();
/**
 * The most rows of an endpoint in 24 hours, enough for 2 releases in each. After that, an hour adds
 * only one, and one for the release that was deployed last. Anyone with the public key could fill the disk otherwise.
 */
const MAX_ROWS = 48;
/** Each kind of counts: the table of what is counted, that of its hours, what links the two, and
 * which of its rows go sooner. */
const TABLES = [
  ["endpoints", "requests", "endpoint", "FALSE"],
  ["pages", "vitals", "page", "FALSE"], // See vitals.ts.
  ["series", "points", "series", "part >= 0 AND hour < unixepoch() / 3600 - 48"], // See metrics.ts.
] as const;
/** All others beyond the most endpoints, from any environment, so it has none. */
const OTHERS = "other endpoints";
/** Likewise, all other releases of an endpoint. */
export const OTHER_RELEASES = "other";
/** Of an endpoint, this many are kept each hour whatever they are, and this many that failed. */
const FIRST = 3;
const FAILED = 100;
/** One trace in so many is kept as well, by its ID, so every service keeps the same ones. */
const SHARE = 100;
/** The most parts of a trace that are read. */
export const MAX_PARTS = 200;
/** In an hour, this many more parts are kept in a project because an error was in their trace, and as
 * many because a job run was. */
const NAMED = 500;
/** The most traces of errors and job runs that a project's spans are waited for. */
const MAX_NAMED = 10_000;

/**
 * Durations are counted in 33 steps, each √2 times the one before: up to 1 ms, 1.4 ms, 2 ms and so
 * on to 46 seconds, and all above that. The middle of a step is at most 19% off.
 */
const STEPS = Array.from({ length: 33 }, (_, step) => `d${step}`);
const stepOf = (ms: number) =>
  Math.max(0, Math.min(Math.ceil(2 * Math.log2(ms)), STEPS.length - 1));
/** The step that this share of the requests doesn't go past, or -1 without any. */
export function stepAt(counts: number[], share: number): number {
  let left = Math.ceil(counts.reduce((sum, n) => sum + n, 0) * share);
  return left ? counts.findIndex((n) => (left -= n) <= 0) : -1;
}
const msAt = (step: number) => Number((2 ** ((step - 0.5) / 2)).toPrecision(3));
/** How long this share of the requests took at most, or nothing without any. */
const within = (counts: number[], share: number) => {
  const step = stepAt(counts, share);
  return step < 0 ? null : msAt(step);
};

type Row = Record<string, unknown>;
/** What a row took in all, or about that when it was counted before that was kept. */
const TOTAL = `coalesce(ms, ${STEPS.map((name, step) => `${name} * ${msAt(step)}`).join(" + ")})`;
const SUMS = [
  `sum(${TOTAL}) AS total`,
  ...["failed", ...STEPS].map((name) => `sum(${name}) AS ${name}`),
].join(", ");
/** Of some rows with counts, together. */
export function numbersOf(rows: Row[]): Numbers {
  const sum = (name: string) => rows.reduce((all, row) => all + Number(row[name]), 0);
  const counts = STEPS.map(sum);
  return {
    requests: counts.reduce((all, n) => all + n, 0),
    failed: sum("failed"),
    p50: within(counts, 0.5),
    p95: within(counts, 0.95),
    total: Math.round(sum("total")),
  };
}

export const counted = (rows: Row[]): Counted => ({
  ...numbersOf(rows),
  steps: STEPS.map((name) => rows.reduce((all, row) => all + Number(row[name]), 0)),
});

/** The requests above the step in which this share of the requests ended before. */
type Steps = Pick<Counted, "steps">;
export const above = (now: Steps, before: Steps, share: number) =>
  now.steps.slice(stepAt(before.steps, share) + 1).reduce((all, n) => all + n, 0);

/** When a release came: the hour it was first counted in, and its first deploy, if that is known. */
export interface Came {
  release: string;
  hour: number;
  deploy?: number | undefined;
}
/** Its first deploy. One that was counted before had another one, which isn't known any more. */
const deployOf = ({ hour, deploy }: Came) =>
  deploy !== undefined && deploy < (hour + 1) * HOUR ? deploy : undefined;
/** When it came, as near as is known. */
export const cameAt = (came: Came) => deployOf(came) ?? came.hour * HOUR;
/** Whether that is sure. It isn't without a name, or in the same hour without both deploys. */
export function cameBefore(a: Came, b: Came): boolean {
  if ([a, b].some(({ release }) => !release || release === OTHER_RELEASES)) return false;
  const areDeployed = deployOf(a) !== undefined && deployOf(b) !== undefined;
  const size = areDeployed ? 1 : HOUR;
  return Math.floor(cameAt(a) / size) < Math.floor(cameAt(b) / size);
}

/**
 * The release before one, of those that are told, newest first. None when one that isn't told could
 * have come in between: what got worse may be its fault. `firsts` has the first hour of them all.
 */
export function releaseBefore<T extends Came>(
  here: T,
  told: T[],
  firsts: Map<string, number>,
  deploys: Map<string, number>,
): T | undefined {
  const before = told.find((one) => cameBefore(one, here));
  const names = new Set(["", OTHER_RELEASES, ...told.map(({ release }) => release)]);
  for (const [release, hour] of before ? firsts : []) {
    if (names.has(release)) continue;
    const one = { release, hour, deploy: deploys.get(release) };
    if (!cameBefore(one, before!) && !cameBefore(here, one)) return undefined;
  }
  return before;
}

/** The fewest requests whose numbers say something. */
const MIN_REQUESTS = 50;
/**
 * Whether something got worse (1) or better (-1). A duration has to be two steps away: one can be
 * a tiny change across the border between two.
 */
export function change(now: Numbers, before: Numbers, what: "failed" | "p50" | "p95"): number {
  if (Math.min(now.requests, before.requests) < MIN_REQUESTS) return 0;
  const isMuchMore = (a: Numbers, b: Numbers) =>
    what === "failed"
      ? a.failed >= 5 && a.failed / a.requests > 2 * (b.failed / b.requests) + 0.005
      : (a[what] ?? 0) > 1.9 * (b[what] ?? 0);
  return Number(isMuchMore(now, before)) - Number(isMuchMore(before, now));
}

const placeOf = (row: Row) => ({
  id: Number(row["id"]),
  project: Number(row["project"]),
  env: String(row["env"]) || null,
  service: String(row["service"]) || null,
  endpoint: String(row["name"]),
});

/** Does something with each, and lets others get their turn after every 10 ms. */
export async function inSteps<T, R>(all: T[], work: (one: T) => R): Promise<R[]> {
  const done: R[] = [];
  let end = performance.now() + 10;
  for (const one of all) {
    done.push(work(one));
    if (performance.now() < end) continue;
    await setImmediate();
    end = performance.now() + 10;
  }
  return done;
}

/** An endpoint in the hour of a request. */
interface Hour {
  endpoint: number;
  hour: number;
  requests: number;
  failed: number;
  /** Also with those of the hour before, to know what is slow. */
  usual: number[];
  /** What is new, for each release. */
  added: Map<string, { failed: number; ms: number; steps: number[] }>;
  known: Set<string>;
  /** How many more releases it may have. */
  room: number;
}

export interface Numbers {
  requests: number;
  failed: number;
  /** In milliseconds. */
  p50: number | null;
  p95: number | null;
  /** Of all requests together. */
  total: number;
}
/** Also how many requests each step had. */
export interface Counted extends Numbers {
  steps: number[];
}
/** The numbers of some hours, by their place in time. */
export type Course = Map<number, Numbers>;

export interface Endpoint extends Numbers {
  id: number;
  project: number;
  /** None for those beyond the most, which are counted together. */
  env: string | null;
  service: string | null;
  endpoint: string;
  /** The first hour with counts of its service in this environment, as far as is known. */
  since: number;
  /** One week before, if there are counts of all of that time. */
  before?: Numbers;
}

/** A request whose details were kept. */
export interface Kept {
  trace: string;
  time: number;
  release: string;
  failed: boolean;
  ms: number | null;
}

/** How many endpoints a project used in the last 24 hours. Counted once, as it can be asked often. */
interface Today {
  used?: number;
}

/** The traces of a project's latest errors, or of its latest job runs. */
interface Named {
  /** How many parts of each were kept for that since its last error, and the hour in which the trace
   * last said that it is cut. */
  traces: Map<string, { parts: number; cut?: number }>;
  /** How many of all were, in this hour. */
  hour: number;
  parts: number;
}

export class Traces {
  #store: Store;
  #turn: Promise<unknown> = Promise.resolve();
  #named = new Map<string, Named>();
  constructor(store: Store) {
    this.#store = store;
  }

  /** An error or a job run was in this trace, so what comes of it from now on is worth keeping. */
  name(project: number, trace: string, isError: boolean) {
    const id = trace.toLowerCase();
    if (id.length !== 32) return;
    const key = `${project} ${isError}`;
    const named = this.#named.get(key) ?? { traces: new Map(), hour: 0, parts: 0 };
    this.#named.set(key, named);
    const { traces } = named;
    // After an error comes the end of what failed, so there has to be room for it.
    const one = traces.get(id) ?? { parts: 0 };
    if (isError) one.parts = 0;
    traces.delete(id); // It is the latest again.
    traces.set(id, one);
    const [oldest = ""] = traces.keys();
    if (traces.size > MAX_NAMED) traces.delete(oldest);
  }

  /** Finds room for another part of a trace that was named. Without, the trace has to say that it is
   * cut: once an hour, as what it said can be lost when a write fails. */
  #roomFor(project: number, trace: string, now: number) {
    const hour = Math.floor(now / HOUR);
    const all = [true, false].flatMap((isError) => {
      const named = this.#named.get(`${project} ${isError}`);
      const one = named?.traces.get(trace);
      if (!named || !one) return [];
      if (named.hour !== hour) Object.assign(named, { hour, parts: 0 });
      return { named, one };
    });
    // One with both counts for its error, as long as there is room for that.
    const free = all.find(({ named, one }) => named.parts < NAMED && one.parts < MAX_PARTS);
    if (free) return free;
    if (!all.length || all.some(({ one }) => one.cut === hour)) return undefined;
    for (const { one } of all) one.cut = hour;
    return "cut";
  }

  add(project: number, parts: TracePart[], now: number) {
    const hours = new Map<string, Hour>();
    const known = new Map<string, number>();
    const events: Event[] = [];
    const today: Today = {};
    let deployed: ((env: string, service: string) => string) | undefined;
    for (const { trace, time, env, service, release, requests, spans } of parts) {
      let isKept = parseInt(trace.slice(-8), 16) % SHARE === 0;
      for (const { endpoint, hasFailed, ...request } of requests) {
        // What comes much later counts now, or it could make rows for each hour of the last week.
        const current = Math.floor(now / HOUR);
        const hour = Math.max(current - 1, Math.min(Math.floor(request.time / HOUR), current));
        const key = JSON.stringify([env, service, endpoint]);
        const place = [sameEnv(env) || "production", service ?? ""] as const;
        const id = known.get(key) ?? this.#endpoint(project, ...place, endpoint, now, today);
        known.set(key, id);
        // Two names can be one endpoint.
        const found = hours.get(`${id} ${hour}`) ?? this.#hour(id, hour);
        hours.set(`${id} ${hour}`, found);
        const step = stepOf(request.ms);
        isKept ||=
          found.requests < FIRST ||
          (hasFailed && found.failed < FAILED) ||
          step > stepAt(found.usual, 0.99);
        const given = nameOf(release ?? "");
        const hasRow =
          found.known.has(given) ||
          found.room > 0 ||
          // Only without room, so few messages read them.
          given === (deployed ??= this.#deployed(project))(...place);
        const name = hasRow ? given : OTHER_RELEASES;
        if (!found.known.has(name)) found.room--;
        const added = found.added.get(name) ?? { failed: 0, ms: 0, steps: STEPS.map(() => 0) };
        found.added.set(name, added);
        added.ms += Math.min(request.ms, MAX_MS);
        found.known.add(name);
        for (const steps of [added.steps, found.usual]) steps[step]!++;
        found.requests++;
        if (hasFailed) for (const one of [added, found]) one.failed++;
      }
      // Last, so that one that is kept anyway leaves room for others.
      const room = isKept ? undefined : this.#roomFor(project, trace, now);
      if (!isKept && !room) continue;
      // One request says in which list of kept ones it is, and where: the longest that failed, or else
      // the longest. Its time is a number, so there is no secret in it.
      const [main] = requests.toSorted(
        (a, b) => Number(b.hasFailed) - Number(a.hasFailed) || b.ms - a.ms,
      );
      // As it is counted, or the page of the endpoint wouldn't find it.
      const place = { time, env: env.trim() || "production", service, release, trace };
      if (room === "cut") {
        events.push({ ...place, kind: "trace", level: "cut" });
        continue;
      }
      let says = main && {
        type: main.endpoint,
        level: main.hasFailed ? "fail" : "ok",
        message: String(Math.round(main.ms * 1000) / 1000),
      };
      let [some, left]: [Span[], number] = [[], 0];
      for (const details of spans) {
        const span = details((value) => this.#store.redactData(value));
        const size = Buffer.byteLength(JSON.stringify(span)) + 1;
        // An event that is larger would lose some of its text.
        if (size > left) {
          [some, left] = [[], MAX_DATA - 100];
          events.push({ ...place, ...says, kind: "trace", data: { format: "trace", spans: some } });
          if (room) {
            room.named.parts++;
            room.one.parts++;
          }
          // Only the first of several, or it would be listed twice.
          says = undefined;
        }
        some.push(span);
        left -= size;
      }
    }
    const names = ["endpoint", "hour", "release", "failed", "ms", ...STEPS];
    const sum = names.slice(3).map((name) => `${name} = ${name} + excluded.${name}`);
    for (const { endpoint, hour, added } of hours.values())
      for (const [release, { failed, ms, steps }] of added)
        this.#store.run(
          `INSERT INTO requests (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})
           ON CONFLICT DO UPDATE SET ${sum.join(", ")}`,
          endpoint,
          hour,
          release,
          failed,
          ms,
          ...steps,
        );
    this.#store.addEvents(project, events);
  }

  /** Says which release was deployed last where a service is. Nobody can make that up. All deploys
   * are read once, as a message can have a thousand services. */
  #deployed(project: number): (env: string, service: string) => string {
    // With max(), SQLite takes the release from the same row.
    const rows = this.#store.rows(
      "SELECT same_env(env) AS env, service, release, max(time) AS time FROM deploys WHERE project = ? GROUP BY 1, 2",
      project,
    );
    const last = new Map(rows.map((row) => [JSON.stringify([row["env"], row["service"]]), row]));
    return (env, service) => {
      const [own, all] = [service, ""].map((one) => last.get(JSON.stringify([env, one])));
      const found = Number(own?.["time"] ?? 0) > Number(all?.["time"] ?? 0) ? own : all;
      return nameOf(String(found?.["release"] ?? OTHER_RELEASES));
    };
  }

  #hour(endpoint: number, hour: number): Hour {
    const rows = this.#store.rows(
      "SELECT * FROM requests WHERE endpoint = ? AND hour BETWEEN ? AND ?",
      endpoint,
      hour - 1,
      hour,
    );
    const usual = STEPS.map((step) => rows.reduce((sum, row) => sum + Number(row[step]), 0));
    const own = rows.filter((row) => row["hour"] === hour);
    const [day] = this.#store.rows(
      "SELECT count(*) AS n FROM requests WHERE endpoint = ? AND hour > ?",
      endpoint,
      hour - 24,
    );
    const sum = (names: string[]) =>
      own.flatMap((row) => names.map((one) => Number(row[one]))).reduce((a, b) => a + b, 0);
    return {
      endpoint,
      hour,
      usual,
      requests: sum(STEPS),
      failed: sum(["failed"]),
      known: new Set(own.map(({ release }) => String(release))),
      room: Math.min(MAX_RELEASES - own.length, MAX_ROWS - Number(day?.["n"])),
      added: new Map(),
    };
  }

  /** The number of an endpoint. Beyond the most, all others are one. */
  #endpoint(
    project: number,
    env: string,
    service: string,
    name: string,
    now: number,
    today: Today,
  ): number {
    const hour = Math.floor(now / HOUR);
    const place = [project, env, service, name];
    const [found] = this.#store.rows(
      "SELECT id, last FROM endpoints WHERE project = ? AND env = ? AND service = ? AND name = ?",
      ...place,
    );
    if (name !== OTHERS && !(Number(found?.["last"]) > hour - 24)) {
      const sql = "SELECT count(*) AS n FROM endpoints WHERE project = ? AND last > ?";
      today.used ??= Number(this.#store.rows(sql, project, hour - 24)[0]?.["n"]);
      if (today.used >= MAX_ENDPOINTS) {
        this.#store.tellOnce(
          project,
          "endpoints",
          `More than ${MAX_ENDPOINTS} endpoints were used in a day, so the new ones are counted together as "${OTHERS}". Is an ID in the name of a route?`,
          now,
        );
        return this.#endpoint(project, "", "", OTHERS, now, today);
      }
      today.used++;
    }
    if (found) {
      // Never back: see setBack().
      if (Number(found["last"]) < hour)
        this.#store.run("UPDATE endpoints SET last = ? WHERE id = ?", hour, found["id"] as number);
      return Number(found["id"]);
    }
    const sql = "INSERT INTO endpoints (project, env, service, name, last) VALUES (?, ?, ?, ?, ?)";
    return Number(this.#store.run(sql, ...place, hour).lastInsertRowid);
  }

  /** The numbers of an endpoint from one hour to another, or only those of some releases. */
  sum = (...where: Parameters<Traces["sums"]>) => counted(this.sums(...where));

  sums(id: number, from: number, to: number, only = "", ...values: string[]): Row[] {
    const sql = `SELECT ${SUMS} FROM requests WHERE endpoint = ? AND hour BETWEEN ? AND ?`;
    return this.#store.rows(`${sql}${only && ` AND ${only}`}`, id, from, to, ...values);
  }

  /**
   * The endpoints that had requests since a time, by whole hours, those with the most first. With
   * `now`, also how each was in the same hours one week before.
   */
  endpoints(
    from: number,
    { env, project, release }: Filter & { release?: string | undefined },
    now?: number,
  ): Promise<Endpoint[]> {
    const first = Math.floor(from / HOUR);
    const only = release === undefined ? [] : ["release = ?", nameOf(release)];
    const sum = (id: number, start: number, end: number) =>
      numbersOf(this.sums(id, start, end, ...only));
    const starts = new Map<string, number>();
    const sinceOf = ({ project, env, service }: Row) => {
      const key = JSON.stringify([project, env, service]);
      const since = starts.get(key) ?? this.#since(project, env, service);
      starts.set(key, since);
      return since;
    };
    return this.inTurn(async () => {
      const found = this.#store.rows(
        `SELECT * FROM endpoints WHERE project IN (SELECT id FROM projects) AND last >= ?1
           AND (?2 IS NULL OR env IN (?2, '')) AND (?3 IS NULL OR project = ?3)`,
        first,
        env === undefined ? null : sameEnv(env),
        project ?? null,
      );
      const all = await inSteps(found, (row): Endpoint => {
        const id = Number(row["id"]);
        const since = sinceOf(row);
        return {
          since,
          ...placeOf(row),
          ...sum(id, first, Number.MAX_SAFE_INTEGER),
          ...(now &&
            since < first - WEEK && {
              before: sum(id, first - WEEK, Math.floor(now / HOUR) - WEEK),
            }),
        };
      });
      return all.filter(({ requests }) => requests).sort((a, b) => b.requests - a.requests);
    });
  }

  /** How these endpoints were in each part of `size` hours since a time. */
  courses(ids: number[], from: number, size: number): Promise<Map<number, Course>> {
    const sql = `SELECT hour / ${size} AS part, ${SUMS} FROM requests
      WHERE endpoint = ? AND hour >= ? GROUP BY part`;
    const courseOf = (id: number) => {
      const rows = this.#store.rows(sql, id, Math.floor(from / HOUR));
      return [id, new Map(rows.map((row) => [Number(row["part"]), numbersOf([row])]))] as const;
    };
    return this.inTurn(async () => new Map(await inSteps(ids, courseOf)));
  }

  /**
   * One endpoint, its numbers in each hour since a time for each release, and when each release came:
   * the first hour that it was counted in, as far back as counts are kept, and its deploy.
   */
  endpoint(id: number, from: number) {
    const [row] = this.#store.rows("SELECT * FROM endpoints WHERE id = ?", id);
    if (!row) return undefined;
    const sql = `SELECT *, ${TOTAL} AS total FROM requests
      WHERE endpoint = ? AND hour >= ? ORDER BY hour, release`;
    const firsts = this.#store.rows(
      "SELECT release, min(hour) AS hour FROM requests WHERE endpoint = ? GROUP BY release",
      id,
    );
    const deploys = this.#store.rows(
      `SELECT release, min(time) AS time FROM deploys
       WHERE project = ? AND same_env(env) = ? AND service IN ('', ?) GROUP BY release`,
      row["project"] as number,
      row["env"] as string,
      row["service"] as string,
    );
    return {
      place: placeOf(row),
      since: this.#since(row["project"], row["env"], row["service"]),
      deploys: new Map(deploys.map((one) => [String(one["release"]), Number(one["time"])])),
      rows: this.#store.rows(sql, id, Math.floor(from / HOUR)),
      firsts: new Map(firsts.map((one) => [String(one["release"]), Number(one["hour"])])),
    };
  }

  /**
   * The first hour with counts of a service in an environment. Only its oldest endpoints are asked,
   * so it can be too late, but never too early.
   */
  #since(project: unknown, env: unknown, service: unknown): number {
    const [found] = this.#store.rows(
      `SELECT min((SELECT min(hour) FROM requests WHERE endpoint = oldest.id)) AS hour
       FROM (SELECT id FROM endpoints WHERE project = ? AND env = ? AND service = ?
         ORDER BY id LIMIT 100) AS oldest`,
      ...([project, env, service] as string[]),
    );
    return Number(found?.["hour"] ?? Infinity);
  }

  /** The requests of an endpoint whose details were kept. */
  async kept(
    { project, env, service, endpoint }: Pick<Endpoint, "project" | "env" | "service" | "endpoint">,
    from: number,
    order: "slowest" | "failed" | "latest",
    limit: number,
  ): Promise<Kept[]> {
    const found = await this.#store.query(
      `SELECT trace, epoch_ms(time)::DOUBLE AS time, coalesce(release, '') AS release,
         level = 'fail' AS failed, TRY_CAST(message AS DOUBLE) AS ms
       FROM events WHERE kind = 'trace' AND type = $1 AND project = $2 AND time >= epoch_ms($3::BIGINT)
         AND lower(trim(env, E' \\t\\r\\n')) = lower($4) AND coalesce(service, '') = $5
         ${order === "failed" ? "AND level = 'fail'" : ""}
       ORDER BY ${order === "slowest" ? "ms DESC NULLS LAST, " : ""}seq DESC LIMIT ${limit}`,
      [endpoint, project, from, env ?? "", service ?? ""],
    );
    return found as unknown as Kept[];
  }

  /** One list after the other, or many at once would hold up everything together. Also for vitals.ts. */
  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#turn.then(work);
    this.#turn = turn.catch(() => undefined);
    return turn;
  }

  /** Once a clock that was ahead is right again. The next hour stays: it is here soon. */
  setBack(now: number) {
    const next = Math.floor(now / HOUR) + 1;
    for (const [names, counts, id] of TABLES) {
      this.#store.run(
        `DELETE FROM ${counts} WHERE ${id} IN (SELECT id FROM ${names} WHERE last > ?1) AND hour > ?1`,
        next,
      );
      this.#store.run(`UPDATE ${names} SET last = ?1 - 1 WHERE last > ?1`, next);
    }
    this.#store.run(
      "UPDATE streams SET hour = ?1 - 1, start = min(start, ?2) WHERE hour > ?1",
      next,
      now,
    );
  }

  /** Deletes the counts from before a time, and those of endpoints and pages that are gone. */
  async prune(before = 0) {
    const hour = Math.floor(before / HOUR);
    for (const tables of TABLES) {
      const sql = `DELETE FROM ${tables[0]} WHERE last < ?`;
      await this.#store.write(() => this.#store.run(sql, hour));
      // It can be millions of rows, so others get their turn in between.
      for (let next: number | undefined = 0; next !== undefined && !this.#store.isClosing;) {
        const from: number = next;
        next = await this.#store.write(() => this.#pruneSome(tables, from, hour));
      }
    }
  }

  /** Goes on for 5 ms, from this endpoint or page. Returns where to go on. */
  #pruneSome(
    [names, counts, key, sooner]: (typeof TABLES)[number],
    from: number,
    hour: number,
  ): number | undefined {
    const end = performance.now() + 5;
    for (let next = from; ; next++) {
      const sql = `SELECT min(${key}) AS id FROM ${counts} WHERE ${key} >= ?`;
      const id = this.#store.rows(sql, next)[0]?.["id"];
      if (typeof id !== "number") return undefined;
      this.#store.run(
        `DELETE FROM ${counts} WHERE ${key} = ?1
           AND (hour < ?2 OR ${sooner} OR NOT EXISTS (SELECT 1 FROM ${names} WHERE id = ?1))`,
        id,
        hour,
      );
      next = id;
      if (performance.now() > end) return id + 1;
    }
  }
}
