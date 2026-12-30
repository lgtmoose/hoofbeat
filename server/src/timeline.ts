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
  /** The milliseconds in which nothing inside of it ran. */
  own: number;
  isOpen: boolean;
}

/** The same query, many times, or the same operation on one collection. */
interface Repeated {
  what: string;
  isQuery: boolean;
  times: number;
  ms: number;
  /** The longest of them. */
  longest: TraceSpan;
}

export interface Timeline {
  from: number;
  to: number;
  rows: Row[];
  /** The one with the most time of its own. */
  busiest: Row | undefined;
  /** Those that took the longest together first. */
  repeated: Repeated[];
  count: number;
  /** How many are too short to be shown. */
  shorter: number;
  /** How many say that they are inside of one that isn't here. */
  lost: number;
  /** The requests that aren't inside of another span here. Without any, the spans that began it. */
  outermost: TraceSpan[];
  /** How many others failed. */
  failed: number;
  /** The one of those that is over first, if it is shown. */
  failure: TraceSpan | undefined;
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
  return typeof text === "string" && text ? text : undefined;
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

  for (const row of [...places.keys()].toReversed()) {
    const parent = parents.get(row);
    if (parent) parent.count += row.count + 1;
  }
  const covered = new Map<Row, number>();
  for (const row of all) {
    const parent = parents.get(row);
    if (!parent) continue;
    // They are by time, so what runs at once with one before counts once.
    const start = Math.max(row.span.time, covered.get(parent) ?? parent.span.time);
    const end = Math.min(row.span.time + row.span.ms, parent.span.time + parent.span.ms);
    if (end > start) parent.own -= end - start;
    covered.set(parent, Math.max(start, end));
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

  const queries = new Map<string, Repeated>();
  for (const { span } of byLength) {
    const asked = askedBy(span);
    if (!asked) continue;
    const { attributes, service } = span;
    const base = attributes["db.namespace"] ?? attributes["db.name"];
    const key = JSON.stringify([service, base, asked]);
    const found = queries.get(key) ?? { ...asked, times: 0, ms: 0, longest: span };
    queries.set(key, found);
    found.times++;
    found.ms += span.ms;
  }
  const repeated = [...queries.values()]
    .filter(({ times, ms }) => times >= MIN_TIMES && ms >= MIN_SHARE * (to - from))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 3);
  const shorter = all.length - shown.size;
  const tops = all.filter((row) => !parents.has(row));
  const requests = tops.filter(({ span }) => span.request);
  const outermost = new Set(requests.length ? requests : tops.filter(({ span }) => !span.parent));
  const failures = all.filter((row) => row.span.failed && !outermost.has(row));
  const failure = failures.reduce<Row | undefined>((first, row) => {
    const isBefore = !first || row.span.time + row.span.ms < first.span.time + first.span.ms;
    return isBefore ? row : first;
  }, undefined);
  return {
    from,
    to,
    rows,
    busiest,
    repeated,
    count: all.length,
    shorter,
    lost,
    outermost: [...outermost].map(({ span }) => span),
    failed: failures.length,
    failure: failure && shown.has(failure) ? failure.span : undefined,
  };
}
