import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Alerts } from "./alerts.ts";
import { problems } from "./health.ts";
import * as ingest from "./ingest.ts";
import { web, type Page } from "./web.ts";
import { StoreError, type Store } from "./store.ts";

const { BadInput } = ingest;
const MAX_FORM = 100 * 1024;
/** Bigger bodies are handled one at a time, because parsing can take 60 times the memory. */
const SMALL = 16 * 1024;
/** The most that waits in memory, in bytes as sent. */
const MAX_WAITING = 100 * 1024 * 1024;
const MAX_ANSWER = 20_000_000;

const PING_PATHS = [
  // Hoofbeat and Cronitor
  /^\/(?:p|ping)\/(?<key>\w+)\/(?<job>[^/]+)\/?$/,
  // Sentry
  /^\/api\/\d+\/cron\/(?<job>[^/]+)\/(?<key>\w+)\/?$/,
  // Healthchecks, hosted by itself under /ping
  /^(?:\/ping)?\/(?<key>[0-9a-f]{32})\/(?<job>[^/]+)(?:\/(?<state>start|fail|log|\d{1,3}))?\/?$/,
];

const bearer = (request: IncomingMessage) =>
  /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1];

function same(given: string | undefined, expected: string): boolean {
  const [a, b] = [Buffer.from(given ?? ""), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

const isPage = (body: unknown): body is Page =>
  typeof body === "object" && body !== null && "headers" in body;

/** `token` reads data. A project's key can only send it. */
export function serve(
  store: Store,
  alerts: Alerts,
  token: string,
  url: URL,
  clock = Date.now,
): Server {
  const pages = web(store, alerts, { token, url, clock });
  const project = (key: string | null | undefined): number => {
    const found = store.owner(key ?? "", clock());
    if (!found) throw new BadInput("Unknown project key.", 401);
    return found;
  };

  let waiting = 0;
  /** Runs `work` on the body as it was sent. */
  async function read<T>(
    request: IncomingMessage,
    limit: number,
    work: (body: Buffer) => T | Promise<T>,
  ): Promise<T> {
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of request as AsyncIterable<Buffer>) {
        size += chunk.length;
        waiting += chunk.length;
        if (size > limit) throw new BadInput("The body is too large.", 413);
        if (waiting > MAX_WAITING) throw new BadInput("Hoofbeat is busy. Try again.", 503);
        chunks.push(chunk);
      }
      return await work(Buffer.concat(chunks));
    } finally {
      waiting -= size;
    }
  }

  let turn: Promise<unknown> = Promise.resolve();
  /** Runs `work` on the body, and a large body only when those before it are stored. */
  async function withBody<T>(request: IncomingMessage, work: (body: Buffer) => Promise<T>) {
    return read(request, ingest.MAX_BODY, (sent) => {
      const unpack = (limit: number) =>
        ingest.decompress(sent, request.headers["content-encoding"], limit);
      let small: Buffer | undefined;
      try {
        small = unpack(SMALL);
      } catch (error) {
        if (!(error instanceof BadInput) || error.status !== 413) throw error;
      }
      if (small) return work(small);
      const result = turn.then(() => work(unpack(ingest.MAX_BODY)));
      // The clock's checks get their turn in between.
      turn = result.catch(() => undefined).then(() => new Promise((next) => setTimeout(next)));
      return result;
    });
  }

  async function record(owner: number, batch: ingest.Batch) {
    const now = clock();
    await store.write(() => {
      for (const { ping } of batch.pings) store.ping(owner, ping, now);
      store.addEvents(owner, batch.events);
    });
    const warnings = batch.pings.flatMap(({ warning }) => warning ?? []);
    return {
      ...(batch.id && { id: batch.id }),
      ...(warnings.length && { warnings }),
      ...(batch.ignored.length && { ignored: batch.ignored }),
    };
  }

  /** What a ping's body says. A job may also post its own output, as JSON that isn't meant for us. */
  function fieldsOf(body: Buffer, isJson: boolean, stateKnown: boolean): Record<string, unknown> {
    if (!isJson || !body.length) return { message: body.toString() };
    try {
      const sent = ingest.parseJson(body);
      if (stateKnown) delete sent["state"];
      if (stateKnown || (sent["state"] === undefined && !ingest.isState(sent["status"])))
        delete sent["status"];
      return sent;
    } catch (error) {
      // Without a state, this could be a failure that would count as a success.
      if (!stateKnown) throw error;
      return { message: body.toString() };
    }
  }

  function ping(request: IncomingMessage, url: URL, match: Record<string, string>) {
    const owner = project(match["key"]);
    return withBody(request, async (body) => storePing(owner, request, url, match, body));
  }

  function storePing(
    owner: number,
    request: IncomingMessage,
    url: URL,
    match: Record<string, string>,
    body: Buffer,
  ) {
    const query = url.searchParams;
    // Healthchecks keeps every body as it is. Only its addresses can end in a state.
    const isJson = !("state" in match) && !!request.headers["content-type"]?.includes("json");
    const input = {
      ...fieldsOf(body, isJson, query.has("state") || query.has("status")),
      ...Object.fromEntries(query),
      ...(match["state"] && { state: match["state"] === "start" ? "run" : match["state"] }),
    };
    let job: string;
    try {
      job = decodeURIComponent(match["job"] ?? "");
    } catch {
      throw new BadInput("The job name is not valid.");
    }
    const parsed = ingest.parsePing(job, input, query.getAll("metric"));
    return record(owner, { pings: [parsed], events: [], ignored: [] });
  }

  async function envelope(request: IncomingMessage, url: URL) {
    const header = String(request.headers["x-sentry-auth"] ?? "");
    const given = /sentry_key=(\w+)/.exec(header)?.[1] ?? url.searchParams.get("sentry_key");
    const known = given ? project(given) : undefined;
    return withBody(request, async (body) => {
      // A tunnel sends no key of its own: the envelope's header names the DSN.
      const dsn = () => /"dsn":\s*"https?:\/\/(\w+)/.exec(body.subarray(0, 2000).toString())?.[1];
      return record(known ?? project(dsn()), ingest.parseEnvelope(body, clock()));
    });
  }

  async function logs(request: IncomingMessage) {
    const owner = project(bearer(request) ?? String(request.headers["x-hoofbeat-key"]));
    if (!request.headers["content-type"]?.includes("json"))
      throw new BadInput("Only OTLP over HTTP with JSON is supported so far.", 415);
    return withBody(request, async (body) => {
      const events = ingest.parseOtlpLogs(ingest.parseJson(body), clock());
      await record(owner, { pings: [], events, ignored: [] });
      return { partialSuccess: {} };
    });
  }

  async function api(request: IncomingMessage, url: URL) {
    if (!same(bearer(request), token)) throw new BadInput("Send the admin token.", 401);
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 1000);
    const kind = url.searchParams.get("kind") ?? "error";
    if (url.pathname === "/api/v1/jobs") return { jobs: store.jobs() };
    if (url.pathname === "/api/v1/alerts") return { alerts: alerts.list(limit) };
    if (url.pathname === "/api/v1/alerts/test" && request.method === "POST")
      return { channels: await alerts.test() };
    if (url.pathname === "/api/v1/issues") return { issues: store.issues("open", {}, limit) };
    if (url.pathname === "/api/v1/changes") return { changes: store.changes(limit) };
    if (url.pathname === "/api/v1/events") {
      const sql = `SELECT * EXCLUDE size FROM (
          SELECT *, sum(length(data::VARCHAR)) OVER (ORDER BY seq DESC) AS size
          FROM (SELECT * FROM events WHERE kind = $1 ORDER BY seq DESC LIMIT $2))
        WHERE size IS NULL OR size < ${MAX_ANSWER} ORDER BY seq DESC`;
      const rows = await store.query(sql, [kind, limit]);
      return {
        events: rows.map((row) => ({
          ...row,
          data: JSON.parse((row["data"] as string | null) ?? "null") as unknown,
        })),
      };
    }
    throw new BadInput("Not found.", 404);
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const { pathname } = url;
    const { method } = request;
    if (pathname === "/health") {
      const { stuck, found } = await problems(store, alerts);
      // Only a restart fixes a stuck process. It wouldn't fix a full disk or Slack being down.
      if (stuck) response.statusCode = 503;
      return { ok: !found.length, problems: found };
    }
    if (pathname.startsWith("/api/v1/")) return api(request, url);

    // Pages never get the open CORS header below.
    const page = await pages(request, url, async () => {
      // A browser never packs a form.
      if (request.headers["content-encoding"]) throw new BadInput("Send the form unpacked.", 415);
      return read(request, MAX_FORM, (body) => body);
    });
    if (page) return page;

    // Browsers send from other sites. Sending is all that a project key allows.
    response.setHeader("access-control-allow-origin", "*");
    if (method === "OPTIONS") {
      response.setHeader("access-control-allow-headers", "*, authorization");
      return {};
    }
    if (method === "POST" && pathname === "/v1/logs") return logs(request);
    if (method === "POST" && /^\/api\/\d+\/envelope\/?$/.test(pathname))
      return envelope(request, url);
    const match = PING_PATHS.map((path) => path.exec(pathname)?.groups).find(Boolean);
    if (match && ["GET", "HEAD", "POST"].includes(method ?? "")) {
      response.statusCode = 202;
      return ping(request, url, match);
    }
    throw new BadInput("Not found.", 404);
  }

  return createServer((request, response) => {
    const send = (body: unknown) => {
      if (isPage(body)) return response.writeHead(body.status, body.headers).end(body.body);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    };
    const refuse = (error: unknown) => {
      const known = error instanceof BadInput || error instanceof StoreError;
      if (!known) console.error(error);
      response.statusCode = error instanceof BadInput ? error.status : 500;
      // Not 429: Sentry's SDKs would then drop everything else, errors too, for a minute.
      if (error instanceof StoreError) response.statusCode = 400;
      // The rest of a refused body is never read, so the connection can't be used again.
      if (!request.complete) response.setHeader("connection", "close");
      send({ error: known ? error.message : "Hoofbeat could not handle this request." });
    };
    route(request, response).then(send).catch(refuse);
  });
}
