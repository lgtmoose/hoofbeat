// Hoofbeat's SDK: beat() watches a job, capture() reports an error. It must never break the
// program it watches, so nothing here throws, and every request gives up after 2 seconds.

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
}

export interface PingOptions extends JobOptions {
  state?: "run" | "ok" | "fail" | "log";
  run?: string;
  message?: string;
  count?: number;
}

const TIMEOUT = 2000;
const node = typeof process === "object" ? process : undefined;
let target: { origin: string; key: string } | undefined;
let settings: Options = {};
let ready = false;
let warned = false;
const sending = new Set<Promise<void>>();
/** Errors that were reported, so one that nothing catches after that is not reported again. */
const reported = new WeakSet<object>();

function warn(problem: unknown) {
  if (!warned) console.warn(`Hoofbeat: ${String(problem)} (shown once)`);
  warned = true;
}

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
  node?.removeListener?.("uncaughtException", onUncaught);
  if (target && options.uncaught !== false) node?.on?.("uncaughtException", onUncaught);
  ready = true;
}

function send(path: (key: string) => string, body: unknown): Promise<void> {
  if (!ready) init();
  if (!target) return Promise.resolve();
  const { origin, key } = target;
  const attempt = async () => {
    const response = await fetch(origin + path(key), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT),
      redirect: "manual", // Following one can turn a POST into a GET, which would mean "ok".
    });
    const answer = await response.text();
    if (response.status >= 500) throw new Error(`the server answered ${response.status}`);
    if (!response.ok || answer.includes('"warnings"'))
      warn(answer || `the server answered ${response.status || "with a redirect"}`);
  };
  const request = attempt().catch(attempt).catch(warn);
  sending.add(request);
  return request.finally(() => sending.delete(request));
}

/** Waits until everything so far is sent. Call it before `process.exit()`. */
export async function flush(): Promise<void> {
  await Promise.all(sending);
}

/** Sends one signal by hand, for a job that can't be wrapped in `beat()`. */
export async function ping(job: string, options: PingOptions = {}): Promise<void> {
  if (!ready) init();
  const body = { env: settings.env, ...options, state: options.state ?? "ok" };
  await send((key) => `/p/${key}/${encodeURIComponent(job)}`, body);
}

/** Runs `work` as the job: reports its start, its end, how long it took and any error. */
export async function beat<T>(
  job: string,
  work: () => T | Promise<T>,
  options: JobOptions = {},
): Promise<T> {
  const run = globalThis.crypto.randomUUID();
  // Not awaited: the job starts at once. The end waits for it, so the two arrive in order.
  const started = ping(job, { ...options, state: "run", run });
  try {
    const result = await work();
    await started;
    await ping(job, { state: "ok", run });
    return result;
  } catch (error) {
    await started;
    await Promise.all([
      ping(job, { state: "fail", run, message: describe(error).message }),
      capture(error, { "hoofbeat.job": job, "hoofbeat.run": run }),
    ]);
    throw error;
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

function describe(error: unknown) {
  let [type, message, stack] = ["Error", "An unprintable value was thrown", ""];
  try {
    if (error instanceof Error) {
      type = String(error.name);
      stack = String(error.stack ?? "");
      let { cause } = error;
      for (let depth = 0; cause instanceof Error && depth < 5; depth++, cause = cause.cause)
        stack += `\nCaused by: ${cause.stack}`;
    }
    message = String(error instanceof Error ? error.message : error);
  } catch {} // eslint-disable-line no-empty
  // An error may hold a whole query or response. The server keeps this much of a message.
  return { type, message: message.slice(0, 10_000), stack: stack.slice(0, 100_000) };
}

/** Reports an error, as an OpenTelemetry log record. */
export async function capture(
  error: unknown,
  attributes: Record<string, string | number | boolean> = {},
): Promise<void> {
  if (!ready) init();
  if (error instanceof Error) reported.add(error);
  const { type, message, stack } = describe(error);
  const pairs = (values: Record<string, unknown>) =>
    Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => ({ key, value: { stringValue: print(value) } }));
  const record = {
    timeUnixNano: `${Date.now()}000000`,
    severityNumber: 17,
    severityText: "ERROR",
    body: { stringValue: message },
    attributes: pairs({
      ...attributes,
      "exception.type": type,
      "exception.message": message,
      "exception.stacktrace": stack,
    }),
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
  const known = error instanceof Error && reported.has(error);
  void (known ? Promise.resolve() : capture(error, { "hoofbeat.uncaught": true }))
    .then(flush)
    .then(() => {
      if (onlyUs) node?.exit(1);
    });
}
