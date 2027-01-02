// Counts what apps measure themselves, such as orders or the size of a queue: one row for each set of
// labels in every 5 minutes, and one for the whole hour, as the first ones are deleted after two days.
import { text } from "./ingest.ts";
import { sameEnv, type Filter, type Store } from "./store.ts";
import { inSteps, stepAt, type Place } from "./traces.ts";

/** What can be said of each kind, in words. The first one is what matters most. */
export const STATS = {
  counter: { sum: "In all" },
  gauge: { avg: "Average", max: "Highest", min: "Lowest" },
  histogram: {
    p95: "95% within",
    p50: "Half within",
    avg: "Average",
    count: "How many",
  },
} as const;
export type Kind = keyof typeof STATS;
export const ALL_STATS = [...new Set(Object.values(STATS).flatMap((all) => Object.keys(all)))];

/** One number of a metric, as it was sent. */
export interface Reading extends Place {
  name: string;
  kind: Kind;
  unit: string;
  labels: [name: string, value: string][];
  time: number;
  /** One, or for a histogram its sum and how many were in each of its steps. */
  values: number[];
  /** The highest value of each step of a histogram, but not of the last one, which has none. */
  bounds: number[];
  /** Only when its values count from a start on: what says which ones belong together. */
  stream?: { id: string; start: number };
  /** What sent it, unless it sends only what is new. */
  sender?: string;
}

const HOUR = 3_600_000;
/** The shortest time that is told apart. */
export const PART = HOUR / 12;
/** The first part of so many hours until now. From a day on, it begins with a whole hour. */
export const firstOf = (now: number, hours: number) => {
  const size = hours < 24 ? 1 : 12;
  return Math.floor((Math.floor(now / PART) - hours * 12) / size) * size;
};
/** The most sets of labels in a day, of one metric and of a project. */
const MAX_SETS = 500;
const MAX_ALL = 2000;
/** The most numbers that count from a start on, and are sent to a project in a day. */
const MAX_STREAMS = 20_000;
/** For how many hours a label is left out that had too many values. */
const LEFT_OUT = 168;
/** The most labels whose secrets are known to be removed, and the longest of them. */
const MAX_CLEAN = 10_000;
const MAX_KNOWN = 2000;
/** The most characters of a label or a unit. */
export const MAX_LABEL = 100;
/** The most values of a label that are listed. */
export const MAX_VALUES = 100;
/** One more, and every label is left out. IDs can be the names of labels too, and have no end. */
const MAX_LEFT_OUT = 10;
/** Says that every label is left out. */
export const EVERY = "*";

/** Some numbers of a metric, together. */
export interface Point {
  count: number;
  sum: number;
  min: number;
  max: number;
  /** How many were at most this high, and higher than the step before. */
  steps: Map<number, number>;
  /** The last one has no end, and begins here. With different boundaries, it is the lowest. */
  last: number;
}
const none = (): Point => ({ count: 0, sum: 0, min: Infinity, max: -Infinity, ...stepsOf([], []) });
const stepsOf = (bounds: number[], counts: number[]) => ({
  steps: new Map(counts.map((count, index) => [bounds[index] ?? Infinity, count])),
  last: counts.at(-1) ? (bounds.at(-1) ?? -Infinity) : Infinity,
});
export function merge(all: Iterable<Point>, into = none()): Point {
  for (const one of all) {
    into.count += one.count;
    into.sum += one.sum;
    into.min = Math.min(into.min, one.min);
    into.max = Math.max(into.max, one.max);
    into.last = Math.min(into.last, one.last);
    for (const [bound, count] of one.steps)
      into.steps.set(bound, (into.steps.get(bound) ?? 0) + count);
  }
  return into;
}

const SHARES = new Map([
  ["p95", 0.95],
  ["p50", 0.5],
]);
/** The boundary that this share of a histogram doesn't go past. */
function boundOf({ steps }: Point, stat: string): number | undefined {
  const all = [...steps].sort(([a], [b]) => a - b);
  const counts = all.map(([, count]) => count);
  return all[stepAt(counts, SHARES.get(stat) ?? 0)]?.[0];
}
/** In the last step, all that is known is where it begins. */
function within(point: Point, stat: string): number | null {
  const bound = boundOf(point, stat);
  const known = bound === Infinity ? point.last : bound;
  return Number.isFinite(known) ? known! : null;
}
/** Is the number higher than what is told, in the last step? */
export const isOver = (point: Point, stat: string): boolean =>
  boundOf(point, stat) === Infinity && Number.isFinite(point.last);
/** What can be said of a point, by the names in `STATS`. Null when nobody knows. */
export function numbersOf(kind: Kind, point: Point | undefined): Record<string, number | null> {
  const { count, sum, min, max } = point ?? none();
  const avg = count ? sum / count : null;
  if (kind === "counter") return { sum };
  if (kind === "gauge") return { avg, max: count ? max : null, min: count ? min : null };
  return { p95: within(point ?? none(), "p95"), p50: within(point ?? none(), "p50"), avg, count };
}

/** What puts the largest first. */
export const sizeOf = (kind: Kind, point: Point | undefined, stat = "avg"): number =>
  (kind === "gauge"
    ? numbersOf(kind, point)[stat]
    : point?.[kind === "counter" ? "sum" : "count"]) ?? -Infinity;

type Row = Record<string, unknown>;
type Labels = Record<string, string>;
/** One set of labels of a metric. */
export interface LabelSet {
  id: number;
  labels: Labels;
  bounds: number[];
}
export interface Metric {
  /** That of one of its sets. */
  id: number;
  project: number;
  env: string;
  service: string;
  name: string;
  kind: Kind;
  unit: string;
  sets: LabelSet[];
  /** The labels that had too many values. */
  leftOut: string[];
}
export interface Only extends Filter {
  service?: string | undefined;
  name?: string | undefined;
  /** One label and its value, such as "queue=mail". */
  label?: string | undefined;
  kind?: string | undefined;
  unit?: string | undefined;
}

const PLACE = "project = ? AND env = ? AND service = ? AND name = ? AND kind = ? AND unit = ?";
/** The labels that are left out now, and since when. No clock can have said so for later. */
const leftOutOf = (row: Row | undefined, hour: number) =>
  new Map(
    Object.entries(
      JSON.parse((row?.["dropped"] as string | undefined) ?? "{}") as Record<string, number>,
    ).filter(([, since]) => since > hour - LEFT_OUT && since <= hour),
  );
/** The names come from the sender, and a plain object ignores it when `__proto__` is set. */
const droppedOf = (leftOut: Map<string, number>) => JSON.stringify(Object.fromEntries(leftOut));
const labelsOf = (row: Row) => JSON.parse(String(row["labels"])) as Labels;

/** The label with the most values, if there is any. */
function widest(sets: Labels[]): string | undefined {
  const values = new Map<string, Set<string>>();
  for (const [name, value] of sets.flatMap((one) => Object.entries(one)))
    values.set(name, (values.get(name) ?? new Set()).add(value));
  return [...values].sort(([, a], [, b]) => b.size - a.size)[0]?.[0];
}

/** What is known while one message is stored. */
interface Known {
  metrics: Map<string, { leftOut: Map<string, number>; sets?: Labels[] }>;
  /** Since when everything is known that a sender counts, and with "" that the project does. */
  since: Map<string, number>;
  /** How many sets and streams the project used in the last 24 hours. */
  sets?: number;
  streams?: number;
  isTold?: true;
}

export class Metrics {
  #store: Store;
  #clean = new Map<string, Labels>();
  constructor(store: Store) {
    this.#store = store;
  }

  /** Counts in `refused` what there is no room for. */
  add(project: number, readings: Reading[], refused: Map<string, number>, now: number) {
    const known: Known = { metrics: new Map(), since: new Map() };
    const current = Math.floor(now / PART);
    const found = new Map<string, { set: number; part: number; bounds: number[]; point: Point }>();
    const names = new Map<string, string>();
    const cleaned = (name: string) => {
      const clean = names.get(name) ?? this.#store.redactData(name);
      names.set(name, clean);
      return clean;
    };
    for (const sent of readings) {
      // Cut only then, as with labels.
      const name = text(cleaned(sent.name)) ?? "";
      const reading = { ...sent, name, unit: text(cleaned(sent.unit), MAX_LABEL) ?? "" };
      const { kind, bounds, time, stream, sender } = reading;
      const set = this.#set(project, reading, known, now);
      // Also without room for its labels: what it counts now isn't new once there is some.
      if (sender) this.#meet(project, sender, reading, known, now);
      const values = stream ? this.#added(project, reading, known, now) : reading.values;
      if (!set || !values) {
        const why = `are of more than ${MAX_ALL} sets of labels or ${MAX_STREAMS} series in a day`;
        refused.set(why, (refused.get(why) ?? 0) + 1);
        continue;
      }
      // A counter is sent again and again, also when nothing happens.
      if (kind !== "gauge" && !values.some(Boolean)) continue;
      // What comes much later counts in the hour before.
      const part = Math.max(current - 12, Math.min(Math.floor(time / PART), current));
      const [sum = 0, ...counts] = values;
      const isLevel = kind === "gauge";
      const point = {
        count: kind === "histogram" ? counts.reduce((all, count) => all + count, 0) : 1,
        sum,
        min: isLevel ? sum : Infinity,
        max: isLevel ? sum : -Infinity,
        ...stepsOf(bounds, counts),
      };
      for (const one of [part, -1 - Math.floor(part / 12)]) {
        const key = `${set} ${one}`;
        const before = found.get(key) ?? { set, part: one, bounds, point: none() };
        found.set(key, before);
        merge([point], before.point);
      }
    }
    for (const { set, part: one, bounds, point } of found.values()) {
      // An hour as a whole has no part, and is below 0 here.
      const [hour, part] = one < 0 ? [-1 - one, -1] : [Math.floor(one / 12), one % 12];
      const sql = "SELECT * FROM points WHERE series = ? AND hour = ? AND part = ?";
      const before = this.#store.rows(sql, set, hour, part).map((row) => pointOf(row, bounds));
      const { count, sum, min, max, steps } = merge(before, point);
      const counts = [...bounds, Infinity].map((bound) => steps.get(bound) ?? 0);
      this.#store.run(
        "INSERT OR REPLACE INTO points VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        set,
        hour,
        part,
        count,
        sum,
        Number.isFinite(min) ? min : null,
        Number.isFinite(max) ? max : null,
        steps.size ? JSON.stringify(counts) : null,
      );
    }
  }

  #stream(project: number, id: string) {
    return this.#store.rows("SELECT * FROM streams WHERE project = ? AND id = ?", project, id)[0];
  }
  #keep(project: number, id: string, now: number, start: number, time = 0, values: number[] = []) {
    this.#store.run(
      "INSERT OR REPLACE INTO streams VALUES (?, ?, ?, ?, ?, ?)",
      ...([project, id, Math.floor(now / HOUR), start, time, JSON.stringify(values)] as const),
    );
  }

  /** Is there room for one more stream? Without, what began until now isn't new later either. */
  #hasRoom(project: number, { name, service }: Reading, known: Known, now: number): boolean {
    known.streams ??= Number(
      this.#store.rows(
        "SELECT count(*) AS n FROM streams WHERE project = ? AND hour > ?",
        project,
        Math.floor(now / HOUR) - 24,
      )[0]?.["n"],
    );
    if (known.streams++ < MAX_STREAMS) return true;
    if (known.since.get("") === now) return false;
    this.#keep(project, "", now, now);
    known.since.set("", now);
    this.#store.tellOnce(
      project,
      "streams",
      `More than ${MAX_STREAMS} counters and histograms were sent in a day, where each set of labels counts again for each start of an app. So new ones are refused, such as ${name} of ${service ?? "an app without a name"}. An app that starts often can send only what is new: see OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta.`,
      now,
    );
    return false;
  }

  /** Finds since when everything that a sender counts is known here. It began up to an hour before. */
  #meet(project: number, sender: string, reading: Reading, known: Known, now: number) {
    if (known.since.has(sender)) return;
    const before = this.#stream(project, sender);
    const since = Math.min(Number(before?.["start"] ?? now - HOUR), now);
    known.since.set(sender, since);
    const isKept = before?.["hour"] === Math.floor(now / HOUR);
    if (!isKept && (before || this.#hasRoom(project, reading, known, now)))
      this.#keep(project, sender, now, since);
  }

  /** What came to a value that counts from a start on, since it was last sent. Nothing beyond the most. */
  #added(project: number, reading: Reading, known: Known, now: number): number[] | undefined {
    const { stream, sender, time, values } = reading;
    const { id, start } = stream!;
    const before = this.#stream(project, id);
    if (!before) {
      if (!this.#hasRoom(project, reading, known, now)) return undefined;
      this.#keep(project, id, now, start, time, values);
      if (!known.since.has(""))
        known.since.set("", Number(this.#stream(project, "")?.["start"] ?? 0));
      // OpenTelemetry says "the start isn't known" with equal times.
      const since = Math.max(...[sender!, ""].map((id) => known.since.get(id)!));
      // By the clock here, when that of the sender is ahead.
      const isNew = start < time && start - Math.max(0, time - now) > since;
      return isNew ? values : values.map(() => 0);
    }
    // The sum of a histogram can also fall. Any other with less was overtaken, or is of another copy
    // of the app. Only without a known start, it can have begun again.
    const old = JSON.parse(String(before["value"])) as number[];
    const from = reading.kind === "histogram" ? 1 : 0;
    const hasLess = values.some((value, index) => index >= from && value < old[index]!);
    if (hasLess && (start > 0 || time <= Number(before["time"]))) return values.map(() => 0);
    this.#keep(project, id, now, start, time, values);
    return hasLess ? values : values.map((value, index) => value - old[index]!);
  }

  /** The number of a set of labels, or nothing beyond the most. */
  #set(project: number, reading: Reading, known: Known, now: number): number | undefined {
    const { env, service = "", name, kind, unit } = reading;
    const hour = Math.floor(now / HOUR);
    const place = [project, sameEnv(env) || "production", service, name, kind, unit];
    const key = JSON.stringify(place);
    const metric = known.metrics.get(key) ?? {
      leftOut: leftOutOf(
        this.#store.rows(`SELECT dropped FROM series WHERE ${PLACE} LIMIT 1`, ...place)[0],
        hour,
      ),
    };
    known.metrics.set(key, metric);
    const isKept = (one: string) => !metric.leftOut.has(one) && !metric.leftOut.has(EVERY);
    const all = Object.entries(this.#cleaned(reading.labels));
    const labels = Object.fromEntries(all.filter(([one]) => isKept(one)));
    const own = [...place, JSON.stringify(reading.bounds), JSON.stringify(labels)];
    const [found] = this.#store.rows(
      `SELECT id, last FROM series WHERE ${PLACE} AND bounds = ? AND labels = ?`,
      ...own,
    );
    if (!(Number(found?.["last"]) > hour - 24)) {
      // Each list of boundaries has a row of its own.
      const sql = `SELECT DISTINCT labels FROM series WHERE ${PLACE} AND last > ?`;
      const isWhole = (one: Labels) => Object.keys(one).every(isKept);
      metric.sets ??= this.#store
        .rows(sql, ...place, hour - 24)
        .map(labelsOf)
        .filter(isWhole);
      const text = JSON.stringify(labels);
      const isThere = metric.sets.some((one) => JSON.stringify(one) === text);
      if (!isThere && metric.sets.length >= MAX_SETS) {
        const label = widest([...metric.sets, labels]);
        if (label === undefined) return undefined;
        const isEvery = metric.leftOut.size >= MAX_LEFT_OUT;
        metric.leftOut.set(isEvery ? EVERY : label, hour);
        metric.sets = metric.sets.filter(isWhole);
        const dropped = droppedOf(metric.leftOut);
        this.#store.run(`UPDATE series SET dropped = ? WHERE ${PLACE}`, dropped, ...place);
        this.#store.tellOnce(
          project,
          "labels",
          `The metric ${name} had more than ${MAX_SETS} sets of labels in a day, most of them because of ${isEvery ? "ever new names of labels" : `the label ${label}`}. So ${isEvery ? "every label" : "this label"} is left out for a week, and its numbers count together. Is it an ID?`,
          now,
        );
        return this.#set(project, reading, known, now);
      }
      known.sets ??= this.#used(project, hour);
      // Those that replace the ones with a label that is left out have room of their own.
      if (known.sets >= MAX_ALL + (metric.leftOut.size ? MAX_SETS : 0)) {
        if (!known.isTold) this.#tellFull(project, hour, now);
        known.isTold = true;
        return undefined;
      }
      known.sets++;
      if (!isThere) metric.sets.push(labels);
    }
    if (found) {
      // Never back: see setBack() in traces.ts.
      if (Number(found["last"]) < hour)
        this.#store.run("UPDATE series SET last = ? WHERE id = ?", hour, Number(found["id"]));
      return Number(found["id"]);
    }
    return Number(
      this.#store.run(
        `INSERT INTO series (project, env, service, name, kind, unit, bounds, labels, dropped, last)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...own,
        droppedOf(metric.leftOut),
        hour,
      ).lastInsertRowid,
    );
  }

  #used(project: number, hour: number): number {
    const sql = "SELECT count(*) AS n FROM series WHERE project = ? AND last > ?";
    return Number(this.#store.rows(sql, project, hour - 24)[0]?.["n"]);
  }

  #tellFull(project: number, hour: number, now: number) {
    const sql = `SELECT name, json_group_array(json(labels)) AS sets FROM series
      WHERE project = ? AND last > ? GROUP BY name ORDER BY count(*) DESC LIMIT 1`;
    const [most] = this.#store.rows(sql, project, hour - 24);
    const label = widest(JSON.parse(String(most?.["sets"])) as Labels[]);
    this.#store.tellOnce(
      project,
      "metrics",
      `More than ${MAX_ALL} sets of labels were sent in the metrics of a day, so new ones are refused. The most are of ${String(most?.["name"])}${label === undefined ? "" : `, where the label ${label} has the most values`}.`,
      now,
    );
  }

  /** Without secrets. The same labels come again and again, and looking for some takes long. */
  #cleaned(labels: Reading["labels"]): Labels {
    const key = JSON.stringify(labels);
    const known = this.#clean.get(key);
    if (known) return known;
    // Cut only then, or half a secret could be left that doesn't look like one.
    const all = Object.entries(this.#store.redactData(Object.fromEntries(labels)));
    const clean = Object.fromEntries(
      all
        .map(([name, value]) => [text(name, MAX_LABEL), text(value, MAX_LABEL)])
        .filter(([name, value]) => name && value),
    ) as Labels;
    if (this.#clean.size >= MAX_CLEAN) this.#clean.clear();
    if (key.length <= MAX_KNOWN) this.#clean.set(key, clean);
    return clean;
  }

  /** The metrics that were sent since a time, by name. */
  list(
    from: number,
    { project, env, service, name, label, kind, unit }: Only,
    now: number,
  ): Metric[] {
    const rows = this.#store.rows(
      `SELECT * FROM series WHERE project IN (SELECT id FROM projects) AND last >= ?1
         AND (?2 IS NULL OR project = ?2) AND (?3 IS NULL OR env = ?3)
         AND (?4 IS NULL OR service = ?4) AND (?5 IS NULL OR name = ?5)
         AND (?6 IS NULL OR kind = ?6) AND (?7 IS NULL OR unit = ?7)
       ORDER BY name, project, env, service, id`,
      Math.floor(from / HOUR),
      project ?? null,
      env === undefined ? null : sameEnv(env),
      service ?? null,
      name ?? null,
      kind ?? null,
      unit ?? null,
    );
    const [, asked = "", given = ""] = /^([^=]+)=(.*)$/s.exec(label ?? "") ?? [];
    // As it is stored.
    const clean = Object.entries(this.#cleaned([[asked, given]])).map((one) => one.join("="));
    const all = new Map<string, Metric>();
    for (const row of rows) {
      const labels = labelsOf(row);
      // A name can have a "=" too.
      const own = Object.entries(labels).map((one) => one.join("="));
      if (label !== undefined && !own.some((one) => one === label || clean.includes(one))) continue;
      const { id, project, env, service, name, kind, unit } = row as unknown as Metric;
      const place = { project, env, service, name, kind, unit };
      const key = JSON.stringify(place);
      const leftOut = [...leftOutOf(row, Math.floor(now / HOUR)).keys()];
      const metric = all.get(key) ?? { ...place, id, leftOut, sets: [] };
      all.set(key, metric);
      metric.sets.push({ id, labels, bounds: JSON.parse(row["bounds"] as string) as number[] });
    }
    return [...all.values()];
  }

  /** The metric of a set of labels, and the same one in all other places of its project. */
  one(id: number, from: number, label: string | undefined, now: number) {
    const [row] = this.#store.rows("SELECT * FROM series WHERE id = ?", id);
    if (!row) return undefined;
    const { project, env, service, name, kind, unit } = row as unknown as Metric;
    const isSame = (one: Metric) =>
      one.env === env && one.service === service && one.kind === kind && one.unit === unit;
    const places = this.list(from, { project, name }, now);
    const metric = { id, project, env, service, name, kind, unit, sets: [], leftOut: [] };
    const narrow = label === undefined ? places : this.list(from, { project, name, label }, now);
    return {
      places,
      metric: places.find(isSame) ?? (metric as Metric),
      sets: narrow.find(isSame)?.sets ?? [],
    };
  }

  /**
   * The numbers of some sets together in each part of `size` times 5 minutes, by its place in time.
   * Whole hours go back as far as counts are kept, and anything shorter two days.
   */
  course(sets: LabelSet[], first: number, last: number, size: number): Promise<Map<number, Point>> {
    const sql = `SELECT hour * 12 + max(part, 0) AS at, * FROM points
      WHERE series = ? AND hour BETWEEN ? AND ? AND part ${size % 12 ? ">= 0" : "= -1"}`;
    const [from, to] = [first, last].map((part) => Math.floor(part / 12)) as [number, number];
    const course = new Map<number, Point>();
    return this.#store.traces.inTurn(async () => {
      await inSteps(sets, ({ id, bounds }) => {
        for (const row of this.#store.rows(sql, id, from, to)) {
          const at = Number(row["at"]);
          if (size % 12 && (at < first || at > last)) continue;
          const part = Math.floor(at / size);
          course.set(part, merge([pointOf(row, bounds)], course.get(part)));
        }
      });
      return course;
    });
  }
}

function pointOf(row: Row, bounds: number[]): Point {
  const { count, sum, min, max, steps } = row;
  return {
    count: Number(count),
    sum: Number(sum),
    min: Number(min ?? Infinity),
    max: Number(max ?? -Infinity),
    ...stepsOf(bounds, steps ? (JSON.parse(steps as string) as number[]) : []),
  };
}

/** The values of a label, with the sets that have each. */
export const splitBy = (sets: LabelSet[], label: string): [value: string, sets: LabelSet[]][] => [
  ...Map.groupBy(sets, ({ labels }) => (Object.hasOwn(labels, label) ? labels[label]! : "")),
];
/** All labels of some sets, by name. */
export const labelsIn = (sets: LabelSet[]) =>
  [...new Set(sets.flatMap(({ labels }) => Object.keys(labels)))].sort();
