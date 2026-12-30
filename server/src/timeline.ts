// What a trace says: which span is inside which, where the time went, and which query ran again and
// again. Pure. Anyone can send spans, so there can be circles, copies and parents that never came.

export interface TraceSpan {
  id: string;
  parent: string | null;
  project: number;
  env: string | null;
  service: string | null;
  release: string | null;
  name: string;
  time: number;
  ms: number;
  failed?: true;
  /** Counted as a request of an endpoint. */
  request?: true;
  attributes: Record<string, unknown>;
  leftOut?: number;
}

export interface Row {
  span: TraceSpan;
  inside: Row[];
  /** How many are inside of it, at any depth. */
  count: number;
  /** How many of those are too short to be shown. */
  shorter: number;
  /** The milliseconds in which surely nothing ran that is here and inside of it, at any depth. */
  own: number;
  isOpen: boolean;
}

/** A span to name for what is said. Only one that is shown can have a link. */
export interface Example {
  span: TraceSpan;
  isShown: boolean;
}

/** The same query, many times, or the same operation on one collection. */
interface Repeated {
  what: string;
  isQuery: boolean;
  times: number;
  ms: number;
  /** The longest of them. */
  longest: Example;
}

export interface Timeline {
  from: number;
  to: number;
  rows: Row[];
  /** Of the shown ones, the one with the most time of its own. */
  busiest: Row | undefined;
  /** Those that took the longest together first. */
  repeated: Repeated[];
  count: number;
  /** How many are too short to be shown. */
  shorter: number;
  /** How many say that they are inside of one that isn't here. */
  lost: number;
  /** The spans that aren't inside of another one, and don't say so. */
  begins: TraceSpan[];
  /** The requests that aren't inside of another request here. Without any, the spans that began it. */
  outermost: TraceSpan[];
  /** One of those, that failed if any did. */
  main: Example | undefined;
  /** How many others failed. */
  failed: number;
  /** The one of those that is over first, of the shown ones if there are any. */
  failure: Example | undefined;
}

/** A browser can't show more. */
const MAX_ROWS = 2000;
/** What is deeper is shown next to its parent. */
const MAX_DEPTH = 40;
/** How many rows there are before somebody opens more. */
const MAX_OPEN = 30;
/** A query that ran so often, for at least this share of the time, is worth a word. */
const MIN_TIMES = 5;
const MIN_SHARE = 0.05;

/** The text of a query, if the span has one. Its name isn't one: "SELECT orders" can be any. */
export function queryOf({ attributes }: TraceSpan): string | undefined {
  const text = attributes["db.query.text"] ?? attributes["db.statement"];
  // One that begins with a comment or a bracket is only kept as this.
  return typeof text === "string" && text !== "…" && text ? text : undefined;
}

/** What a span asked a database for, if that is known well enough to say that two did the same. */
function askedBy(span: TraceSpan): { what: string; isQuery: boolean } | undefined {
  const query = queryOf(span);
  if (query) return { what: query, isQuery: true };
  const first = (...names: string[]) =>
    names
      .flatMap((name) => {
        const value = span.attributes[name];
        return typeof value === "string" ? value : [];
      })
      .find(Boolean);
  const operation = first("db.operation.name", "db.operation");
  const collection = first("db.collection.name", "db.mongodb.collection", "db.sql.table");
  if (!operation || !collection) return undefined;
  return { what: `${operation} on ${collection}`, isQuery: false };
}

/** `sent` is by time. */
export function timelineOf(sent: TraceSpan[]): Timeline {
  // A message that is sent twice has the same spans again.
  const keyOf = ({ id, service, time, ms }: TraceSpan) => JSON.stringify([id, service, time, ms]);
  const spans = [...new Map(sent.map((span) => [keyOf(span), span])).values()];
  const from = spans.reduce((least, { time }) => Math.min(least, time), Infinity);
  const to = spans.reduce((most, { time, ms }) => Math.max(most, time + ms), from);
  const all = spans.map((span): Row => ({
    span,
    inside: [],
    count: 0,
    shorter: 0,
    own: span.ms,
    isOpen: false,
  }));
  const byLength = all.toSorted((a, b) => b.span.ms - a.span.ms);
  const shown = new Set(byLength.slice(0, MAX_ROWS));

  const byId = new Map(all.toReversed().map((row) => [row.span.id, row]));
  const parents = new Map<Row, Row>();
  const children = new Map<Row, Row[]>();
  let lost = 0;
  for (const row of all) {
    const parent = byId.get(row.span.parent ?? "");
    if (row.span.parent && !parent) lost++;
    if (!parent || parent === row) continue;
    parents.set(row, parent);
    const found = children.get(parent);
    if (found) found.push(row);
    else children.set(parent, [row]);
  }

  const rows: Row[] = [];
  /** Each after what it is inside of. With where it is shown, and how deep that is. */
  const places = new Map<Row, { host: Row | undefined; depth: number }>();
  const walk = (first: Row) => {
    const waiting = [first];
    for (let row = waiting.pop(); row; row = waiting.pop()) {
      if (places.has(row)) continue;
      const parent = row === first ? undefined : parents.get(row);
      const above = parent && places.get(parent);
      const isHost = parent && shown.has(parent) && (above?.depth ?? 0) < MAX_DEPTH;
      const place = isHost
        ? { host: parent, depth: (above?.depth ?? 0) + 1 }
        : { host: above?.host, depth: above?.depth ?? 0 };
      places.set(row, place);
      if (shown.has(row)) (place.host?.inside ?? rows).push(row);
      else if (place.host) place.host.shorter++;
      for (const child of (children.get(row) ?? []).toReversed()) waiting.push(child);
    }
  };
  for (const row of all) if (!parents.has(row)) walk(row);
  // What is left goes round in a circle, where one has to be the first.
  for (const row of all)
    if (!places.has(row)) {
      parents.delete(row);
      walk(row);
    }

  // From the innermost. Each hands on when all in it began and ended, as what it started can go on
  // after it. A gap in that counts as busy, so `own` is never too much.
  const ranges = new Map<Row, { start: number; end: number }>();
  for (const row of [...places.keys()].toReversed()) {
    const range = { start: row.span.time, end: row.span.time + row.span.ms };
    const { end } = range;
    let until = range.start;
    const inner = (children.get(row) ?? []).flatMap((child) => ranges.get(child) ?? []);
    for (const one of inner.sort((a, b) => a.start - b.start)) {
      const next = Math.min(one.end, end);
      row.own -= Math.max(0, next - Math.max(one.start, until));
      until = Math.max(until, next);
      range.start = Math.min(range.start, one.start);
      range.end = Math.max(range.end, one.end);
    }
    ranges.set(row, range);
    const parent = parents.get(row);
    if (parent) parent.count += row.count + 1;
  }

  // The longest are opened first. One with too much inside stays closed, but not the first.
  let seen = rows.length;
  for (const row of byLength) {
    const host = places.get(row)?.host;
    if (!row.inside.length || (host && !host.isOpen)) continue;
    if (row !== rows[0] && seen + row.inside.length > MAX_OPEN) continue;
    row.isOpen = true;
    seen += row.inside.length;
  }

  const busiest = [...shown].reduce<Row | undefined>(
    (most, row) => (row.own > (most?.own ?? 0) ? row : most),
    undefined,
  );
  for (let row = busiest && places.get(busiest)?.host; row; row = places.get(row)?.host)
    row.isOpen = true;

  const exampleOf = (row: Row): Example => ({ span: row.span, isShown: shown.has(row) });
  const firstOf = (some: Row[]) => some.find((row) => shown.has(row)) ?? some[0];
  /** What each asked a database for, or else the nearest around it that did. */
  const questions = new Map<Row, string>();
  const queries = new Map<string, Omit<Repeated, "longest"> & { longest: Row }>();
  for (const row of places.keys()) {
    const { attributes, service, ms } = row.span;
    const asked = askedBy(row.span);
    const base = attributes["db.namespace"] ?? attributes["db.name"];
    const parent = parents.get(row);
    const around = parent && questions.get(parent);
    const key = asked ? JSON.stringify([service, base, asked]) : around;
    if (key) questions.set(row, key);
    // A library and the driver inside of it each have a span for the same call.
    if (!asked || !key || key === around) continue;
    const found = queries.get(key) ?? { ...asked, times: 0, ms: 0, longest: row };
    queries.set(key, found);
    if (ms > found.longest.span.ms) found.longest = row;
    found.times++;
    found.ms += ms;
  }
  const repeated = [...queries.values()]
    .filter(({ times, ms }) => times >= MIN_TIMES && ms >= MIN_SHARE * (to - from))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 3)
    .map((one) => ({ ...one, longest: exampleOf(one.longest) }));
  const shorter = all.length - shown.size;
  const requests = new Set<Row>();
  const inRequest = new Set<Row>();
  for (const row of places.keys()) {
    const parent = parents.get(row);
    const isInside = parent && inRequest.has(parent);
    if (row.span.request && !isInside) requests.add(row);
    if (row.span.request || isInside) inRequest.add(row);
  }
  const begins = all.filter(({ span }) => !span.parent);
  const outermost = requests.size ? requests : new Set(begins);
  const failures = all.filter((row) => row.span.failed && !outermost.has(row));
  const endOf = ({ span }: Row) => span.time + span.ms;
  const failure = firstOf(failures.toSorted((a, b) => endOf(a) - endOf(b)));
  const main = firstOf([...outermost].filter(({ span }) => span.failed)) ?? firstOf([...outermost]);
  return {
    from,
    to,
    rows,
    busiest,
    repeated,
    count: all.length,
    shorter,
    lost,
    begins: begins.map(({ span }) => span),
    outermost: [...outermost].map(({ span }) => span),
    main: main && exampleOf(main),
    failed: failures.length,
    failure: failure && exampleOf(failure),
  };
}
