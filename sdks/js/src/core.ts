// Hoofbeat's SDK: beat() watches a job, capture() reports an error. It must never break the
// program it watches, so nothing here throws, and every request gives up after 2 seconds.
// This part runs in Node and in browsers. index.ts and browser.ts add what only one of them has.

export interface Options {
  /** `https://<key>@<host>/<project>`. Defaults to the HOOFBEAT_DSN environment variable. */
  dsn?: string | undefined;
  env?: string | undefined;
  release?: string | undefined;
  service?: string | undefined;
  /** Report errors that nothing catches, then exit as Node does. On by default, in Node only. */
  uncaught?: boolean;
}

export interface JobOptions {
  /** A cron expression, or "every 5 minutes". */
  schedule?: string;
  timezone?: string;
  /** Seconds a run may start late. */
  grace?: number;
  /** Seconds a run may take. */
  limit?: number;
  /** Bad results in a row before you hear about it. */
  failures?: number;
  /** What the numbers of a finished run must be, such as "rows > 0, duration < 600". */
  rules?: string;
}

/** What a run did, by name, such as `{ rows: 1200 }`. */
export type Numbers = Record<string, number | bigint>;

export interface BeatOptions<T = unknown> extends JobOptions {
  /** Makes the numbers of a finished run from what the job returned. */
  numbers?: (result: T) => Numbers | Promise<Numbers>;
}

export interface PingOptions extends JobOptions {
  state?: "run" | "ok" | "fail" | "log";
  run?: string;
  message?: string;
  count?: number;
  numbers?: Numbers;
}

export type Attributes = Record<string, string | number | boolean | undefined>;

/** What is known about one request or job. It goes along with each of its errors. */
export interface Context {
  user?: string | undefined;
  tags: Map<string, string>;
  steps: string[];
  /** Only in one that was kept for later: the span of that time, if there was one. */
  span?: Span | undefined;
}
interface Span {
  traceId: string;
  spanId: string;
}

export const newContext = (tags?: Map<string, string>): Context => ({
  tags: new Map(tags),
  steps: [],
});
/** For everything outside a request or job. */
const program = newContext();

/** What Node and browsers do in their own way. */
export const platform = {
  storage: undefined as
    { getStore(): Context | undefined; run<T>(context: Context, work: () => T): T } | undefined,
  fetch: (url: string, options: RequestInit) => fetch(url, options),
  /** Whether a request outlives its page. */
  keepalive: false,
  stack: (text: string) => text.slice(0, 100_000),
  allows: (_type: string, _message: string, _stack: string) => true,
  /** The path of the page. */
  page: (): string | undefined => undefined,
};

const TIMEOUT = 2000;
/** A report that failed twice is tried this often again, with a pause before each try. */
const LATE_TRIES = 15;
const PAUSE = 2000;
/** By then it says nothing any more. A serverless function can sleep between two tries. */
const MAX_WAIT = 90_000;
/** The most reports that wait for that. A loop of errors must not fill the memory. */
const MAX_LATE = 100;
/** A browser refuses more than 64 KB for all requests that may outlive the page, together. */
const MAX_KEEPALIVE = 60_000;
const node = typeof process === "object" ? process : undefined;
let target: { origin: string; key: string } | undefined;
let settings: Options = {};
let ready = false;
let warned = false;
const sending = new Set<Promise<void>>();
let late = 0;
/** Bundlers such as Next.js's copy this file into each route, and these belong to all copies. */
const shared = (name: string, make: () => unknown) =>
  ((globalThis as Record<symbol, unknown>)[Symbol.for(`hoofbeat.${name}`)] ??= make());
/** Errors that were reported, so one that nothing catches after that is not reported again. */
export const reported = shared("reported", () => new WeakSet()) as WeakSet<object>;
/** Those of `reported` that a request or job failed with, so not reported by the app itself. */
export const failures = shared("failures", () => new WeakSet()) as WeakSet<object>;
/** The request where an error came from, if it is reported somewhere else. */
export const origins = shared("origins", () => new WeakMap()) as WeakMap<object, Context>;

export function warn(problem: unknown) {
  if (!warned) console.warn(`Hoofbeat: ${String(problem)} (shown once)`);
  warned = true;
}

/** Nothing here may get in the way of the program. */
export function quietly<T extends unknown[]>(work: (...input: T) => void) {
  return (...input: T) => {
    try {
      work(...input);
    } catch {} // eslint-disable-line no-empty
  };
}

/** Where it sends to, and as what. */
export const current = () => ({ target, settings });

export function init(options: Options = {}): void {
  const { env } = node ?? { env: {} as Record<string, string | undefined> };
  settings = {
    ...options,
    env: options.env ?? env["HOOFBEAT_ENV"] ?? env["NODE_ENV"] ?? "production",
    release: options.release ?? env["HOOFBEAT_RELEASE"],
    service: options.service ?? env["HOOFBEAT_SERVICE"],
  };
  target = undefined;
  const dsn = options.dsn ?? env["HOOFBEAT_DSN"];
  try {
    if (dsn) target = { origin: new URL(dsn).origin, key: new URL(dsn).username };
    else warn("HOOFBEAT_DSN is not set, so nothing is sent");
  } catch {
    warn("HOOFBEAT_DSN is not a valid URL, so nothing is sent");
  }
  try {
    node?.removeListener?.("uncaughtException", onUncaught);
    if (target && options.uncaught !== false) node?.on?.("uncaughtException", onUncaught);
  } catch {} // eslint-disable-line no-empty -- Next.js's edge runtime has these, and they throw.
  ready = true;
}

/** Goes on in the background, as Hoofbeat may only be restarting. */
async function tryLater(attempt: () => Promise<void>, stop: number, most: number): Promise<void> {
  if (late >= most) return;
  late++;
  for (let tries = 0, isSent = false; !isSent && tries < LATE_TRIES; tries++) {
    await new Promise<void>((resolve) => {
      const timer: unknown = setTimeout(resolve, PAUSE);
      // The program may end. Browsers and edge runtimes have a number here.
      (timer as { unref?: () => void }).unref?.();
    });
    if (Date.now() > stop) break;
    isSent = await attempt().then(
      () => true,
      () => false,
    );
  }
  late--;
}

/** Done after two tries. When both failed, more follow in the background if `isLate` is fine. */
function send(
  path: (key: string) => string,
  body: unknown,
  isLate = true,
  begin = Date.now(),
): Promise<void> {
  if (!ready) init();
  if (!target) return Promise.resolve();
  const { origin, key } = target;
  // An answer can get lost. The ID tells the server that the next try is the same report. On a page
  // without https, a browser has no crypto.randomUUID().
  const id = `${begin}-${Math.random()}`;
  let [url, json] = ["", ""];
  try {
    url = origin + path(key);
    // Databases count in bigint, which JSON doesn't have.
    json = JSON.stringify(body, (_, value: unknown) =>
      typeof value === "bigint" ? Number(value) : value,
    );
  } catch (error) {
    warn(error);
    return Promise.resolve();
  }
  const attempt = async (mayOutlive: boolean) => {
    const keepalive = mayOutlive && new TextEncoder().encode(json).byteLength < MAX_KEEPALIVE;
    const response = await platform.fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        "idempotency-key": id,
        "hoofbeat-age": String((Date.now() - begin) / 1000),
      },
      body: json,
      ...(keepalive && { keepalive }),
      signal: AbortSignal.timeout(TIMEOUT),
      redirect: "manual", // Following one can turn a POST into a GET, which would mean "ok".
    });
    const answer = await response.text();
    if (response.status >= 500) throw new Error(`the server answered ${response.status}`);
    if (!response.ok || answer.includes('"warnings"'))
      warn(answer || `the server answered ${response.status || "with a redirect"}`);
  };
  const request = attempt(platform.keepalive)
    .catch(() => attempt(false))
    .catch((error: unknown) => {
      warn(error);
      // Errors leave room for the ends of runs.
      const most = path("").startsWith("/p/") ? MAX_LATE : MAX_LATE / 2;
      if (isLate) void tryLater(() => attempt(false), begin + MAX_WAIT, most);
    });
  sending.add(request);
  return request.finally(() => sending.delete(request));
}

/**
 * Counts a session of this release, and returns what counts its crash. Each is tried once: with a
 * second try it could count twice, and every page would send more while the server is down.
 */
export async function countSession(): Promise<() => unknown> {
  const { release, env } = settings;
  const to = target;
  if (!to || !release) return () => undefined;
  const count = async (crashed?: true) => {
    try {
      const { ok } = await platform.fetch(`${to.origin}/v1/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${to.key}` },
        body: JSON.stringify({ release, env, crashed }),
        keepalive: true,
        signal: AbortSignal.timeout(20_000),
      });
      return ok;
    } catch {
      return false; // Also in an old browser, which has no timeout().
    }
  };
  // A crash without its session would make the release look worse than it is.
  return (await count()) ? () => count(true) : () => undefined;
}

/** Waits until everything so far is sent. Call it before `process.exit()`. */
export async function flush(): Promise<void> {
  await Promise.all(sending);
}

/**
 * The span of OpenTelemetry that this runs in, if the app uses that. Its API keeps itself under these
 * two symbols, so that several copies of it work together. So they are the same in every 1.x.
 */
function currentSpan(): Span | undefined {
  try {
    const api = (globalThis as Record<symbol, any>)[Symbol.for("opentelemetry.js.api.1")];
    const key = Symbol.for("OpenTelemetry Context Key SPAN");
    return api?.context?.active().getValue(key)?.spanContext();
  } catch {
    return undefined;
  }
}

/** Next.js doesn't say when a request starts, so there the program's would be everybody's. */
export const currentContext = (): Context =>
  platform.storage?.getStore() ?? (node?.env?.["NEXT_RUNTIME"] ? newContext() : program);

/** The same context, with the span of now, for an error that is reported later from elsewhere. */
export const keepContext = (): Context =>
  Object.assign(Object.create(currentContext()) as Context, { span: currentSpan() });

/**
 * Gives `work` a context of its own, as each request and job gets one. It starts with the
 * program's tags, and never with those of the context around it: a timer that was started in a
 * request would otherwise keep that request's user.
 */
export const withContext = <T>(work: () => T): T =>
  platform.storage ? platform.storage.run(newContext(program.tags), work) : work();

/** Who is affected by the errors that follow. Only an id: names and addresses are not needed. */
export function setUser(id: string | number | null | undefined): void {
  // Without types, somebody may pass the whole user.
  const only: unknown = typeof id === "object" ? (id as { id?: unknown } | null)?.id : id;
  currentContext().user = only === undefined || only === null ? undefined : print(only);
}

/** Sent with the errors that follow. `undefined` removes the tag. */
export function setTag(name: string, value: string | number | boolean | undefined): void {
  const { tags } = currentContext();
  if (value === undefined) tags.delete(name);
  else if (tags.has(name) || tags.size < 50) tags.set(name, print(value).slice(0, 200));
}

/** What happened before an error. The last 30 are sent with it. */
export function addStep(text: string): void {
  const { steps } = currentContext();
  steps.push(
    `${new Date().toISOString()} ${print(text).slice(0, 1000).replace(/\s+/g, " ").slice(0, 200)}`,
  );
  if (steps.length > 30) steps.shift();
}

/** Sends one signal by hand, for a job that can't be wrapped in `beat()`. */
export const ping = (job: string, options: PingOptions = {}): Promise<void> =>
  sendPing(job, options);

/** `time` is when it happened, in milliseconds. */
async function sendPing(job: string, options: PingOptions, time?: number): Promise<void> {
  if (!ready) init();
  // A start that comes later could come after its end.
  const body = { env: settings.env, ...options, state: options.state ?? "ok" };
  const trace = currentSpan()?.traceId;
  // Not in the body, as older servers take a field that they don't know for what the job printed.
  const query = trace ? `?trace=${trace}` : "";
  const path = (key: string) => `/p/${key}/${encodeURIComponent(job)}${query}`;
  await send(path, body, body.state !== "run", time);
}

/** Runs `work` as the job: reports its start, its end, how long it took and any error. */
export const beat = <T>(
  job: string,
  work: () => T | Promise<T>,
  options: BeatOptions<T> = {},
): Promise<T> => withContext(() => runJob(job, work, options));

/** A run that `isMoved` stays open, until one with the same `run` goes on with it. */
export async function runJob<T>(
  job: string,
  work: () => T | Promise<T>,
  { numbers, ...options }: BeatOptions<T>,
  run: string = globalThis.crypto.randomUUID(),
  isMoved: (error: unknown) => boolean = () => false,
): Promise<T> {
  // Not awaited: the job starts at once. The end waits for it, so the two arrive in order.
  const started = ping(job, { ...options, state: "run", run });
  try {
    const result = await work();
    const sent = await count(numbers, result);
    const end = Date.now();
    await started;
    await sendPing(job, { state: "ok", run, ...(sent && { numbers: sent }) }, end);
    return result;
  } catch (error) {
    const end = Date.now();
    await started;
    if (isMoved(error)) throw error;
    await Promise.all([
      sendPing(job, { state: "fail", run, message: describe(error).message }, end),
      capture(error, { "hoofbeat.job": job, "hoofbeat.run": run }),
    ]);
    throw error;
  }
}

/** The job is done, so what goes wrong here must not make it fail. */
async function count<T>(numbers: BeatOptions<T>["numbers"], result: T) {
  try {
    return await numbers?.(result);
  } catch (error) {
    warn(`can't make the numbers of a job: ${describe(error).message}`);
    return undefined;
  }
}

/** An object without a prototype can't be turned into a string. */
function print(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "[unprintable]";
  }
}

/** Next.js's edge runtime and iframes have an Error of their own. */
export const isError = (value: unknown): value is Error =>
  value instanceof Error || Object.prototype.toString.call(value) === "[object Error]";

export function describe(error: unknown) {
  let [type, message, stack] = ["Error", "An unprintable value was thrown", ""];
  try {
    if (isError(error)) {
      type = String(error.name);
      stack = String(error.stack ?? "");
      let { cause } = error;
      for (let depth = 0; isError(cause) && depth < 5; depth++, cause = cause.cause)
        stack += `\nCaused by: ${cause.stack}`;
    }
    message = String(isError(error) ? error.message : error);
  } catch {} // eslint-disable-line no-empty
  // An error may hold a whole query or response. The server keeps this much of a message.
  return { type, message: message.slice(0, 10_000), stack: platform.stack(stack) };
}

/** Reports an error, as an OpenTelemetry log record. */
export async function capture(error: unknown, attributes: Attributes = {}): Promise<void> {
  await report(error, attributes, currentContext());
}

export async function report(
  error: unknown,
  attributes: Attributes,
  context: Context,
): Promise<void> {
  if (!ready) init();
  if (isError(error)) reported.add(error);
  const { type, message, stack } = describe(error);
  if (!platform.allows(type, message, stack)) return;
  const pairs = (values: Record<string, unknown>) =>
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => ({ key, value: { stringValue: print(value) } }));
  const { user, tags, steps } = context;
  const span = "span" in context ? context.span : currentSpan();
  const record = {
    timeUnixNano: `${Date.now()}000000`,
    severityNumber: 17,
    severityText: "ERROR",
    traceId: span?.traceId,
    spanId: span?.spanId,
    // Without a `body`: the server doesn't read it, and a browser limits how much is sent.
    attributes: [
      ...pairs({
        "url.path": platform.page(),
        ...Object.fromEntries(tags),
        "user.id": user,
        ...attributes,
        "exception.type": type,
        "exception.message": message,
        "exception.stacktrace": stack,
      }),
      ...(steps.length
        ? [
            {
              key: "hoofbeat.steps",
              value: { arrayValue: { values: steps.map((stringValue) => ({ stringValue })) } },
            },
          ]
        : []),
    ],
  };
  const resource = pairs({
    "service.name": settings.service,
    "service.version": settings.release,
    "deployment.environment.name": settings.env,
  });
  await send(() => "/v1/logs", {
    resourceLogs: [{ resource: { attributes: resource }, scopeLogs: [{ logRecords: [record] }] }],
  });
}

function onUncaught(error: unknown): void {
  const onlyUs = node?.listenerCount("uncaughtException") === 1;
  if (onlyUs) console.error(error);
  void (
    reported.has(error as object)
      ? Promise.resolve()
      : capture(error, { "hoofbeat.uncaught": true })
  )
    .then(flush)
    .then(() => {
      if (onlyUs) node?.exit(1);
    });
}
