// Passes a copy of each Sentry envelope on to the Sentry project that the team already has. Nothing
// here may slow down or break what Hoofbeat does itself, so a copy that can't go at once is dropped.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Agent } from "node:https";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { isAllowed, type Lookup, lookUp, ofSystem, safeFetch, words } from "./checks.ts";
import { BadInput, MAX_BODY, parseJson } from "./ingest.ts";
import type { Store } from "./store.ts";

const TIMEOUT = 10_000;
/** The most copies of one project on their way at once. */
const MAX_COPIES = 100;
/** The same in bytes, for all projects together, each as large as it is in memory: unpacked until
 * it is packed. One project gets a third, so the largest envelope
 * still fits, and one that is slow leaves room for others. */
const MAX_BYTES = 3 * MAX_BODY;
/** Smaller ones aren't packed, as in Sentry's own SDK for Node. */
const SMALL = 32 * 1024;
const pack = promisify(gzip);
/** Whatever Sentry asks for, it is tried again after an hour. */
const MAX_PAUSE = 3600;
/** Anybody can make up types, so only so many kinds are remembered. */
const MAX_KINDS = 100;
/** How long the addresses of a host are used before its name is looked up again. */
const REMEMBER = 30_000;
/** Only on copies. They are never passed on again, so two servers can't send them in circles. */
const MARK = "hoofbeat-relay";

/** What became of the copies of a project since the start, or since its DSN was changed. */
export interface Relayed {
  passed: number;
  failed: number;
  dropped: number;
  /** Why the last one failed or was dropped, and when. */
  reason?: string;
  at?: number;
}

interface Target {
  dsn: string;
  counts: Relayed;
  /** When each kind of envelope may be sent again. */
  until: Map<string, number>;
  /** How many are on their way, and their bytes. */
  copies: number;
  bytes: number;
}

/** One lookup for many copies. Whether an address is allowed is still checked for each. */
export function remembering(lookup: Lookup): Lookup {
  const known = new Map<string, { at: number; found: Promise<string[]> }>();
  return (host) => {
    const last = known.get(host);
    if (last && Date.now() - last.at < REMEMBER) return last.found;
    const found = lookup(host);
    known.set(host, { at: Date.now(), found });
    found.catch(() => known.delete(host));
    return found;
  };
}

export class Relay {
  #store: Store;
  #url: URL;
  #allowPrivate: boolean;
  #send: ReturnType<typeof safeFetch>;
  #projects = new Map<number, Target>();
  #bytes = 0;

  /** `send` is another one in tests. */
  constructor(
    store: Store,
    url: URL,
    allowPrivate = false,
    // Its own connections, which stay open: a new one for each copy would take most of the time.
    send = safeFetch(
      allowPrivate,
      remembering(allowPrivate ? ofSystem : lookUp),
      new Agent({ keepAlive: true, timeout: 30_000 }),
    ),
  ) {
    this.#store = store;
    this.#url = url;
    this.#allowPrivate = allowPrivate;
    this.#send = send;
  }

  /** Refuses what can't be a DSN of Sentry's. Where its name leads is checked at each connection. */
  check(given: string): string {
    const dsn = URL.parse(given);
    if (dsn?.protocol !== "https:" || !/^\w+$/.test(dsn.username) || !/\/\d+$/.test(dsn.pathname))
      throw new BadInput("A Sentry DSN looks like https://<key>@<host>/<number of the project>.");
    const host = dsn.hostname.replace(/^\[|\]$/g, "");
    if (
      isIP(host) ? !isAllowed(host, this.#allowPrivate) : !this.#allowPrivate && !host.includes(".")
    )
      throw new BadInput("The host of the Sentry DSN must be public.");
    if (dsn.host === this.#url.host)
      throw new BadInput("This DSN is Hoofbeat's own. Use the one that Sentry shows.");
    // Without the secret that old ones have, because everybody in the team sees it.
    return `https://${dsn.username}@${dsn.host}${dsn.pathname}`;
  }

  #of(project: number, dsn: string) {
    const known = this.#projects.get(project);
    if (known?.dsn === dsn) return known;
    const counts = { passed: 0, failed: 0, dropped: 0 };
    const fresh: Target = { dsn, counts, until: new Map(), copies: 0, bytes: 0 };
    this.#projects.set(project, fresh);
    return fresh;
  }

  counts = (project: number, dsn: string | null): Relayed | null =>
    dsn === null ? null : this.#of(project, dsn).counts;

  /** Where the copies of a project go, unless this is one itself. */
  #target(project: number, headers: IncomingMessage["headers"]) {
    const [row] = this.#store.rows("SELECT sentry FROM projects WHERE id = ?", project);
    if (!row?.["sentry"] || headers[MARK]) return undefined;
    return this.#of(project, String(row["sentry"]));
  }

  #lose({ counts }: Target, how: "failed" | "dropped", reason: string) {
    Object.assign(counts, { [how]: counts[how] + 1, reason, at: Date.now() });
  }

  /** Counts an envelope that Hoofbeat refused before it had all of it. */
  refused(project: number, { headers }: IncomingMessage, { message }: BadInput) {
    const target = this.#target(project, headers);
    if (target) this.#lose(target, "dropped", message.replace(/\.$/, ""));
  }

  /**
   * Never throws. Envelopes with the same `types` wait together when Sentry has had enough: a quota for replays
   * that is used up must not stop anything else.
   */
  async pass(
    project: number,
    types: string,
    { headers, url }: IncomingMessage,
    address: string | undefined,
    body: Buffer,
  ) {
    let target: Target | undefined;
    try {
      target = this.#target(project, headers);
      if (!target) return;
      const { dsn, until, counts } = target;
      // Anybody can make up long ones.
      const kind = createHash("sha256").update(types).digest("base64");
      for (const [one, time] of until) if (time <= Date.now()) until.delete(one);
      if (until.has(kind)) return this.#lose(target, "dropped", "Sentry asked to wait");
      let size = body.length;
      if (
        target.copies >= MAX_COPIES ||
        target.bytes + size > MAX_BYTES / 3 ||
        this.#bytes + size > MAX_BYTES
      )
        return this.#lose(target, "dropped", "Too many were on their way");
      const { origin, username, pathname } = new URL(dsn);
      const end = body.indexOf(10);
      const first = parseJson(end < 0 ? body : body.subarray(0, end));
      // Sentry finds its rules for sampling a trace by the key in it.
      const trace = first["trace"] as { public_key?: unknown } | null | undefined;
      const ours = "SELECT 1 FROM keys WHERE key = ? AND project = ?";
      const key = trace?.public_key;
      if (trace && typeof key === "string" && this.#store.rows(ours, key, project).length)
        trace.public_key = username;
      const line = Buffer.from(JSON.stringify({ ...first, ...("dsn" in first && { dsn }) }));
      const auth = String(headers["x-sentry-auth"] ?? "");
      const client = /sentry_client=([\w./-]+)/.exec(`${auth} ${url?.replaceAll("%2F", "/")}`)?.[1];
      const sender = `sentry_key=${username}${client ? `, sentry_client=${client}` : ""}`;
      // The one before Hoofbeat, as Sentry reads it from its own proxies.
      const from = headers["x-forwarded-for"] ?? address?.replace("::ffff:", "");
      const { "user-agent": agent, origin: page, referer } = headers;
      target.copies++;
      target.bytes += size;
      this.#bytes += size;
      try {
        body = Buffer.concat(end < 0 ? [line] : [line, body.subarray(end)]);
        const isPacked = size > SMALL;
        if (isPacked) {
          // The least work. What repeats itself, as in a small body that unpacks to a large one, still
          // gets small.
          body = await pack(body, { level: 1 });
          target.bytes += body.length - size;
          this.#bytes += body.length - size;
          size = body.length;
        }
        const { status, headers: got } = await this.#send(
          origin + pathname.replace(/\/(\d+)$/, "/api/$1/envelope/"),
          {
            method: "POST",
            headers: {
              "content-type": "application/x-sentry-envelope",
              "x-sentry-auth": `Sentry sentry_version=7, ${sender}`,
              ...(isPacked && { "content-encoding": "gzip" }),
              [MARK]: "1",
              ...(from && { "x-forwarded-for": String(from) }),
              ...(agent && { "user-agent": agent }),
              // For those who let only some sites send.
              ...(page && { origin: page }),
              ...(referer && { referer }),
            },
            body,
            redirect: "manual",
            signal: AbortSignal.timeout(TIMEOUT),
          },
        );
        if (status === 429) {
          const seconds = Math.min(Number(got.get("retry-after")) || 60, MAX_PAUSE);
          if (until.size >= MAX_KINDS) until.clear();
          until.set(kind, Date.now() + seconds * 1000);
        }
        if (status >= 200 && status < 300) counts.passed++;
        else this.#lose(target, "failed", `Sentry answered ${status}`);
      } finally {
        target.copies--;
        target.bytes -= size;
        this.#bytes -= size;
      }
    } catch (error) {
      const { name, message, cause } = error as Error;
      const isLate = name === "TimeoutError";
      const reason = cause instanceof Error ? words(cause) : message;
      if (target)
        this.#lose(target, "failed", isLate ? `No answer in ${TIMEOUT / 1000} seconds` : reason);
    }
  }
}
