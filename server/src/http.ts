import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Alerts } from "./alerts.ts";
import { api } from "./api.ts";
import { channelSetup } from "./channel-setup.ts";
import { problems, VERSION } from "./health.ts";
import * as ingest from "./ingest.ts";
import { agentToken, mcp } from "./mcp.ts";
import { callerOf, may, nameIn, type Caller, type Ways } from "./people.ts";
import { Relay } from "./relay.ts";
import { same } from "./sign-in.ts";
import { web, type Page } from "./web.ts";
import { StoreError, type Store } from "./store.ts";

const { BadInput } = ingest;
const MAX_FORM = 100 * 1024;
/** Our SDKs try a report for a minute and a half at most. */
const KEPT_MS = 180_000;
/** A report that is younger is not late: its time of arrival counts. Our SDKs wait longer. */
const LATE_MS = 1500;
/** Bigger bodies are handled one at a time, because parsing can take 60 times the memory. */
const SMALL = 16 * 1024;
/** The most that waits in memory, in bytes as sent. Small bodies may go over it. */
const MAX_WAITING = 100 * 1024 * 1024;

const PING_PATHS = [
  // Hoofbeat and Cronitor
  /^\/(?:p|ping)\/(?<key>\w+)\/(?<job>[^/]+)\/?$/,
  // Sentry
  /^\/api\/\d+\/cron\/(?<job>[^/]+)\/(?<key>\w+)\/?$/,
  // Healthchecks, hosted by itself under /ping
  /^(?:\/ping)?\/(?<key>[0-9a-f]{32})\/(?<job>[^/]+)(?:\/(?<state>start|fail|log|\d{1,3}))?\/?$/,
];

/** The release can also be in the body. */
const DEPLOY_PATH = /^\/deploy\/(?<key>\w+)(?:\/(?<release>[^/]+))?\/?$/;

const MAPS_PATH = /^\/sourcemaps\/(?<key>\w+)\/(?<release>[^/]+)\/?$/;

const bearer = (request: IncomingMessage) =>
  /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1];

/** What says why, unlike a fault of ours. */
const isRefusal = (error: unknown): error is Error =>
  error instanceof BadInput || error instanceof StoreError;
const isPage = (body: unknown): body is Page =>
  typeof body === "object" && body !== null && "headers" in body;

/** `token` does everything. A project's key can only send data. */
export function serve(
  store: Store,
  alerts: Alerts,
  token: string,
  url: URL,
  clock = Date.now,
  allowPrivate = false,
  ways: Ways = {},
  channels = channelSetup(store, alerts),
  tracker?: URL,
  relay = new Relay(store, url, allowPrivate),
): Server {
  const pages = web(store, alerts, { token, url, clock, ways, channels, tracker, relay });
  const answer = mcp(store, alerts, url, clock, allowPrivate);
  const answerApi = api(store, alerts, url, clock, channels, relay);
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
        // A small one always gets through: it may be a failure, or somebody who signs in.
        if (size > MAX_FORM && waiting > MAX_WAITING)
          throw new BadInput("Hoofbeat is busy. Try again.", 503);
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

  /** `made` is when the report was made. Only a late one counts from then. */
  async function record(
    owner: number,
    batch: ingest.Batch,
    made = clock(),
    isLate = false,
    agent?: string,
  ) {
    const now = clock();
    const at = isLate ? Math.max(now - KEPT_MS, made) : now;
    const { pings, events, visits = [], traces = [], vitals = [], metrics } = batch;
    const { types = [], problems = [] } = batch;
    const { errors, ignored } = await store.write(() => {
      const errors = [...problems];
      const ignored = new Set(batch.ignored);
      let stored = events.length + visits.length;
      const attempt = (names: string[], work: () => void) => {
        const error = store.attempt(work);
        if (error) errors.push(error);
        else stored++;
        if (error) for (const name of names) ignored.add(name);
      };
      for (const { ping } of pings)
        attempt(["check_in"], () => store.ping(owner, { ...ping, made }, now, at));
      store.addEvents(owner, events, { agent });
      if (visits.length) store.visit(owner, visits, now);
      const names = types.filter((one) => /^(span|transaction)$/.test(one));
      if (traces.length) attempt(names, () => store.traces.add(owner, traces, now));
      if (vitals.length) attempt(names, () => store.vitals.add(owner, vitals, now));
      if (metrics?.readings.length)
        attempt([], () => store.metrics.add(owner, metrics.readings, metrics.refused, now));
      const faults = errors.filter((error) => !isRefusal(error));
      // What is lost costs nothing else. When there is nothing else, the sender must notice, and
      // isn't blamed for a fault of ours. What is thrown gets into the log by itself.
      const thrown = stored ? undefined : (faults[0] ?? errors[0]);
      for (const fault of faults)
        if (fault !== thrown) console.error("Can't store a part of what was sent:", fault);
      if (thrown) throw thrown;
      return { errors, ignored: [...ignored] };
    });
    const reasons = errors.map((error) =>
      isRefusal(error)
        ? store.redactData(error.message).slice(0, 300)
        : "Hoofbeat could not store a part of this.",
    );
    const warnings = [
      ...pings.flatMap(({ warning }) => warning ?? []),
      ...[...new Set(reasons)].slice(0, 10),
    ];
    return {
      ...(batch.id && { id: batch.id }),
      ...(warnings.length && { warnings }),
      ...(ignored.length && { ignored }),
    };
  }

  function ping(request: IncomingMessage, url: URL, match: Record<string, string>) {
    const owner = project(match["key"]);
    // Before its body, which can take as long as the job.
    const arrival = clock();
    return withBody(request, (body) =>
      once(request, owner, body, () => storePing(owner, request, url, match, body, arrival)),
    );
  }

  async function storePing(
    owner: number,
    request: IncomingMessage,
    url: URL,
    match: Record<string, string>,
    body: Buffer,
    arrival: number,
  ) {
    const query = url.searchParams;
    // Healthchecks has the state in the path, which is the only one that can end in it.
    const known = "state" in match || query.has("state") || query.has("status");
    // Sentry's address takes only what Sentry's API takes, so its body is always fields.
    let field = known ? undefined : "state";
    if (url.pathname.startsWith("/api/")) field = "status";
    const type = request.headers["content-type"] ?? "";
    const { sent, output } = await ingest.parseBody(body, type, field, known);
    const input = {
      ...sent,
      ...Object.fromEntries(query),
      ...(query.has("rules") && { rules: query.getAll("rules").join(", ") }),
      ...(match["state"] && { state: match["state"] === "start" ? "run" : match["state"] }),
    };
    let job: string;
    try {
      job = decodeURIComponent(match["job"] ?? "");
    } catch {
      throw new BadInput("The job name is not valid.");
    }
    const parsed = ingest.parsePing(job, input, query.getAll("metric"), output);
    // How old it was when it was sent, and how long our proxy held it, as it does during a restart.
    const { "hoofbeat-age": age = 0, "hoofbeat-received": received = arrival } = request.headers;
    const made = Number(received) - 1000 * Number(age);
    const batch = { pings: [parsed], events: [], ignored: [] };
    // Less is just a slow network. Then the time of arrival counts, and also when its body has come
    // bit by bit, as the job printed it.
    const isLate = clock() - made >= LATE_MS && (age || clock() - arrival < LATE_MS);
    return record(owner, batch, made, Boolean(isLate));
  }

  async function envelope(request: IncomingMessage, url: URL) {
    // Once the sender is gone, its address is too.
    const from = request.socket.remoteAddress;
    const header = String(request.headers["x-sentry-auth"] ?? "");
    const given = /sentry_key=(\w+)/.exec(header)?.[1] ?? url.searchParams.get("sentry_key");
    const known = given ? project(given) : undefined;
    let isWhole = false;
    const answer = withBody(request, async (body) => {
      isWhole = true;
      // A tunnel sends no key of its own: the envelope's header names the DSN.
      const dsn = () => /"dsn":\s*"https?:\/\/(\w+)/.exec(body.subarray(0, 2000).toString())?.[1];
      const owner = known ?? project(dsn());
      let batch: ingest.Batch | undefined;
      try {
        batch = ingest.parseEnvelope(body, clock());
        return await record(owner, batch, undefined, false, request.headers["user-agent"]);
      } finally {
        // Also what can't be read or stored here: the SDK won't send it again.
        const types = batch?.types?.sort().join() ?? "";
        setImmediate(() => void relay.pass(owner, types, request, from, body));
      }
    });
    return answer.catch((error: unknown) => {
      if (known && !isWhole && error instanceof BadInput) relay.refused(known, request, error);
      throw error;
    });
  }

  function deployer(match: Record<string, string>) {
    const owner = store.deployOwner(match["key"] ?? "", clock());
    if (!owner) throw new BadInput("This needs the deploy key from the Releases page.", 401);
    return owner;
  }

  function releaseOf(match: Record<string, string>) {
    try {
      return decodeURIComponent(match["release"] ?? "");
    } catch {
      throw new BadInput("The release is not valid.");
    }
  }

  function sourceMap(request: IncomingMessage, url: URL, match: Record<string, string>) {
    const [owner, release] = [deployer(match), ingest.text(releaseOf(match))];
    const file = ingest.text(url.searchParams.get("file"), 500);
    if (!release || !file) throw new BadInput("This needs a release and ?file=.");
    return withBody(request, async (body) => {
      const warning = await store.write(() => store.maps.add(owner, release, file, body, clock()));
      return warning ? { warnings: [warning] } : {};
    });
  }

  function deploy(request: IncomingMessage, url: URL, match: Record<string, string>) {
    const owner = deployer(match);
    const event = request.headers["x-github-event"];
    return withBody(request, async (body) => {
      const given = Object.fromEntries(url.searchParams);
      if (match["release"]) given["release"] = releaseOf(match);
      const parsed = ingest.parseDeploy(
        ingest.deployBody(body, request.headers["content-type"] ?? ""),
        given,
        event && String(event),
      );
      if (!parsed) return { ignored: "Only deployments that succeeded are recorded." };
      const problem = await store.write(() => store.deploy(owner, parsed, clock()));
      return problem ? { warnings: [problem] } : {};
    });
  }

  /** OpenTelemetry's data. `refused` is what the answer calls those that aren't stored, and `parse`
   * also says how many they are, and why. */
  async function otlp(
    request: IncomingMessage,
    what: string,
    parse: (
      sent: Record<string, unknown>,
    ) => Partial<ingest.Batch> & { refused?: Map<string, number> },
  ) {
    const owner = project(bearer(request) ?? String(request.headers["x-hoofbeat-key"]));
    if (!request.headers["content-type"]?.includes("json"))
      throw new BadInput(
        "Only OTLP over HTTP with JSON is supported so far. Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json, or in Python OTEL_TRACES_EXPORTER=otlp_json_http, OTEL_LOGS_EXPORTER=otlp_json_http and OTEL_METRICS_EXPORTER=otlp_json_http.",
        415,
      );
    return withBody(request, (body) =>
      once(request, owner, body, async () => {
        const { refused = new Map(), ...batch } = parse(ingest.parseJson(body));
        const all = { pings: [], events: [], ignored: [], ...batch };
        const agent = request.headers["user-agent"];
        await record(owner, all, undefined, false, agent);
        const count = [...refused.values()].reduce((a, b) => a + b, 0);
        const errorMessage = [...refused].map(([why, some]) => `${some} ${why}.`).join(" ");
        // JSON has OTLP's 64-bit numbers as text.
        return { partialSuccess: count ? { [what]: String(count), errorMessage } : {} };
      }),
    );
  }

  /** What a browser says of one load of a page. */
  function visit(
    request: IncomingMessage,
    key: string | null | undefined,
    parse: (sent: Record<string, unknown>) => Partial<ingest.Batch>,
  ) {
    const owner = project(key);
    // Not once(): page loads would soon push out what it remembers of jobs and errors.
    return withBody(request, (body) =>
      record(owner, { pings: [], events: [], ignored: [], ...parse(ingest.parseJson(body)) }),
    );
  }

  /** A page of another site must not use a token, wherever it got one. */
  function refuseOthers({ headers: { origin } }: IncomingMessage) {
    if (origin && origin !== url.origin) throw new BadInput("Another site sent this.", 403);
  }

  async function agent(request: IncomingMessage) {
    refuseOthers(request);
    const given = bearer(request) ?? "";
    const all = ["read", "write", "setup"] as const;
    const shared = all.find((one) => same(given, agentToken(token, one)));
    const person = shared ? undefined : callerOf(store, given, clock());
    if (!shared && !person) {
      store.refused("sent /mcp a wrong token, or none");
      throw new BadInput(
        "Send a token of your own, from the Account page, or an agent token, from the Projects page.",
        401,
      );
    }
    store.actAs(`${person ? nameIn(person) : "An agent with a shared token"}, over MCP`);
    const access = shared ?? (may(person, "member") ? "setup" : "read");
    if (request.method !== "POST") throw new BadInput("Only POST is supported.", 405);
    return read(request, MAX_FORM, (body) =>
      answer({ headers: request.headers, body, access, name: person?.name }),
    );
  }

  /**
   * What was taken in lately. Our SDKs send the same ID with each try, as an answer can get lost.
   * Only for a body that is complete, or a connection that hangs would block the next try.
   */
  const taken = new Map<string, { at: number; done: Promise<unknown> }>();
  function once(
    request: IncomingMessage,
    owner: number,
    body: Buffer,
    work: () => Promise<unknown>,
  ): Promise<unknown> {
    const id = request.headers["idempotency-key"];
    if (!id) return work();
    const all = [owner, request.method, request.url, id].join("\n");
    const key = createHash("sha256").update(`${all}\n`).update(body).digest("base64");
    const at = performance.now();
    for (const [old, one] of taken)
      if (taken.size >= 100_000 || one.at < at - KEPT_MS) taken.delete(old);
      else break;
    const before = taken.get(key);
    if (before) return before.done.catch(() => once(request, owner, body, work));
    const done = work();
    taken.set(key, { at, done });
    done.catch(() => taken.delete(key));
    return done;
  }

  async function route(request: IncomingMessage, response: ServerResponse): Promise<unknown> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const { pathname } = url;
    const { method } = request;
    if (pathname === "/health") {
      const { stuck, found } = await problems(store, alerts);
      // Only a restart fixes a stuck process. It wouldn't fix a full disk or Slack being down.
      if (stuck) response.statusCode = 503;
      return { ok: !found.length, version: VERSION, problems: found };
    }
    // For what is typed or written by hand, which is never packed.
    const unpacked = async () => {
      if (request.headers["content-encoding"]) throw new BadInput("Send it unpacked.", 415);
      return read(request, MAX_FORM, (body) => body);
    };
    if (pathname.startsWith("/api/v1/")) {
      refuseOthers(request);
      // Only the token counts here. A session's cookie would let another site's form in.
      const given = bearer(request) ?? "";
      const caller: Caller | undefined = same(given, token)
        ? { role: "admin" }
        : callerOf(store, given, clock());
      if (!caller) {
        store.refused("sent the API a wrong token, or none");
        throw new BadInput("Send the admin token, or one of your own from the Account page.", 401);
      }
      store.actAs(`${caller.name ? nameIn(caller) : "The admin token"}, over the API`);
      return answerApi(request, url, unpacked, caller);
    }
    if (pathname === "/mcp") return agent(request);

    // Pages never get the open CORS header below.
    const page = await pages(request, url, unpacked);
    if (page) return page;

    // Browsers send from other sites. Sending is all that a project key allows.
    response.setHeader("access-control-allow-origin", "*");
    if (method === "OPTIONS") {
      response.setHeader("access-control-allow-headers", "*, authorization");
      return {};
    }
    if (method === "POST" && pathname === "/v1/logs")
      return otlp(request, "rejectedLogRecords", (sent) => ({
        events: ingest.parseOtlpLogs(sent, clock()),
      }));
    if (method === "POST" && pathname === "/v1/traces")
      return otlp(request, "rejectedSpans", (sent) => ingest.parseOtlpTraces(sent, clock()));
    if (method === "POST" && pathname === "/v1/metrics")
      return otlp(request, "rejectedDataPoints", ingest.parseOtlpMetrics);
    if (method === "POST" && pathname === "/v1/sessions")
      return visit(request, bearer(request), (sent) => ({ visits: [ingest.parseVisit(sent)] }));
    // With a header, a browser would first ask whether it may, while its page is being left.
    if (method === "POST" && pathname === "/v1/vitals")
      return visit(request, url.searchParams.get("key"), (sent) => ({
        vitals: [ingest.parseVitals(sent)],
      }));
    if (method === "POST" && /^\/api\/\d+\/envelope\/?$/.test(pathname))
      return envelope(request, url);
    const deployed = method === "POST" && DEPLOY_PATH.exec(pathname)?.groups;
    if (deployed) {
      response.statusCode = 202;
      return deploy(request, url, deployed);
    }
    const mapped = method === "POST" && MAPS_PATH.exec(pathname)?.groups;
    if (mapped) return sourceMap(request, url, mapped);
    const match = PING_PATHS.map((path) => path.exec(pathname)?.groups).find(Boolean);
    if (match && ["GET", "HEAD", "POST"].includes(method ?? "")) {
      response.statusCode = 202;
      return ping(request, url, match);
    }
    if (method === "GET" && request.headers.accept?.includes("text/html")) {
      const lost = await pages(request, url, unpacked, true);
      if (lost) {
        response.removeHeader("access-control-allow-origin");
        return lost;
      }
    }
    throw new BadInput("Not found.", 404);
  }

  // A body that never ends must not hold its memory for long.
  return createServer({ requestTimeout: 60_000 }, (request, response) => {
    const send = (body: unknown) => {
      if (isPage(body)) return response.writeHead(body.status, body.headers).end(body.body);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    };
    const refuse = (error: unknown) => {
      const known = isRefusal(error);
      if (!known) console.error(error);
      response.statusCode = error instanceof BadInput ? error.status : 500;
      // Not 429: Sentry's SDKs would then drop everything else, errors too, for a minute.
      if (error instanceof StoreError) response.statusCode = 400;
      // The rest of a refused body is never read, so the connection can't be used again.
      if (!request.complete) response.setHeader("connection", "close");
      send({ error: known ? error.message : "Hoofbeat could not handle this request." });
    };
    store.asker.run({}, () => void route(request, response).then(send).catch(refuse));
  });
}
