// Source maps turn a place in minified code back into the one that a person wrote. The code itself
// is never kept: only the names of files and functions, and where they are.
import { createHash } from "node:crypto";
import { statfsSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { MIN_FREE } from "./health.ts";
import { BadInput, numberOf } from "./ingest.ts";
import type { Event, Store } from "./store.ts";

type Fields = Record<string, any>;

/** In characters, without the code. */
const MAX_MAP = 10_000_000;
/** Parsed, an empty object takes 60 times the memory. A map has a few, and names with a bracket. */
const MAX_BRACKETS = 100_000;
/** In bytes, for the maps that were used last, and for those that one error may need. */
const MAX_CACHED = 100_000_000;
const MAX_PLACES = 4_000_000;
const MAX_SOURCES = 100_000;
/** The places of a map that isn't in order, which takes long to sort. */
const MAX_SORTED = 300_000;
/** How many places before an error its function can start. */
const MAX_BACK = 2000;
/**
 * In milliseconds: how long all new errors of a project may take in a minute. Anyone can send
 * errors. Beyond that, only the maps that are in memory are used.
 */
const MAX_BUSY = 3000;
const MAX_FRAMES = 100;
/** The releases that run now, as far as deploys are reported. */
const RUNS = `EXISTS (SELECT 1 FROM deploys d WHERE d.project = map_files.project
  AND d.release = map_files.release
  AND d.id IN (SELECT max(id) FROM deploys GROUP BY project, env, service))`;
const HOUR = 3_600_000;

/**
 * Chrome and Node: at total (https://shop.example/cart.js:1:712). Firefox and Safari:
 * total@https://…, and module code@https://… outside of a function. Safari
 * writes only the address of a function without a name.
 */
const PLACE =
  /^(?:\s*at (?:async )?(?:(?<name>[^(:]{1,200}) \()?|(?:(?:global|module|eval) code|(?<other>[^@\s]{0,200}))@|(?=[\w-]+:\/\/))(?<file>.+?):(?<line>\d+):(?<column>\d+)\)?$/;

interface Place {
  name: string;
  file: string;
  line: number;
  column: number;
}

/** The file as it is named in the project: webpack://shop/./src/cart.ts?1a2b is src/cart.ts, and
 * so is turbopack:///[project]/src/cart.ts. */
const clean = (source: string) =>
  source
    .replace(/^[\w-]+:\/\/[^/]*\//, "")
    .replace(/^(?:\.{0,2}\/)+/, "")
    .replace(/^\[project\]\/|\?[\s\S]*$/g, "")
    // Without this, it looks like one of Node's own files.
    .replace(/^internal\//, "./$&")
    .slice(0, 300);

/** A map, or one of the maps in it, which starts at that line and column. */
interface Part {
  line: number;
  column: number;
  sources: string[];
  names: string[];
  mappings: string;
}

/** Only what is needed to look a place up. Leaves out the code that a map can hold. */
function partsOf(map: Fields): Part[] {
  const sections: Fields[] = map["sections"] ?? [{ offset: { line: 0, column: 0 }, map }];
  let count = 0;
  return sections.map(({ offset, map: part }) => {
    const { sources, sourceRoot, names, mappings } = part as Fields;
    if (!Array.isArray(sources) || typeof mappings !== "string") throw new Error("no mappings");
    count += sources.length;
    if (count > MAX_SOURCES) throw new BadInput("The source map is too large.", 413);
    const { line, column } = offset as Fields;
    if (![line, column].every((from) => Number.isInteger(from) && from >= 0 && from < 1e9))
      throw new Error("no offset");
    const root = sourceRoot ? `${String(sourceRoot).slice(0, 500).replace(/\/$/, "")}/` : "";
    return {
      line,
      column,
      sources: sources.map((source) => clean(root + String(source ?? "unknown").slice(0, 500))),
      names: Array.isArray(names) ? names.map((name) => String(name).slice(0, 200)) : [],
      mappings,
    };
  });
}

const DIGITS = new Int8Array(128).fill(-1);
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
for (let value = 0; value < 64; value++) DIGITS[BASE64.charCodeAt(value)] = value;

/**
 * Six numbers for each place in the minified code: its line and column, and its file, line, column
 * and name in the project. A file or name of -1 means none. Node's own SourceMap takes four times
 * as long and as much memory.
 */
const WIDTH = 6;

function sort(cells: Int32Array) {
  const old = cells.slice();
  if (old.length > MAX_SORTED * WIDTH) throw new BadInput("The source map isn't in order.", 413);
  const at = (index: number) => old[index] ?? 0;
  Array.from({ length: old.length / WIDTH }, (_, index) => index * WIDTH)
    .sort((one, two) => at(one) - at(two) || at(one + 1) - at(two + 1))
    .forEach((from, index) => cells.set(old.subarray(from, from + WIDTH), index * WIDTH));
}

class Table {
  readonly #cells: Int32Array;
  readonly #sources: string[] = [];
  readonly #names: string[] = [];
  readonly size: number;
  /** Lines have many places on average, or there are hardly any lines. */
  readonly #isDense: boolean;

  constructor(parts: Part[]) {
    let most = 0;
    const isPlace = (code: number) => code !== 44 && code !== 59;
    for (const { mappings } of parts) {
      most += 1;
      for (let index = 0; index < mappings.length; index++)
        if (
          isPlace(mappings.charCodeAt(index)) &&
          !(index && isPlace(mappings.charCodeAt(index - 1)))
        )
          most += 1;
    }
    if (most > MAX_PLACES) throw new BadInput("The source map is too large.", 413);
    const cells = new Int32Array(most * WIDTH);
    let end = 0;
    for (const { line: first, column, sources, names, mappings } of parts) {
      // Column, file, line, column and name. Each number is the difference to the one before.
      const now = [column, this.#sources.length, 0, 0, this.#names.length];
      let [line, field, value, shift] = [first, 0, 0, 0];
      // The part before can reach into this one, which counts from its start on.
      const isInside = () => {
        const [row = 0, at = 0] = cells.subarray(end - WIDTH, end);
        return row > first || (row === first && at >= column);
      };
      while (end > 0 && isInside()) end -= WIDTH;
      const start = end;
      let isSorted = true;
      // Nor does it say anything about what comes before this one's first place.
      cells.set([first, column, -1, 0, 0, -1], end);
      end += WIDTH;
      for (let index = 0; index <= mappings.length; index++) {
        const code = index < mappings.length ? mappings.charCodeAt(index) : 59;
        if (code === 44 || code === 59) {
          if (field) {
            const [at = 0, file = 0, row = 0, col = 0, name = 0] = now;
            const isBefore = cells[end - WIDTH] === line && (cells[end - WIDTH + 1] ?? 0) > at;
            if (shift) throw new Error("not a number");
            if (isBefore) isSorted = false;
            cells.set([line, at, field > 3 ? file : -1, row, col, field > 4 ? name : -1], end);
            end += WIDTH;
          }
          field = 0;
          if (code === 59) {
            line += 1;
            now[0] = 0;
          }
          continue;
        }
        const digit = DIGITS[code] ?? -1;
        if (digit < 0 || shift > 30 || field > 4) throw new Error("not a number");
        value |= (digit & 31) << shift;
        shift += 5;
        if (digit & 32) continue;
        now[field] = (now[field] ?? 0) + (value & 1 ? -(value >>> 1) : value >>> 1);
        field += 1;
        value = shift = 0;
      }
      if (!isSorted) sort(cells.subarray(start, end));
      for (const source of sources) this.#sources.push(source);
      for (const name of names) this.#names.push(name);
    }
    this.#cells = cells.subarray(0, end);
    const lines = (cells[end - WIDTH] ?? 0) + 1;
    this.#isDense = lines <= 3 || end / WIDTH / lines > 15;
    const texts = [...this.#sources, ...this.#names];
    this.size = cells.byteLength + texts.reduce((sum, text) => sum + text.length + 40, 0);
  }

  /** The last place at or before that one, in the same line. All count from 0. */
  find(line: number, column: number) {
    const cells = this.#cells;
    let [low, high] = [0, cells.length / WIDTH];
    while (low < high) {
      const middle = (low + high) >> 1;
      const at = cells[middle * WIDTH] ?? 0;
      if (at < line || (at === line && (cells[middle * WIDTH + 1] ?? 0) <= column))
        low = middle + 1;
      else high = middle;
    }
    const start = (low - 1) * WIDTH;
    const [at, from, source = -1, row = 0, col = 0, name = -1] = cells.subarray(
      Math.max(start, 0),
      start + WIDTH,
    );
    const file = this.#sources[source];
    if (start < 0 || at !== line || file === undefined) return undefined;
    // A person writes lines with few places.
    const near = [start - 50 * WIDTH, start + 50 * WIDTH];
    const isMinified = this.#isDense || near.some((other) => cells[other] === line);
    // Only a name at exactly that place is the one of what is there.
    const called = from === column ? this.#names[name] : undefined;
    const asked = new Map<string, boolean>();
    /** A function is declared a little before what is in it. */
    const isDeclared = (wanted: string) => {
      const known = asked.get(wanted);
      if (known !== undefined) return known;
      const answer = wanted !== "" && looksBack(wanted);
      asked.set(wanted, answer);
      return answer;
    };
    const looksBack = (wanted: string) => {
      const first = Math.max(0, start - MAX_BACK * WIDTH);
      for (let other = start; other >= first && cells[other + 2] === source; other -= WIDTH)
        if (this.#names[cells[other + 5] ?? -1] === wanted) return true;
      return false;
    };
    return { file, line: row, column: col, name: called, isMinified, isDeclared };
  }
}

/** The path of a script, whatever its host or drive: /assets/cart.js. None for an installed library. */
function pathOf(file: string): string | undefined {
  if (file.length > 2000) return undefined;
  const address = file.replaceAll("\\", "/");
  try {
    const path = URL.canParse(address) ? new URL(address).pathname : `/${address}`;
    const isOwn = /\.[cm]?js$/.test(path) && !path.includes("/node_modules/");
    return isOwn ? decodeURIComponent(path) : undefined;
  } catch {
    return undefined;
  }
}

interface Found {
  id: number;
  hash: string;
  used: number;
}

interface Original extends Omit<Place, "name"> {
  name: string | undefined;
  isMinified: boolean;
  isDeclared: (name: string) => boolean;
}

interface Resolved {
  event: Event;
  missing?: string;
}

export class SourceMaps {
  readonly #store: Store;
  /** What a project may keep, in bytes. The files that were not needed for longest go first. */
  maxKept = 500_000_000;
  readonly #cache = new Map<string, Table | undefined>();
  readonly #found = new Map<string, Found | undefined>();
  /** How long each project's errors took since then. */
  #busy = { since: 0, times: new Map<number, number>() };

  constructor(store: Store) {
    this.#store = store;
  }

  /** Keeps the map of a file, which is named by its path below the site or the app. */
  add(project: number, release: string, file: string, body: Buffer, now: number) {
    let brackets = 0;
    for (const byte of body) if (byte === 91 || byte === 123) brackets++;
    if (body.length > 2 * MAX_MAP || brackets > MAX_BRACKETS)
      throw new BadInput("The source map is too large.", 413);
    let text: string;
    try {
      const parts = partsOf(JSON.parse(body.toString()) as Fields);
      text = JSON.stringify(parts);
      if (text.length > MAX_MAP) throw new BadInput("The source map is too large.", 413);
      new Table(parts);
    } catch (error) {
      throw error instanceof BadInput ? error : new BadInput("This is not a source map.");
    }
    const hash = createHash("sha256").update(text).digest("hex");
    const packed = gzipSync(text);
    // New errors need the space more.
    const disk = statfsSync(this.#store.folder);
    if (disk.bavail * disk.bsize < MIN_FREE + packed.length)
      throw new BadInput("The disk is nearly full.", 507);
    const name = `/${file.replace(/^(?:\.{0,2}\/)+/, "")}`;
    const [other] = this.#store.rows(
      "SELECT 1 FROM map_files WHERE project = ? AND release = ? AND file = ? AND hash <> ?",
      project,
      release,
      name,
      hash,
    );
    this.#store.run("INSERT OR REPLACE INTO maps (hash, body) VALUES (?, ?)", hash, packed);
    this.#store.run(
      `INSERT OR REPLACE INTO map_files (project, release, file, hash, size, used)
       VALUES (?, ?, ?, ?, ?, ?)`,
      project,
      release,
      name,
      hash,
      packed.length,
      now,
    );
    const [kept] = this.#store.rows(
      "SELECT sum(size) AS n FROM map_files WHERE project = ?",
      project,
    );
    this.#found.clear();
    this.#cache.delete(hash);
    if (Number(kept?.["n"]) > this.maxKept) this.#makeRoom(project, release, now);
    if (other) this.dropUnused();
    return (
      other && `Release ${release} had another source map of ${name}, which this one replaces.`
    );
  }

  /** Keeps this release and those of the last hour, which may not be deployed yet. A map that several releases share counts once. */
  #makeRoom(project: number, release: string, now: number) {
    this.#store.run(
      `WITH ranked AS (
         SELECT rowid AS id, hash, size, row_number() OVER (
           ORDER BY release = ?2 DESC, (${RUNS} OR used > ?4) DESC, used DESC, rowid DESC) AS place
         FROM map_files WHERE project = ?1),
       counted AS (
         SELECT id, place, iif(row_number() OVER (PARTITION BY hash ORDER BY place) = 1, size, 0) AS n
         FROM ranked)
       DELETE FROM map_files WHERE rowid IN (
         SELECT id FROM (SELECT id, sum(n) OVER (ORDER BY place) AS total FROM counted)
         WHERE total > ?3)`,
      project,
      release,
      this.maxKept,
      now - HOUR,
    );
    this.dropUnused();
  }

  /** Those of a release that still runs stay: its first error can come much later. */
  prune(before: number) {
    this.#store.run(`DELETE FROM map_files WHERE used < ? AND NOT ${RUNS}`, before);
    this.dropUnused();
  }

  /** The same map can belong to several releases. */
  dropUnused() {
    this.#found.clear();
    this.#store.run("DELETE FROM maps WHERE hash NOT IN (SELECT hash FROM map_files)");
  }

  /** The map of a file in that release. Another release's could show a wrong place. */
  #find(project: number, release: string | undefined, file: string): Found | undefined {
    const path = pathOf(file);
    if (!path || !release) return undefined;
    const key = JSON.stringify([project, release, path]);
    if (this.#found.has(key)) return this.#found.get(key);
    const [row] = this.#store.rows(
      `SELECT rowid AS id, hash, used FROM map_files
       WHERE project = ? AND release = ? AND file IN (SELECT value FROM json_each(?))
       ORDER BY length(file) DESC LIMIT 1`,
      project,
      release,
      // /static/js/cart.js, /js/cart.js and /cart.js
      JSON.stringify(
        path
          .split("/")
          .slice(-50)
          .map((_, index, all) => `/${all.slice(index).join("/")}`),
      ),
    );
    const found = row as unknown as Found | undefined;
    if (this.#found.size >= 1000) this.#found.clear();
    this.#found.set(key, found);
    return found;
  }

  /** One that isn't in memory takes long to load. */
  #load(hash: string, mayLoad: boolean): Table | undefined {
    let table = this.#cache.get(hash);
    if (!this.#cache.has(hash)) {
      if (!mayLoad) return undefined;
      const [row] = this.#store.rows("SELECT body FROM maps WHERE hash = ?", hash);
      try {
        const text = gunzipSync(row?.["body"] as Uint8Array).toString();
        table = new Table(JSON.parse(text) as Part[]);
      } catch (error) {
        // The error itself must still arrive.
        console.error(`The source map ${hash} can't be read:`, error);
      }
    }
    // The one that was used last is the last to go.
    this.#cache.delete(hash);
    this.#cache.set(hash, table);
    let total = 0;
    for (const one of this.#cache.values()) total += one?.size ?? 0;
    for (const [old, one] of this.#cache) {
      if (total <= MAX_CACHED || old === hash) break;
      this.#cache.delete(old);
      total -= one?.size ?? 0;
    }
    return table;
  }

  /**
   * The event with readable places, and the first minified file that no map was found for. For new
   * ones, with the time, it also notes which maps are still needed.
   */
  resolve(project: number, event: Event, now?: number): Resolved {
    try {
      return this.#resolve(project, event, now);
    } catch (error) {
      // The error itself must still arrive.
      console.error("A stack trace can't be made readable:", error);
      return { event };
    }
  }

  #resolve(project: number, event: Event, now: number | undefined): Resolved {
    const started = performance.now();
    if (started - this.#busy.since > 60_000) {
      this.#busy = { since: started, times: new Map() };
      // What couldn't be read, for want of memory perhaps, gets another try.
      for (const [hash, table] of this.#cache) if (!table) this.#cache.delete(hash);
    }
    const { times } = this.#busy;
    const busy = times.get(project) ?? 0;
    const mayLoad = now === undefined || busy <= MAX_BUSY;
    const files = new Map<string, { found?: Found | undefined; table?: Table | undefined }>();
    const known = new Map<string, Original | undefined>();
    let missing: string | undefined;
    let size = 0;
    const read = ({ file, line, column }: Place): Original | undefined => {
      let script = files.get(file);
      if (!script) {
        const found = this.#find(project, event.release, file);
        script = {
          found,
          table: found && size < MAX_CACHED ? this.#load(found.hash, mayLoad) : undefined,
        };
        size += script.table?.size ?? 0;
        files.set(file, script);
      }
      // Only a minifier writes such long lines.
      if (!script.found && column > 500 && pathOf(file)) missing ??= file;
      const there = script.table?.find(line - 1, column - 1);
      return there && { ...there, line: there.line + 1, column: there.column + 1 };
    };
    /** A function that calls itself without end is at the same place each time. */
    const original = (place: Place | undefined) => {
      if (!place) return undefined;
      const key = `${place.file}:${place.line}:${place.column}`;
      if (!known.has(key) && known.size < MAX_FRAMES) known.set(key, read(place));
      return known.get(key);
    };
    /** Innermost first. */
    const all = (places: (Place | undefined)[]) => {
      const found = places.map(original);
      return found.map((one, index) => {
        if (!one) return undefined;
        const { name = "" } = places[index] ?? {};
        if (!one.isMinified) return { ...one, name };
        // t.submit [as onClick]. The class can have a new name in each build, and the method hasn't.
        const [sent = "", property] = name.slice(0, 200).split(/ \[as |\]/);
        const own = sent.replace(/^.*[. ]/, "");
        // A minifier's own names are short, and change with each build too.
        const isName = /^[\w$]+$/.test(own);
        if (isName && own.length > 3) return { ...one, name: own };
        // t.add is a method, and in HTMLButtonElement.n somebody's function n handles an event.
        const isMethod = isName && own.length > 1 && /^[\w$]{1,3}\./.test(sent);
        // The place before says what it called. That can also be a variable, such as "callback".
        const called = (isName && found[index + 1]?.name) || "";
        return {
          ...one,
          name: one.isDeclared(called) ? called : (property ?? (isMethod ? own : "")),
        };
      });
    };
    const data = withPlaces(event.data as Fields | undefined, all);
    if (now !== undefined) {
      for (const { found } of files.values())
        if (found && found.used < now - HOUR) {
          this.#store.run("UPDATE map_files SET used = ? WHERE rowid = ?", now, found.id);
          found.used = now;
        }
      times.set(project, busy + performance.now() - started);
    }
    return { event: data ? { ...event, data } : event, ...(missing && { missing }) };
  }
}

type Resolve = (places: (Place | undefined)[]) => (Place | undefined)[];

/** Changes the stack trace in an event's data, as text or as the frames of Sentry's SDKs. */
function withPlaces(data: Fields | undefined, resolve: Resolve): Fields | undefined {
  const text: unknown = data?.["attributes"]?.["exception.stacktrace"];
  if (typeof text === "string") {
    const lines = text.split("\n");
    const found = resolve(
      lines.map((line) => {
        const {
          name,
          other,
          file,
          line: row,
          column,
        } = PLACE.exec(line.slice(0, 2000))?.groups ?? {};
        return file
          ? { name: name ?? other ?? "", file, line: Number(row), column: Number(column) }
          : undefined;
      }),
    );
    if (!found.some(Boolean)) return undefined;
    const readable = lines.map((line, index) => {
      const place = found[index];
      if (!place) return line;
      const where = `${place.file}:${place.line}:${place.column}`;
      return place.name ? `    at ${place.name} (${where})` : `    at ${where}`;
    });
    const attributes = { ...data?.["attributes"], "exception.stacktrace": readable.join("\n") };
    return { ...data, attributes };
  }
  const sent = data?.["exception"];
  const errors: unknown = Array.isArray(sent) ? sent : sent?.["values"];
  if (!Array.isArray(errors)) return undefined;
  // The last one is the error that was thrown, and the others are its causes.
  const error = errors.at(-1) as Fields | null;
  const frames: unknown = error?.["stacktrace"]?.["frames"];
  if (!Array.isArray(frames)) return undefined;
  const inner = (frames as (Fields | null)[]).toReversed();
  const found = resolve(
    inner.map((frame) => {
      const { function: name, abs_path, filename, lineno, colno } = frame ?? {};
      const file = [abs_path, filename].find((one) => typeof one === "string" && pathOf(one));
      const [line, column] = [numberOf(lineno), numberOf(colno)];
      return file && line && column
        ? {
            name: typeof name === "string" ? name : "",
            file,
            line,
            column,
          }
        : undefined;
    }),
  );
  if (!found.some(Boolean)) return undefined;
  const readable = inner.map((frame, index) => {
    const place = found[index];
    if (!place) return frame;
    const { name, file, line, column } = place;
    // Whether it is the app's own code is seen by its real path. Its line of code is the minified one.
    const own = { in_app: undefined, abs_path: undefined, context_line: undefined };
    return { ...frame, ...own, function: name, filename: file, lineno: line, colno: column };
  });
  const stacktrace = { ...error?.["stacktrace"], frames: readable.toReversed() };
  return { ...data, exception: { values: [...errors.slice(0, -1), { ...error, stacktrace }] } };
}
