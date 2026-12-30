// Counts every request that a trace tells of, and keeps the details of only a few. The counts are
// in SQLite, one row for each endpoint, hour and release. The details are events of the kind "trace".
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
/** The most endpoints that a project may use in a day. A name with an ID in it would make more. */
const MAX_ENDPOINTS = 1000;
/** The most releases of an endpoint in an hour, and the most characters of one. */
const MAX_RELEASES = 10;
const MAX_RELEASE = 100;
/**
 * The most rows of an endpoint in 24 hours, enough for 2 releases in each. After that, an hour adds
 * only one. Anyone with the public key could fill the disk otherwise.
 */
const MAX_ROWS = 48;
/** Each kind of counts: the table of what is counted, that of its hours, and what links the two. */
const TABLES = [
  ["endpoints", "requests", "endpoint"],
  ["pages", "vitals", "page"], // See vitals.ts.
] as const;
/** All others beyond the most endpoints, from any environment, so it has none. */
const OTHERS = "other endpoints";
/** Of an endpoint, this many are kept each hour whatever they are, and this many that failed. */
const FIRST = 3;
const FAILED = 100;
/** One trace in so many is kept as well, by its ID, so every service keeps the same ones. */
const SHARE = 100;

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
  return left && counts.findIndex((n) => (left -= n) <= 0);
}
const msAt = (step: number) => Number((2 ** ((step - 0.5) / 2)).toPrecision(3));

/** An endpoint in the hour of a request. */
interface Hour {
  endpoint: number;
  hour: number;
  requests: number;
  failed: number;
  /** Also with those of the hour before, to know what is slow. */
  usual: number[];
  /** What is new, for each release. */
  added: Map<string, { failed: number; steps: number[] }>;
  known: Set<string>;
  /** How many more releases it may have. */
  room: number;
}

export interface Endpoint {
  project: number;
  /** None for those beyond the most, which are counted together. */
  env: string | null;
  service: string | null;
  endpoint: string;
  requests: number;
  failed: number;
  /** In milliseconds. */
  p50: number;
  p95: number;
}

/** How many endpoints a project used in the last 24 hours. Counted once, as it can be asked often. */
interface Today {
  used?: number;
}

export class Traces {
  #store: Store;
  constructor(store: Store) {
    this.#store = store;
  }

  add(project: number, parts: TracePart[], now: number) {
    const hours = new Map<string, Hour>();
    const known = new Map<string, number>();
    const events: Event[] = [];
    const today: Today = {};
    for (const { trace, time, env, service, release, requests, spans } of parts) {
      let isKept = parseInt(trace.slice(-8), 16) % SHARE === 0;
      for (const { endpoint, hasFailed, ...request } of requests) {
        // What comes much later counts now, or it could make rows for each hour of the last week.
        const current = Math.floor(now / HOUR);
        const hour = Math.max(current - 1, Math.min(Math.floor(request.time / HOUR), current));
        const key = JSON.stringify([env, service, endpoint]);
        const id =
          known.get(key) ??
          this.#endpoint(
            project,
            sameEnv(env) || "production",
            service ?? "",
            endpoint,
            now,
            today,
          );
        known.set(key, id);
        // Two names can be one endpoint.
        const found = hours.get(`${id} ${hour}`) ?? this.#hour(id, hour);
        hours.set(`${id} ${hour}`, found);
        const step = stepOf(request.ms);
        isKept ||=
          found.requests < FIRST ||
          (hasFailed && found.failed < FAILED) ||
          step > stepAt(found.usual, 0.99);
        const given = release?.slice(0, MAX_RELEASE).toWellFormed() ?? "";
        const name = found.known.has(given) || found.room > 0 ? given : "other";
        if (!found.known.has(name)) found.room--;
        const added = found.added.get(name) ?? { failed: 0, steps: STEPS.map(() => 0) };
        found.added.set(name, added);
        found.known.add(name);
        for (const steps of [added.steps, found.usual]) steps[step]!++;
        found.requests++;
        if (hasFailed) for (const one of [added, found]) one.failed++;
      }
      if (!isKept) continue;
      const place = { time, env, service, release, trace };
      let [some, room]: [Span[], number] = [[], 0];
      for (const details of spans) {
        const span = details((value) => this.#store.redactData(value));
        const size = Buffer.byteLength(JSON.stringify(span)) + 1;
        // An event that is larger would lose some of its text.
        if (size > room) {
          [some, room] = [[], MAX_DATA - 100];
          events.push({ ...place, kind: "trace", data: { format: "trace", spans: some } });
        }
        some.push(span);
        room -= size;
      }
    }
    const names = ["endpoint", "hour", "release", "failed", ...STEPS];
    const sum = names.slice(3).map((name) => `${name} = ${name} + excluded.${name}`);
    for (const { endpoint, hour, added } of hours.values())
      for (const [release, { failed, steps }] of added)
        this.#store.run(
          `INSERT INTO requests (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})
           ON CONFLICT DO UPDATE SET ${sum.join(", ")}`,
          endpoint,
          hour,
          release,
          failed,
          ...steps,
        );
    this.#store.addEvents(project, events);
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

  /** The endpoints with the most requests since a time, by whole hours. */
  endpoints(
    from: number,
    { env, project, release }: Filter & { release?: string | undefined },
    limit: number,
  ): Endpoint[] {
    return this.#store
      .rows(
        `SELECT endpoints.*, sum(failed) AS failed, ${STEPS.map((one) => `sum(${one}) AS ${one}`).join(", ")}
         FROM endpoints CROSS JOIN requests ON endpoint = id AND hour >= ?1
         WHERE (?2 IS NULL OR env IN (?2, '')) AND (?3 IS NULL OR project = ?3)
           AND (?4 IS NULL OR release = ?4) GROUP BY id`,
        Math.floor(from / HOUR),
        env === undefined ? null : sameEnv(env),
        project ?? null,
        release?.slice(0, MAX_RELEASE) ?? null,
      )
      .map((row): Endpoint => {
        const counts = STEPS.map((step) => Number(row[step]));
        return {
          project: Number(row["project"]),
          env: String(row["env"]) || null,
          service: String(row["service"]) || null,
          endpoint: String(row["name"]),
          requests: counts.reduce((sum, n) => sum + n, 0),
          failed: Number(row["failed"]),
          p50: msAt(stepAt(counts, 0.5)),
          p95: msAt(stepAt(counts, 0.95)),
        };
      })
      .sort((a, b) => b.requests - a.requests)
      .slice(0, limit);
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
    [names, counts, key]: (typeof TABLES)[number],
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
           AND (hour < ?2 OR NOT EXISTS (SELECT 1 FROM ${names} WHERE id = ?1))`,
        id,
        hour,
      );
      next = id;
      if (performance.now() > end) return id + 1;
    }
  }
}
