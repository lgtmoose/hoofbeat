// Counts how fast pages were for their visitors: one row for each page, device, hour and release.
import { sameEnv, type Filter, type Store } from "./store.ts";
import { OTHER_RELEASES, stepAt, type Place } from "./traces.ts";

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
/** As for endpoints in traces.ts: anyone with the public key could fill the disk otherwise. */
const MAX_PAGES = 1000;
const MAX_NAME = 200;
const MAX_RELEASES = 10;
const MAX_RELEASE = 100;
const MAX_ROWS = 48;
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
function valueAt(vital: Vital, step: number): number {
  // Most pages without a shift are here.
  if (vital === "cls" && !step) return 0;
  const { good, poor, between } = SCALES[vital];
  return Number((good * (poor / good) ** ((step - 0.5 - GOOD) / between)).toPrecision(3));
}
/** The columns of each vital, made once, as they are read for every row. */
const COLUMNS_OF = VITALS.map(
  (vital) => [vital, Array.from({ length: STEPS }, (_, step) => `${vital}${step}`)] as const,
);
const COLUMNS = COLUMNS_OF.flatMap(([, columns]) => columns);
const SUMS = COLUMNS.map((name) => `sum(${name}) AS ${name}`).join(", ");
const LOADS = COLUMNS_OF.map(([, columns]) => columns.join(" + ")).join(", ");
const FOUND = `FROM vitals
  WHERE page IN (SELECT value FROM json_each(?1)) AND hour >= ?2 AND (?3 IS NULL OR release = ?3)`;
/** To group takes more than twice as long. */
const WHOLE = `SELECT ${SUMS} ${FOUND}`;
/**
 * The releases of a page that are told: the one that came last, as far back as counts are kept, and
 * those with the most loads.
 */
const MAX_TOLD = 10;
const SPLIT = `WITH firsts AS MATERIALIZED (SELECT release, min(hour) AS first FROM vitals
    WHERE page IN (SELECT value FROM json_each(?1)) GROUP BY release)
  SELECT *, count(*) OVER () AS releases, row_number() OVER (
    ORDER BY release IN ('', '${OTHER_RELEASES}'), first DESC, loads DESC) = 1 AS isNew
  FROM (SELECT *, max(${LOADS}) AS loads FROM (SELECT release, ${SUMS} ${FOUND} GROUP BY release))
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

export class Vitals {
  #store: Store;
  constructor(store: Store) {
    this.#store = store;
  }

  add(project: number, loads: Load[], now: number) {
    const hour = Math.floor(now / HOUR);
    for (const { env, release = "", page, device, values } of loads) {
      // The address of a page can hold a secret, and half of one couldn't be recognised.
      const name = Array.from(this.#store.redactData(page)).slice(0, MAX_NAME).join("");
      const id = this.#page(project, sameEnv(env) || "production", name, device, now);
      const rows = this.#store.rows(
        "SELECT hour, release FROM vitals WHERE page = ? AND hour > ?",
        id,
        hour - 24,
      );
      const own = rows.filter((row) => row["hour"] === hour);
      const given = release.slice(0, MAX_RELEASE).toWellFormed();
      const isRoom = own.length < MAX_RELEASES && rows.length < MAX_ROWS;
      const counted = VITALS.map((vital) => {
        const value = values[vital];
        return value === undefined ? "" : vital + stepOf(vital, value);
      });
      this.#store.run(
        ADD,
        id,
        hour,
        isRoom || own.some((row) => row["release"] === given) ? given : OTHER_RELEASES,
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
      const found = this.#store.rows(
        `SELECT project, env, name, json_group_object(device, id) AS ids FROM pages
       WHERE last >= ?1 AND (?2 IS NULL OR env IN (?2, ''))
         AND (?3 IS NULL OR project = ?3) AND (?4 IS NULL OR name = ?4) AND (?5 IS NULL OR device = ?5)
       GROUP BY project, env, name`,
        hour,
        only.env === undefined ? null : sameEnv(only.env),
        only.project ?? null,
        only.page ?? null,
        only.device ?? null,
      );
      const release = only.release?.slice(0, MAX_RELEASE) ?? null;
      let cut = false;
      let end = performance.now() + 10;
      /** The numbers of these pages together, or of each release. */
      const read = async (sql: string, ids: string, place: object) => {
        // It can be many, so others get their turn in between.
        if (performance.now() > end) {
          await new Promise((next) => setImmediate(next));
          end = performance.now() + 10;
        }
        return this.#store.rows(sql, ids, hour, release).flatMap((row) => {
          const numbers = COLUMNS_OF.map(([vital, columns]): [Vital, Number75] => {
            const counts = columns.map((one) => Number(row[one]));
            const count = counts.reduce((sum, n) => sum + n, 0);
            return [vital, { p75: count ? valueAt(vital, stepAt(counts, 0.75)) : null, count }];
          });
          const loads = Math.max(...numbers.map(([, { count }]) => count));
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
}
