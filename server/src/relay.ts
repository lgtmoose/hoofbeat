// Passes a copy of each Sentry envelope on to the Sentry project that the team already has. Nothing
// here may slow down or break what Hoofbeat does itself, so a copy that can't go at once is dropped.
import type { IncomingMessage } from "node:http";
import { Agent } from "node:https";
import { isIP } from "node:net";
import { isAllowed, type Lookup, lookUp, safeFetch, words } from "./checks.ts";
import { BadInput, parseJson } from "./ingest.ts";
import type { Store } from "./store.ts";

const TIMEOUT = 10_000;
/** The most copies of one project on their way at once. */
const MAX_COPIES = 100;
/** The same in bytes, for all projects together. */
const MAX_BYTES = 30 * 1024 * 1024;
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
  /** How many are on their way. */
  copies: number;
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
      remembering(lookUp),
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
    if (isIP(host) ? !isAllowed(host, this.#allowPrivate) : !host.includes("."))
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
    const fresh: Target = { dsn, counts, until: new Map(), copies: 0 };
    this.#projects.set(project, fresh);
    return fresh;
  }

  counts = (project: number, dsn: string | null): Relayed | null =>
    dsn === null ? null : this.#of(project, dsn).counts;

  /**
   * Never throws. `kind` is what waits together when Sentry has had enough: a quota for replays
   * that is used up must not stop anything else.
   */
  async pass(
    project: number,
    kind: string,
    { headers, url }: IncomingMessage,
    address: string | undefined,
    body: Buffer,
  ) {
    let counts: Relayed | undefined;
    const lose = (how: "failed" | "dropped", reason: string) => {
      if (counts) Object.assign(counts, { [how]: counts[how] + 1, reason, at: Date.now() });
    };
    const size = body.length;
    try {
      const [row] = this.#store.rows("SELECT sentry FROM projects WHERE id = ?", project);
      if (!row?.["sentry"] || headers[MARK]) return;
      const dsn = String(row["sentry"]);
      const target = this.#of(project, dsn);
      const { until } = target;
      counts = target.counts;
      if (Date.now() < (until.get(kind) ?? 0)) return lose("dropped", "Sentry asked to wait");
      if (target.copies >= MAX_COPIES || this.#bytes + size > MAX_BYTES)
        return lose("dropped", "Too many were on their way");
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
      this.#bytes += size;
      try {
        const { status, headers: got } = await this.#send(
          origin + pathname.replace(/\/(\d+)$/, "/api/$1/envelope/"),
          {
            method: "POST",
            headers: {
              "content-type": "application/x-sentry-envelope",
              "x-sentry-auth": `Sentry sentry_version=7, ${sender}`,
              [MARK]: "1",
              ...(from && { "x-forwarded-for": String(from) }),
              ...(agent && { "user-agent": agent }),
              // For those who let only some sites send.
              ...(page && { origin: page }),
              ...(referer && { referer }),
            },
            body: Buffer.concat(end < 0 ? [line] : [line, body.subarray(end)]),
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
        else lose("failed", `Sentry answered ${status}`);
      } finally {
        target.copies--;
        this.#bytes -= size;
      }
    } catch (error) {
      const { name, message, cause } = error as Error;
      const isLate = name === "TimeoutError";
      const reason = cause instanceof Error ? words(cause) : message;
      lose("failed", isLate ? `No answer in ${TIMEOUT / 1000} seconds` : reason);
    }
  }
}
