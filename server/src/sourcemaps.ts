// Source maps turn a place in minified code back into the one that a person wrote. The code itself
// is never kept: only the names of files and functions, and where they are.
import { createHash } from "node:crypto";
import { SourceMap, type SourceMapPayload } from "node:module";
import { gunzipSync, gzipSync } from "node:zlib";
import { BadInput } from "./ingest.ts";
import type { Event, Store } from "./store.ts";

type Fields = Record<string, any>;

/** In characters. A map takes about 20 times as much memory while it is in use. */
const MAX_MAP = 5_000_000;
const MAX_CACHED = 5_000_000;
/** How long new errors may keep the server busy with this in a minute. Anyone can send errors. */
const MAX_BUSY = 3000;
/** What a project may keep, in bytes. The files that were not needed for longest go first. */
const MAX_KEPT = 500_000_000;
const MAX_FRAMES = 100;
const DAY = 86_400_000;

/** Chrome and Node: at total (https://shop.example/cart.js:1:712). Firefox and Safari: total@https://… */
const PLACE =
  /^(?:\s*at (?:async )?(?:(?<name>[^(]{1,200}) \()?|(?<other>[^@\s]{0,200})@)(?<file>\S+):(?<line>\d+):(?<column>\d+)\)?$/;

interface Place {
  name: string;
  file: string;
  line: number;
  column: number;
}

/** The file as it is named in the project: webpack://shop/./src/cart.ts?1a2b is src/cart.ts. */
const clean = (source: string) =>
  source
    .replace(/^[\w-]+:\/\/[^/]*\//, "")
    .replace(/^(?:\.{0,2}\/)+/, "")
    .replace(/\?.*$/, "")
    .slice(0, 300);

/** Only what is needed to look a place up. Leaves out the code that a map can hold. */
function slim(map: Fields): Fields {
  const { sections, sources, sourceRoot, names, mappings } = map;
  if (Array.isArray(sections))
    return {
      version: 3,
      sections: sections.map(({ offset, map: part }) => ({ offset, map: slim(part) })),
    };
  if (!Array.isArray(sources) || typeof mappings !== "string") throw new Error("no mappings");
  const root = sourceRoot ? `${String(sourceRoot).replace(/\/$/, "")}/` : "";
  return {
    version: 3,
    sources: sources.map((source) => clean(root + String(source ?? "unknown"))),
    names: Array.isArray(names) ? names.map((name) => String(name).slice(0, 200)) : [],
    mappings,
  };
}

/** The path of a script, whatever its host or drive: /assets/cart.js */
function pathOf(file: string): string | undefined {
  const address = file.replaceAll("\\", "/");
  try {
    const path = URL.canParse(address) ? new URL(address).pathname : `/${address}`;
    return /\.[cm]?js$/.test(path) ? decodeURIComponent(path) : undefined;
  } catch {
    return undefined;
  }
}

interface Found {
  id: number;
  hash: string;
  used: number;
}

export class SourceMaps {
  readonly #store: Store;
  readonly #cache = new Map<string, { map: SourceMap; size: number }>();
  #busy = { since: 0, time: 0 };

  constructor(store: Store) {
    this.#store = store;
  }

  /** Keeps the map of a file, which is named by its path below the site or the app. */
  add(project: number, release: string, file: string, body: Buffer, now: number) {
    let text: string;
    try {
      text = JSON.stringify(slim(JSON.parse(body.toString()) as Fields));
      if (text.length > MAX_MAP) throw new BadInput("The source map is too large.", 413);
      new SourceMap(JSON.parse(text) as SourceMapPayload);
    } catch (error) {
      throw error instanceof BadInput ? error : new BadInput("This is not a source map.");
    }
    const hash = createHash("sha256").update(text).digest("hex");
    const packed = gzipSync(text);
    this.#store.run("INSERT OR IGNORE INTO maps (hash, body) VALUES (?, ?)", hash, packed);
    this.#store.run(
      `INSERT OR REPLACE INTO map_files (project, release, file, hash, size, used)
       VALUES (?, ?, ?, ?, ?, ?)`,
      project,
      release,
      `/${file.replace(/^(?:\.{0,2}\/)+/, "")}`,
      hash,
      packed.length,
      now,
    );
    this.#store.run(
      `DELETE FROM map_files WHERE rowid IN (SELECT rowid FROM (
         SELECT rowid, sum(size) OVER (ORDER BY used DESC, rowid DESC) AS total
         FROM map_files WHERE project = ?) WHERE total > ?)`,
      project,
      MAX_KEPT,
    );
    this.dropUnused();
  }

  /** The same map can belong to several releases. */
  dropUnused() {
    this.#store.run("DELETE FROM maps WHERE hash NOT IN (SELECT hash FROM map_files)");
  }

  /** The map of a file in that release. Another release's could show a wrong place. */
  #find(project: number, release: string | undefined, file: string): Found | undefined {
    const path = pathOf(file);
    if (!path || !release) return undefined;
    const [found] = this.#store.rows(
      `SELECT rowid AS id, hash, used FROM map_files
       WHERE project = ?1 AND release = ?2 AND substr(?3, -length(file)) = file
       ORDER BY length(file) DESC LIMIT 1`,
      project,
      release,
      path,
    );
    return found as unknown as Found | undefined;
  }

  #load(hash: string): SourceMap | undefined {
    const known = this.#cache.get(hash);
    if (known) {
      // The one that was used last is the last to go.
      this.#cache.delete(hash);
      this.#cache.set(hash, known);
      return known.map;
    }
    const [row] = this.#store.rows("SELECT body FROM maps WHERE hash = ?", hash);
    if (!row) return undefined;
    const text = gunzipSync(row["body"] as Uint8Array).toString();
    const map = new SourceMap(JSON.parse(text) as SourceMapPayload);
    let total = text.length;
    for (const { size } of this.#cache.values()) total += size;
    for (const [old, { size }] of this.#cache) {
      if (total <= MAX_CACHED) break;
      this.#cache.delete(old);
      total -= size;
    }
    this.#cache.set(hash, { map, size: text.length });
    return map;
  }

  /**
   * The event with readable places, and the first minified file that no map was found for. As new
   * ones arrive, it also notes which maps are still needed, and leaves the rest for later when there
   * are too many.
   */
  resolve(project: number, event: Event, now?: number): { event: Event; missing?: string } {
    const started = performance.now();
    if (started - this.#busy.since > 60_000) this.#busy = { since: started, time: 0 };
    if (now !== undefined && this.#busy.time > MAX_BUSY) return { event };
    const files = new Map<string, Found | undefined>();
    let missing: string | undefined;
    const original = (place: Place | undefined) => {
      if (!place) return undefined;
      const { file, line, column } = place;
      if (!files.has(file)) files.set(file, this.#find(project, event.release, file));
      const found = files.get(file);
      // Only a minifier writes such long lines.
      if (!found && column > 500 && pathOf(file)) missing ??= file;
      const entry = found && this.#load(found.hash)?.findEntry(line - 1, column - 1);
      if (!entry || !("originalSource" in entry)) return undefined;
      if (!entry.originalSource || entry.generatedLine !== line - 1) return undefined;
      return {
        // What is called there, which is the name of the place before.
        calls: entry.generatedColumn === column - 1 ? (entry as { name?: string }).name : undefined,
        file: entry.originalSource,
        line: entry.originalLine + 1,
        column: entry.originalColumn + 1,
      };
    };
    /** Innermost first. */
    const all = (places: (Place | undefined)[]) => {
      const found = places.slice(0, MAX_FRAMES).map(original);
      return found.map((one, index) => {
        if (!one) return undefined;
        // A minifier's own names are short and change with each build, so they say nothing.
        const own = places[index]?.name ?? "";
        const name = /\w{4,}$/.test(own) ? own : (found[index + 1]?.calls ?? "");
        return { ...one, name };
      });
    };
    const data = withPlaces(event.data as Fields | undefined, all);
    if (now !== undefined) {
      for (const found of files.values())
        if (found && found.used < now - DAY)
          this.#store.run("UPDATE map_files SET used = ? WHERE rowid = ?", now, found.id);
      this.#busy.time += performance.now() - started;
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
  let isChanged = false;
  const values = errors.map((error: Fields | null) => {
    const frames: unknown = error?.["stacktrace"]?.["frames"];
    if (!Array.isArray(frames)) return error;
    const inner = (frames as (Fields | null)[]).toReversed();
    const found = resolve(
      inner.map((frame) => {
        const { function: name, abs_path, filename, lineno, colno } = frame ?? {};
        const file = [abs_path, filename].find((one) => typeof one === "string" && pathOf(one));
        return file && Number(lineno) && Number(colno)
          ? { name: String(name ?? ""), file, line: Number(lineno), column: Number(colno) }
          : undefined;
      }),
    );
    if (!found.some(Boolean)) return error;
    isChanged = true;
    const readable = inner.map((frame, index) => {
      const place = found[index];
      if (!place) return frame;
      const { name, file, line, column } = place;
      // Whether it is the app's own code is seen by its real path.
      const own = { in_app: undefined, abs_path: undefined };
      return { ...frame, ...own, function: name, filename: file, lineno: line, colno: column };
    });
    return { ...error, stacktrace: { ...error?.["stacktrace"], frames: readable.toReversed() } };
  });
  return isChanged ? { ...data, exception: { values } } : undefined;
}
