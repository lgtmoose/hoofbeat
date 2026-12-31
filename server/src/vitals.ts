// Counts how fast pages were for their visitors: one row for each page, device, hour and release.
import { sameEnv, type Filter, type Store } from "./store.ts";
import { above, inSteps, nameOf, OTHER_RELEASES, stepAt, type Place } from "./traces.ts";

/** What is counted, as web.dev defines it: the first two in milliseconds, the last one a score. */
export const VITALS = ["lcp", "inp", "cls"] as const;
export type Vital = (typeof VITALS)[number];
export const DEVICES = ["phone", "tablet", "desktop"] as const;
export type Device = (typeof DEVICES)[number];

/** One load of a page. What isn't known is left out. */
export interface Load extends Pick<Place, "env" | "release"> {
  /** The pattern of its address, such as "/orders/:id". */
  page: string;
  device: Device;
  values: Partial<Record<Vital, number>>;
}

const HOUR = 3_600_000;
/** In hours. */
const WEEK = 168;
/** As for endpoints in traces.ts: anyone with the public key could fill the disk otherwise. */
const MAX_PAGES = 1000;
const MAX_NAME = 200;
const MAX_RELEASES = 10;
const MAX_ROWS = 48;
/** Of the releases that were deployed last, this many always have a row. Nobody can make them up. */
const MAX_DEPLOYED = 2;
const DEPLOYED = `SELECT same_env(env) AS env, name_of(release) AS release FROM deploys
  WHERE project = ? GROUP BY 1, 2 ORDER BY max(time) DESC`;
/** All others beyond the most pages, from any environment, so they have none. */
const OTHERS = "other pages";

/**
 * Values are counted in 40 steps. "Good" and "poor" are Google's borders, which are also borders of
 * steps, so it is sure on which side of them a value is. `between` is how many steps are between the
 * two. The middle of a step is at most 9% off.
 */
const STEPS = 40;
/** The last step that is good. */
const GOOD = 18;
const SCALES = {
  lcp: { good: 2500, poor: 4000, between: 3 },
  inp: { good: 200, poor: 500, between: 6 },
  cls: { good: 0.1, poor: 0.25, between: 6 },
};
function stepOf(vital: Vital, value: number): number {
  const { good, poor, between } = SCALES[vital];
  const step = GOOD + (between * Math.log(value / good)) / Math.log(poor / good);
  return Math.max(0, Math.min(Math.ceil(step), STEPS - 1));
}
/** The highest value of a step. */
function topOf(vital: Vital, step: number): number {
  const { good, poor, between } = SCALES[vital];
  return good * (poor / good) ** ((step - GOOD) / between);
}
function valueAt(vital: Vital, step: number): number {
  // Most pages without a shift are here.
  if (vital === "cls" && !step) return 0;
  return Number(topOf(vital, step - 0.5).toPrecision(3));
}
/** Values below the first of these, and above the second, aren't told apart. */
export const endsOf = (vital: Vital) => [topOf(vital, 0), topOf(vital, STEPS - 2)] as const;
/** The columns of each vital, made once, as they are read for every row. */
const COLUMNS_OF = VITALS.map(
  (vital) => [vital, Array.from({ length: STEPS }, (_, step) => `${vital}${step}`)] as const,
);
/** The owner of an error about a page is its ID and this together, below 0. Endpoints have the rest. */
export const PAGE_OWNERS = 2 ** 40;
const COLUMNS = COLUMNS_OF.flatMap(([, columns]) => columns);
/**
 * Not every load has all three numbers, so of each stored row, the one with the most counts is how
 * many loads there were at least. That is taken before adding up, so all sums of rows agree.
 */
const LOADS = COLUMNS_OF.map(([, columns]) => columns.join(" + ")).join(", ");
const SUMS = [
  `sum(max(${LOADS})) AS loads`,
  ...COLUMNS.map((name) => `sum(${name}) AS ${name}`),
].join(", ");
/** The release with the most loads in the last day of the page ?3. */
export const MAIN_RELEASE = `SELECT release FROM vitals
  WHERE page = ?3 AND hour > (SELECT last FROM pages WHERE id = ?3) - 24
  GROUP BY release ORDER BY sum(max(${LOADS})) DESC LIMIT 1`;
const FOUND = `FROM vitals WHERE page IN (SELECT value FROM json_each(?1))
  AND hour BETWEEN ?2 AND ?3 AND (?4 IS NULL OR release = ?4)`;
/** `hour` can be from a clock that was ahead. */
const LATEST = Number.MAX_SAFE_INTEGER;
/** To group takes more than twice as long. */
const WHOLE = `SELECT ${SUMS} ${FOUND}`;
const partsBy = (part: string) => `SELECT ${part} AS part, ${SUMS} ${FOUND} GROUP BY part`;
/**
 * The releases of a page that are told: the one that came last, as far back as counts are kept, and
 * those with the most loads.
 */
const MAX_TOLD = 10;
const FIRSTS = `SELECT release, min(hour) AS first FROM vitals
  WHERE page IN (SELECT value FROM json_each(?1)) GROUP BY release`;
const SPLIT = `WITH firsts AS MATERIALIZED (${FIRSTS})
  SELECT *, count(*) OVER () AS releases, row_number() OVER (
    ORDER BY release IN ('', '${OTHER_RELEASES}'), first DESC, loads DESC) = 1 AS isNew
  FROM (SELECT release, ${SUMS} ${FOUND} GROUP BY release)
    JOIN firsts USING (release)
  ORDER BY isNew DESC, loads DESC LIMIT ${MAX_TOLD}`;
/** One text for every load, as the store keeps each statement that it has seen. */
const ADD = `INSERT INTO vitals (page, hour, release, ${COLUMNS.join(", ")})
  VALUES (?, ?, ?, ${COLUMNS.map(() => "?").join(", ")})
  ON CONFLICT DO UPDATE SET ${COLUMNS.map((one) => `${one} = ${one} + excluded.${one}`).join(", ")}`;

/** The value that 75% of the loads didn't go past, or null without any, and how many they were. */
interface Number75 {
  p75: number | null;
  count: number;
}
export interface PageSpeed extends Record<Vital, Number75> {
  project: number;
  /** None for those beyond the most, which are counted together. */
  env: string | null;
  page: string;
  /** Only when they are told apart. */
  device?: string;
  release?: string | null;
}

type Row = Record<string, unknown>;
/** One number of some loads. */
export interface Speed extends Number75 {
  /** The step of `p75`, or -1 without any. */
  step: number;
  /** How many of the loads were good, and how many poor. */
  good: number;
  poor: number;
  /** How many were in each step. */
  steps: number[];
}
/** `loads` is how many there were at least: see LOADS. */
export type Speeds = Record<Vital, Speed> & { loads: number };
/** Of some rows with counts, together. */
function speedsOf(rows: Row[]): Speeds {
  const all = COLUMNS_OF.map(([vital, columns]): [Vital, Speed] => {
    const counts = columns.map((one) => rows.reduce((sum, row) => sum + Number(row[one]), 0));
    const sum = (from: number, to = STEPS) => counts.slice(from, to).reduce((a, b) => a + b, 0);
    const step = stepAt(counts, 0.75);
    const speed = {
      p75: step < 0 ? null : valueAt(vital, step),
      count: sum(0),
      step,
      steps: counts,
    };
    return [vital, { ...speed, good: sum(0, GOOD + 1), poor: sum(lastFair(vital) + 1) }];
  });
  const loads = rows.reduce((sum, row) => sum + Number(row["loads"]), 0);
  return { ...(Object.fromEntries(all) as Record<Vital, Speed>), loads };
}
const lastFair = (vital: Vital) => GOOD + SCALES[vital].between;
/** What Google says of a number that at least one load had. */
export function verdictOf(vital: Vital, { step }: Speed): "good" | "fair" | "poor" {
  if (step <= GOOD) return "good";
  return step <= lastFair(vital) ? "fair" : "poor";
}

/** The fewest loads whose numbers say something about another time or release. */
const MIN_LOADS = 50;
/**
 * Whether a number got worse (1) or better (-1). It has to be three steps away, which is about 1.6
 * times as much, and one of the two not good: nobody feels the rest.
 */
export function changeOf(vital: Vital, now: Speeds, before: Speeds): number {
  const [a, b] = [now[vital], before[vital]];
  if (Math.min(a.count, b.count) < MIN_LOADS || Math.max(a.step, b.step) <= GOOD) return 0;
  return Math.abs(a.step - b.step) < 3 ? 0 : Math.sign(a.step - b.step);
}

/** For each load that was slower than 75% of those before, how many weren't. */
const odds = (now: Speed, was: Speed) => {
  const slow = above(now, was, 0.75);
  return slow / (now.count - slow);
};
/** What is told of a page. When it moves by itself more, that isn't slower. */
const TIMES = ["lcp", "inp"] as const;
/**
 * Which time is clearly worse in every part of the time after than in every time before, if any, and
 * the worst one before. The first of those must have enough loads. The number alone can jump when
 * little changed, as with 24% that always take long and then 26%, so twice as many must be slow.
 */
export function slowerOf(after: Speeds[], before: Speeds[]): [Vital, Speed] | undefined {
  for (const vital of TIMES) {
    const known = before.filter((was) => was[vital].count >= MIN_LOADS);
    const isWorse = (now: Speeds, was: Speeds) =>
      changeOf(vital, now, was) > 0 &&
      odds(now[vital], was[vital]) >= 2 * odds(was[vital], was[vital]);
    if (known[0] === before[0] && after.every((now) => known.every((was) => isWorse(now, was))))
      return [vital, known.map((was) => was[vital]).sort((a, b) => b.step - a.step)[0]!];
  }
  return undefined;
}
/** Whether no time is worse any more, by less than what is told: at most about 1.4 times as much. Only
 * the one that was told must have enough loads. */
export const isFastAgain = (now: Speeds, was: Speeds, told: Vital): boolean =>
  TIMES.every((vital) => {
    const [is, before] = [now[vital], was[vital]];
    if (Math.min(is.count, before.count) < MIN_LOADS) return vital !== told;
    return (
      is.step <= GOOD || is.step - before.step < 2 || odds(is, before) <= 1.5 * odds(before, before)
    );
  });

/** A page with its numbers, and those of the same hours one week before, if all of them are known. */
export interface Listed extends Speeds {
  /** That of one of its devices. */
  id: number;
  project: number;
  env: string | null;
  page: string;
  before?: Speeds;
  /** The hour in which the counts of its project and environment begin. */
  since: number;
}

export class Vitals {
  #store: Store;
  constructor(store: Store) {
    this.#store = store;
  }

  add(project: number, loads: Load[], now: number) {
    const hour = Math.floor(now / HOUR);
    let deployed: Row[] | undefined;
    for (const { env, release = "", page, device, values } of loads) {
      // The address of a page can hold a secret, and half of one couldn't be recognised.
      const name = Array.from(this.#store.redactData(page)).slice(0, MAX_NAME).join("");
      const place = sameEnv(env) || "production";
      const id = this.#page(project, place, name, device, now);
      const rows = this.#store.rows(
        "SELECT hour, release FROM vitals WHERE page = ? AND hour > ?",
        id,
        hour - 24,
      );
      const own = rows.filter((row) => row["hour"] === hour);
      const given = nameOf(release);
      const hasRow =
        own.some((row) => row["release"] === given) ||
        (own.length < MAX_RELEASES && rows.length < MAX_ROWS) ||
        // Only without room, so few messages read them.
        (deployed ??= this.#store.rows(DEPLOYED, project))
          .filter((row) => row["env"] === place)
          .slice(0, MAX_DEPLOYED)
          .some((row) => row["release"] === given);
      const counted = VITALS.map((vital) => {
        const value = values[vital];
        return value === undefined ? "" : vital + stepOf(vital, value);
      });
      this.#store.run(
        ADD,
        id,
        hour,
        hasRow ? given : OTHER_RELEASES,
        ...COLUMNS.map((one) => Number(counted.includes(one))),
      );
    }
  }

  /** The number of a page on a device. Beyond the most, all others are one for each device. */
  #page(project: number, env: string, name: string, device: Device, now: number): number {
    const hour = Math.floor(now / HOUR);
    const place = [project, env, name, device];
    const [found] = this.#store.rows(
      "SELECT id, last FROM pages WHERE project = ? AND env = ? AND name = ? AND device = ?",
      ...place,
    );
    if (env && !(Number(found?.["last"]) > hour - 24)) {
      const sql = "SELECT count(*) AS n FROM pages WHERE project = ? AND last > ?";
      if (Number(this.#store.rows(sql, project, hour - 24)[0]?.["n"]) >= MAX_PAGES) {
        this.#store.tellOnce(
          project,
          "pages",
          `More than ${MAX_PAGES} pages were visited in a day, so the speed of the new ones is counted together as "${OTHERS}". Is an ID in their addresses?`,
          now,
        );
        return this.#page(project, "", OTHERS, device, now);
      }
    }
    if (found) {
      // Never back: see setBack() in traces.ts.
      if (Number(found["last"]) < hour)
        this.#store.run("UPDATE pages SET last = ? WHERE id = ?", hour, found["id"] as number);
      return Number(found["id"]);
    }
    const sql = "INSERT INTO pages (project, env, name, device, last) VALUES (?, ?, ?, ?, ?)";
    return Number(this.#store.run(sql, ...place, hour).lastInsertRowid);
  }

  /**
   * How fast pages were since a time, by whole hours, those with the most loads first. `by` gives each
   * of them a row for each device or release. `cut` says that a page had more releases than are told.
   */
  pages(
    from: number,
    only: Filter & { page?: string; device?: string; release?: string },
    by: "page" | "device" | "release" = "page",
    limit = 1000,
  ): Promise<{ pages: PageSpeed[]; cut: boolean }> {
    return this.#store.traces.inTurn(async () => {
      const hour = Math.floor(from / HOUR);
      const found = this.#found(hour, only);
      const release = only.release === undefined ? null : nameOf(only.release);
      let cut = false;
      let end = performance.now() + 10;
      /** The numbers of these pages together, or of each release. */
      const read = async (sql: string, ids: string, place: object) => {
        // It can be many, so others get their turn in between.
        if (performance.now() > end) {
          await new Promise((next) => setImmediate(next));
          end = performance.now() + 10;
        }
        return this.#store.rows(sql, ids, hour, LATEST, release).flatMap((row) => {
          const all = speedsOf([row]);
          const { loads } = all;
          const numbers = VITALS.map((vital): [Vital, Number75] => {
            const { p75, count } = all[vital];
            return [vital, { p75, count }];
          });
          cut ||= Number(row["releases"]) > MAX_TOLD;
          const own = sql === SPLIT && { release: row["release"] || null };
          const speed = {
            ...place,
            ...own,
            ...Object.fromEntries(numbers),
          } as unknown as PageSpeed;
          return loads ? [{ speed, loads, place, ids }] : [];
        });
      };
      type Row = Awaited<ReturnType<typeof read>>[number];
      const byLoads = (a: Row, b: Row) => b.loads - a.loads;

      const all: Row[] = [];
      for (const { project, env, name, ids } of found)
        all.push(...(await read(WHOLE, ids as string, { project, env: env || null, page: name })));
      const most = all.sort(byLoads).slice(0, limit);
      if (by === "page") return { pages: most.map(({ speed }) => speed), cut };

      const pages: PageSpeed[] = [];
      for (const { ids, place } of most) {
        const rows = by === "release" ? await read(SPLIT, ids, place) : [];
        if (by === "device")
          for (const [device, id] of Object.entries(JSON.parse(ids) as Record<string, number>))
            rows.push(...(await read(WHOLE, `[${id}]`, { ...place, device })));
        pages.push(...rows.sort(byLoads).map(({ speed }) => speed));
      }
      return { pages, cut };
    });
  }

  /** The numbers of a page on one device, from one hour to another. Loads without a release count only
   * when none had one in its last day, or they can be of another app. "other" can have them too. */
  sum(id: number, from: number, to: number, only = "1", ...values: string[]): Speeds {
    const sql = `SELECT ${SUMS} FROM vitals WHERE page = ?1 AND hour BETWEEN ?2 AND ?3 AND ${only}
      AND release <> '${OTHER_RELEASES}'
      AND (release <> '' OR NOT EXISTS (SELECT 1 FROM vitals WHERE page = ?1 AND release <> ''
        AND hour > (SELECT last FROM pages WHERE id = ?1) - 24))`;
    return speedsOf(this.#store.rows(sql, id, from, to, ...values));
  }

  /** The pages with loads since an hour, each with its number on each device, also of older ones. */
  #found(hour: number, only: Filter & { page?: string; device?: string }) {
    return this.#store.rows(
      `SELECT project, env, name, min(id) AS id,
         json_group_object(device, id ORDER BY device) AS ids FROM pages
       WHERE (project, env, name) IN (SELECT project, env, name FROM pages
           WHERE last >= ?1 AND (?2 IS NULL OR env IN (?2, '')) AND (?3 IS NULL OR project = ?3)
             AND (?4 IS NULL OR name = ?4) AND (?5 IS NULL OR device = ?5))
         AND (?5 IS NULL OR device = ?5)
       GROUP BY project, env, name`,
      hour,
      only.env === undefined ? null : sameEnv(only.env),
      only.project ?? null,
      only.page ?? null,
      only.device ?? null,
    );
  }

  /** The pages that were loaded since a time, by whole hours, and how each was one week before. */
  list(from: number, now: number, only: Filter & { device?: string }): Promise<Listed[]> {
    return this.#store.traces.inTurn(async () => {
      const first = Math.floor(from / HOUR);
      const starts = new Map<string, number>();
      const all = await inSteps(this.#found(first, only), (row): Listed => {
        const { id, project, env, name, ids } = row;
        const key = JSON.stringify([project, env]);
        const since = starts.get(key) ?? this.#since(project, env);
        starts.set(key, since);
        const sum = (start: number, end: number) =>
          speedsOf(this.#store.rows(WHOLE, ids as string, start, end, null));
        return {
          id: Number(id),
          project: Number(project),
          env: String(env) || null,
          page: String(name),
          since,
          ...sum(first, LATEST),
          ...(since < first - WEEK && {
            before: sum(first - WEEK, Math.floor(now / HOUR) - WEEK),
          }),
        };
      });
      return all.filter(({ loads }) => loads);
    });
  }

  /**
   * One page since a time: on each device, with each release, and in each part of `size` hours. A
   * release came in the first hour that it was counted in, as far back as counts are kept.
   */
  one(id: number, from: number, now: number, size: number) {
    return this.#store.traces.inTurn(async () => {
      const [found] = this.#store.rows(
        `SELECT project, env, name, json_group_object(id, device) AS devices,
           json_group_array(id) AS ids FROM pages
         WHERE (project, env, name) = (SELECT project, env, name FROM pages WHERE id = ?)
         GROUP BY project, env, name`,
        id,
      );
      if (!found) return undefined;
      const { project, env, name, ids } = found;
      const [first, last] = [from, now].map((time) => Math.floor(time / HOUR)) as [number, number];
      const reads: [sql: string, from: number, to: number][] = [
        [partsBy("page"), first, LATEST],
        [WHOLE, first - WEEK, last - WEEK],
        [SPLIT, first, LATEST],
        [partsBy(`hour / ${size}`), Math.floor(first / size) * size, LATEST],
      ];
      const [own, before, releases, course] = (await inSteps(reads, ([sql, start, end]) =>
        this.#store.rows(sql, ids as string, start, end, null),
      )) as [Row[], Row[], Row[], Row[]];
      const firsts = this.#store.rows(FIRSTS, ids as string);
      // A page doesn't say of which service it is, and two of them can have the same release.
      const deploys = this.#store.rows(
        `SELECT release, min(time) AS time FROM deploys WHERE project = ? AND same_env(env) = ?
         GROUP BY release HAVING count(DISTINCT service) = 1`,
        ...([project, env] as string[]),
      );
      const deployed = new Map(deploys.map((one) => [String(one["release"]), Number(one["time"])]));
      const devices = JSON.parse(String(found["devices"])) as Record<string, string>;
      const since = this.#since(project, env);
      return {
        project: Number(project),
        env: String(env) || null,
        page: String(name),
        since,
        numbers: speedsOf(own),
        before: since < first - WEEK ? speedsOf(before) : undefined,
        devices: own.map((row) => ({ device: devices[String(row["part"])]!, ...speedsOf([row]) })),
        releases: releases.map((row) => ({
          release: String(row["release"]),
          hour: Number(row["first"]),
          deploy: deployed.get(String(row["release"])),
          ...speedsOf([row]),
        })),
        /** Also of those that aren't told. */
        firsts: new Map(firsts.map((one) => [String(one["release"]), Number(one["first"])])),
        deploys: deployed,
        /** How many there were. Only some of them are told. */
        count: Number(releases[0]?.["releases"] ?? 0),
        course: new Map(course.map((row) => [Number(row["part"]), speedsOf([row])])),
      };
    });
  }

  /** The first hour with counts. As in traces.ts, it can be too late, but never too early. */
  #since(project: unknown, env: unknown): number {
    const [found] = this.#store.rows(
      `SELECT min((SELECT min(hour) FROM vitals WHERE page = oldest.id)) AS hour
       FROM (SELECT id FROM pages WHERE project = ? AND env = ? ORDER BY id LIMIT 100) AS oldest`,
      ...([project, env] as string[]),
    );
    return Number(found?.["hour"] ?? Infinity);
  }
}
