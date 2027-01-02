// Turns every accepted wire format into pings and events. Everything here is untrusted input.
import {
  brotliDecompressSync,
  gunzipSync,
  inflateSync,
  zstdDecompressSync,
  type InputType,
} from "node:zlib";
import { createHash } from "node:crypto";
import {
  duration,
  intervalSeconds,
  isNumberName,
  nextDue,
  parseRules,
  DEFAULTS,
  MAX_NUMBERS,
  type JobConfig,
  type PingState,
} from "./rules.ts";
import type { DeployInput, Event, Ping, Visits } from "./store.ts";
import type { Place, Span, TracePart } from "./traces.ts";
import { type Kind, type Reading } from "./metrics.ts";
import { DEVICES, VITALS, type Device, type Load, type Vital } from "./vitals.ts";

export const MAX_BODY = 20 * 1024 * 1024;
const MAX_NAME = 200;
export const MAX_MESSAGE = 10_000;
const DAY = 86_400_000;
/** The most JSON in one request, and the most values in it. Parsed, `[{},{}]` takes 60 times the memory. */
const MAX_JSON = 5 * 1024 * 1024;
const MAX_VALUES = 500_000;
/** The same for the body of one ping. */
const MAX_PING_BODY = 1024 * 1024;
const MAX_PING_VALUES = 50_000;
/** Each check-in may have a schedule, which takes long to work out. */
const MAX_PINGS = 100;
/** The most events in one request. SDKs send a few hundred. */
const MAX_EVENTS = 10_000;
/** The most numbers about pages in one envelope. */
const MAX_VITALS = 100;
/** The longest schedule, in seconds. Longer ones end after the last date that exists. */
const MAX_SECONDS = 10 * 366 * 86_400;

export class BadInput extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const tooMany = () => new BadInput("Too many events in one request.", 413);

type Fields = Record<string, unknown>;
export const fields = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
export const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
/** Text as it is stored. The names of jobs and runs also come through here. */
export const text = (value: unknown, max = MAX_NAME): string | undefined => {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  // NUL and broken surrogate pairs are valid in JSON but not in every database.
  return String(value).replaceAll("\0", "").slice(0, max).toWellFormed() || undefined;
};
const isPlain = (value: unknown) => ["string", "number", "boolean"].includes(typeof value);
/** Any value as text, and nothing for what isn't plain: String({ toString: 1 }) throws. */
const plain = (value: unknown): string => (isPlain(value) ? String(value) : "");
export const numberOf = (value: unknown): number => (isPlain(value) ? Number(value) : NaN);
const number = (value: unknown): number | undefined =>
  value !== "" && Number.isFinite(numberOf(value)) ? numberOf(value) : undefined;

/** A client's timestamp when it is plausible, else the time of arrival. */
const plausible = (time: number, now: number) =>
  time > now - 7 * DAY && time < now + 3_600_000 ? Math.round(time) : now;

/** Each value in JSON follows one of `,[{`. */
function countValues(json: Buffer): number {
  let values = 0;
  for (const byte of json) if (byte === 44 || byte === 91 || byte === 123) values++;
  return values;
}

/** Refuses JSON that would fill the memory once it is parsed. */
function checkSize(body: Buffer) {
  if (body.length > MAX_JSON || countValues(body) > MAX_VALUES)
    throw new BadInput("There is too much in one request.", 413);
}

export function parseJson(body: Buffer): Fields {
  checkSize(body);
  try {
    return fields(JSON.parse(body.toString()));
  } catch {
    throw new BadInput("The body is not valid JSON.");
  }
}

type Decoder = (body: InputType, options: { maxOutputLength: number }) => Buffer;
const DECODERS = new Map<string, Decoder>([
  ["gzip", gunzipSync],
  ["deflate", inflateSync],
  ["br", brotliDecompressSync],
  ["zstd", zstdDecompressSync],
]);

export function decompress(body: Buffer, encoding: string | undefined, limit: number): Buffer {
  const tooLarge = () => new BadInput("The body is too large.", 413);
  if (!encoding || encoding === "identity") {
    if (body.length > limit) throw tooLarge();
    return body;
  }
  const decode = DECODERS.get(encoding);
  if (!decode) throw new BadInput(`Unsupported content encoding: ${encoding}`, 415);
  try {
    return decode(body, { maxOutputLength: limit });
  } catch (error) {
    const tooBig = (error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE";
    throw tooBig ? tooLarge() : new BadInput("Can't decompress.");
  }
}

const STATES = new Map<string, PingState>(
  Object.entries({
    run: "run",
    start: "run",
    in_progress: "run",
    ok: "ok",
    complete: "ok",
    success: "ok",
    fail: "fail",
    failed: "fail",
    failure: "fail",
    error: "fail",
    timeout: "fail",
    log: "log",
  }),
);

/** The other fields of a ping, by the names that each tool uses. */
const PING_FIELDS = new Set(
  (
    "state status env environment run series rid check_in_id message msg count duration " +
    "numbers rules schedule timezone grace limit failures recoveries monitor_config monitor_slug"
  ).split(" "),
);

const isMessage = (name: string) => name === "message" || name === "msg";

/** A name that comes back holds a list, so nothing is lost. */
function collect(entries: Iterable<readonly [string, string]>): Fields {
  const found = new Map<string, string[]>();
  for (const [name, value] of entries) {
    const values = found.get(name);
    if (values) values.push(value);
    else found.set(name, [value]);
  }
  return Object.fromEntries([...found].map(([name, all]) => [name, all.length > 1 ? all : all[0]]));
}

async function readForm(body: Buffer, type: string): Promise<Fields> {
  try {
    const form = await new Response(new Uint8Array(body), {
      headers: { "content-type": type },
    }).formData();
    const read = async ([name, value]: [string, string | Blob]) =>
      [name, typeof value === "string" ? value : await value.text()] as const;
    return collect(await Promise.all([...form].map(read)));
  } catch {
    throw new BadInput("The body is not a valid form.");
  }
}

interface PingBody {
  sent: Fields;
  /** What the job printed: text, or fields. */
  output?: unknown;
}

/**
 * What a ping's body says. It holds the fields of a ping only when it is an object or a form with
 * the field `stateField`, or Sentry's settings. Everything else is what the job printed.
 * `stateKnown` when the address has the state: then a body that can't be read is kept as text.
 */
export async function parseBody(
  body: Buffer,
  type: string,
  stateField: string | undefined,
  stateKnown: boolean,
): Promise<PingBody> {
  if (!body.length) return { sent: {} };
  const printed = body.toString();
  const isJson = type.includes("json");
  // curl -d calls everything a form, so JSON is also known by its first character.
  const isObject = body[0] === 123;
  const looksJson = isJson || isObject || body[0] === 91;
  const isForm = !looksJson && type.includes("form-urlencoded");
  const isMultipart = !looksJson && type.includes("multipart/form-data");
  if (!looksJson && !isForm && !isMultipart) return { sent: {}, output: printed };

  // Cleaning many fields takes long, and only the start of them is kept.
  const count = () => {
    if (looksJson) return countValues(body);
    return isForm ? printed.split("&").length : 0;
  };
  if (body.length > MAX_PING_BODY || count() > MAX_PING_VALUES) {
    // A log can start with "[INFO]" or "[[build]]".
    if (
      looksJson &&
      !isJson &&
      !isObject &&
      !/^\[\s{0,100}(?:[{"]|\[\s{0,100}[^\sa-z])/i.test(printed)
    )
      return { sent: {}, output: printed };
    // Without a state in the address, this could be a failure that would count as a success.
    // A list can't have one, but it can be cut off.
    if (!stateKnown && (isJson || body[0] !== 91))
      throw new BadInput("There is too much in the body. Put the state in the address.", 413);
    // As text, it could keep a secret that only the name of its field gives away.
    const size = (body.length / 1024 / 1024).toFixed(1);
    return { sent: {}, output: `[${size} MB of fields, too large to keep. Send it as plain text]` };
  }
  let output: unknown = printed;
  let parsed: unknown;
  try {
    if (isMultipart) output = parsed = await readForm(body, type);
    else if (isForm) {
      parsed = collect(new URLSearchParams(printed));
      // Text that somebody sends with curl -d has no names.
      const pairs = printed.trimEnd().split("&").filter(Boolean);
      const isOne = pairs.length < 2;
      if (pairs.every((pair) => (isOne ? /^[^\s=]+=\S*$/ : /^[^\s=]+=[^\r\n]*$/).test(pair)))
        output = parsed;
    } else output = parsed = JSON.parse(printed);
  } catch (error) {
    if (!stateKnown && error instanceof BadInput) throw error;
    if (!stateKnown && isJson) throw new BadInput("The body is not valid JSON.");
    return { sent: {}, output: printed };
  }
  const sent = fields(parsed);
  const has = (name: string) => Object.hasOwn(sent, name);
  if (!stateField || !(has(stateField) || has("monitor_config"))) return { sent: {}, output };
  // A form can repeat a field. The last one counts, and the others are kept.
  const repeated = Object.entries(sent).filter(
    ([name, value]) =>
      !looksJson && Array.isArray(value) && PING_FIELDS.has(name) && name !== "rules",
  );
  const last = repeated
    .filter(([name]) => !isMessage(name))
    .map(([n, all]) => [n, list(all).at(-1)]);
  // When it says more than a ping can, all of it is kept, apart from the message that is used.
  const used = ["message", "msg"].find((name) => text(sent[name], 1));
  const isMore =
    Object.entries(sent).some(
      ([name, value]) =>
        // The trace of an error is a text that the job printed.
        !(PING_FIELDS.has(name) || (name === "trace" && TRACE_ID.test(plain(value)))) ||
        (isMessage(name) && name !== used && value),
    ) ||
    (has("state") && has("status")) ||
    repeated.length > 0;
  const rest = Object.entries(sent).filter(([name]) => name !== used);
  const fieldsUsed = { ...sent, ...(Object.fromEntries(last) as Fields) };
  return { sent: fieldsUsed, ...(isMore && { output: Object.fromEntries(rest) }) };
}

interface Settings {
  config?: Partial<JobConfig>;
  warning?: string;
}

const join = (...warnings: (string | 0 | undefined)[]) => {
  const warning = warnings.filter(Boolean).join(". ");
  return warning ? { warning } : {};
};

/** `shortest` is the fewest seconds between two runs. */
export function parseConfig(input: Fields, shortest?: number): Settings {
  const { config, warning } = parseTimes(input, shortest);
  const rules = [input["rules"] ?? []]
    .flat()
    .map((rule) => (isPlain(rule) ? plain(rule) : "[not a text]"))
    .join(", ")
    .trim();
  let problem: string | undefined;
  try {
    parseRules(rules);
  } catch (error) {
    // The schedule still counts, or a job that never runs would go unnoticed.
    problem = `Ignored the rules: ${(error as Error).message}`;
  }
  const all = { ...config, ...(rules && !problem && { rules }) };
  return { ...(Object.keys(all).length && { config: all }), ...join(warning, problem) };
}

function parseTimes(input: Fields, shortest = 60): Settings {
  const picked: Partial<JobConfig> = {};
  const schedule = text(input["schedule"]);
  const timezone = text(input["timezone"]);
  if (schedule) picked.schedule = schedule;
  if (timezone) picked.timezone = timezone;
  for (const name of ["grace", "limit", "failures", "recoveries"] as const) {
    const value = number(input[name]);
    if (value !== undefined && (value > 0 || (value === 0 && name === "grace")))
      picked[name] = value;
  }
  if (!Object.keys(picked).length) return {};
  try {
    // Both throw on a bad schedule or timezone. The ping still counts: it is proof of life.
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    const due = nextDue({ ...DEFAULTS, ...picked }, Date.now());
    if (schedule && due === null) throw new Error("this schedule never happens");
    if (schedule && !schedule.startsWith("every ") && schedule.trim().split(/\s+/).length > 5)
      throw new Error("a cron expression has five fields, without seconds");
    const interval = intervalSeconds(schedule ?? "") ?? 60;
    if (interval < shortest)
      throw new Error(`the shortest schedule is every ${duration(shortest)}`);
    const longest = Math.max(
      interval,
      ...Object.values(picked).filter((value) => typeof value === "number"),
    );
    if (longest > MAX_SECONDS) throw new Error("a time is longer than 10 years");
    return { config: picked };
  } catch (error) {
    return { warning: `Ignored the job's settings: ${(error as Error).message}` };
  }
}

export interface ParsedPing {
  ping: Ping;
  warning?: string;
}

/** Pings from plain HTTP, in Hoofbeat's, Cronitor's, Healthchecks' and Sentry's spelling. */
export function parsePing(
  job: string,
  input: Fields,
  metricList: string[] = [],
  output?: unknown,
): ParsedPing {
  const name = text(job);
  if (!name) throw new BadInput("The job has no name.");
  const field = ["state", "status"].find((name) => Object.hasOwn(input, name));
  const given = field ? (text(input[field]) ?? "") : "ok";
  const exit = /^\d{1,3}$/.test(given) ? Number(given) : undefined;
  const byExit = exit === 0 ? "ok" : "fail";
  const state = exit === undefined ? STATES.get(given.toLowerCase()) : byExit;
  if (!state) throw new BadInput(`Unknown state "${given}". Use run, ok, fail or log.`);

  const ping: Ping = {
    job: name,
    env: text(input["env"] ?? input["environment"]) ?? "production",
    state,
  };
  const run = text(input["run"] ?? input["series"] ?? input["rid"] ?? input["check_in_id"]);
  // Sentry's "the latest check-in" is an ID of zeros.
  if (run && !/^[0-]+$/.test(run)) ping.run = run;
  // Sentry's SDKs say it in the same place as with an error.
  const trace = text(input["trace"] ?? fields(fields(input["contexts"])["trace"])["trace_id"]);
  if (trace && TRACE_ID.test(trace)) ping.trace = trace.toLowerCase();
  const message = text(input["message"], MAX_MESSAGE) ?? text(input["msg"], MAX_MESSAGE);
  if (output !== undefined) ping.output = output;
  if (message) ping.message = message;
  else if (exit && ping.output === undefined) ping.message = `Exit code ${exit}`;

  const metrics = new Map<string, number>();
  const refused: string[] = [];
  const numbers: [string, unknown][] = [
    ["count", input["count"]],
    ["duration", input["duration"]],
    ...(typeof input["numbers"] === "object"
      ? Object.entries(fields(input["numbers"]))
      : [["numbers", input["numbers"]] as [string, unknown]]),
    ...metricList.map((metric): [string, unknown] => {
      const [name = "", value = metric] = metric.split(":", 2);
      return [name, value];
    }),
  ];
  for (const [name, value] of numbers) {
    if (value === undefined || value === null || value === "") continue;
    const amount = ["string", "number"].includes(typeof value) ? number(value) : undefined;
    const isRoom = name === "duration" || metrics.size < MAX_NUMBERS || metrics.has(name);
    if (amount === undefined || !isRoom || !isNumberName(name)) refused.push(name);
    else if (name !== "duration") metrics.set(name, amount);
    else if (amount >= 0) ping.duration ??= amount;
  }
  if (metrics.size) ping.metrics = Object.fromEntries(metrics);
  const names = refused.slice(0, 3).map((name) => `"${name.slice(0, 50)}"`);
  const ignored =
    names.length &&
    `Ignored ${refused.length === 1 ? "a number" : `${refused.length} numbers`}: ${names.join(", ")}${refused.length > 3 ? " and more" : ""}. A run can have ${MAX_NUMBERS}, sent as name:value. A name has up to 50 letters, digits, "_", "." and "-", and isn't run, seconds or broke`;

  const settings = parseConfig({ ...input, ...sentryConfig(input["monitor_config"]) });
  if (settings.config) ping.config = settings.config;
  // Empty takes the job's schedule away: it no longer has one, or not one that can be said here.
  if (input["schedule"] === "") ping.config = { ...ping.config, schedule: undefined };
  // The same goes for its rules, which can also be an empty list.
  const rules = [input["rules"] ?? "none"].flat();
  if (rules.every((rule) => typeof rule === "string" && !/[^\s,]/.test(rule)))
    ping.config = { ...ping.config, rules: undefined };
  return { ping, ...join(settings.warning, ignored) };
}

function sentryConfig(value: unknown): Fields {
  const input = fields(value);
  const schedule = fields(input["schedule"]);
  const minutes = (name: string) => {
    const amount = number(input[name] ?? undefined);
    return amount === undefined ? undefined : amount * 60;
  };
  const months: Record<string, number> = { month: 30, year: 365 };
  const unit = plain(schedule["unit"]);
  const every = numberOf(schedule["value"]) * (months[unit] ?? 1);
  const given = {
    schedule:
      schedule["type"] === "interval"
        ? `every ${every} ${months[unit] ? "day" : unit}`
        : schedule["value"],
    timezone: input["timezone"],
    grace: minutes("checkin_margin"),
    limit: minutes("max_runtime"),
    failures: input["failure_issue_threshold"],
    recoveries: input["recovery_threshold"],
  };
  return Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined && v !== null));
}

/** The most commits of one deploy. */
const MAX_COMMITS = 200;
const address = (value: unknown) => {
  const given = text(value, 1000);
  return given && /^https?:$/.test(URL.parse(given)?.protocol ?? "") ? given : undefined;
};

/** What a deploy's body says. GitHub's webhooks are a form with one field, unless JSON is chosen. */
export function deployBody(body: Buffer, type: string): Fields {
  if (type.includes("multipart")) throw new BadInput("Send JSON or a simple form.", 415);
  if (!body.length) return {};
  // curl -d calls everything a form.
  if (!type.includes("form") || /^\s*\{/.test(body.subarray(0, 100).toString()))
    return parseJson(body);
  // A form that is parsed takes many times the memory.
  if (body.length > MAX_PING_BODY || body.filter((byte) => byte === 38).length > 100)
    throw new BadInput("There is too much in the form.", 413);
  const { payload, ...sent } = Object.fromEntries(new URLSearchParams(body.toString()));
  return payload ? parseJson(Buffer.from(payload)) : sent;
}

/**
 * What was deployed. The fields in the address count more than those of the body, which can be a
 * webhook from GitHub about a deployment. Nothing is returned for one that isn't a success.
 */
export function parseDeploy(sent: Fields, given: Fields, event?: string): DeployInput | undefined {
  let input = { ...sent, ...given };
  if (event) {
    const { state, log_url, target_url, created_at } = fields(sent["deployment_status"]);
    if (event !== "deployment_status" || state !== "success") return undefined;
    const { sha, environment, creator } = fields(sent["deployment"]);
    input = {
      release: sha,
      // Like most errors have it.
      env: text(environment)?.toLowerCase(),
      by: fields(creator)["login"],
      url: log_url || target_url,
      repo: fields(sent["repository"])["html_url"],
      ...given,
      time: Date.parse(plain(created_at)) || undefined,
    };
  }
  const release = text(input["release"]);
  if (!release) throw new BadInput("This needs a release.");
  const commits = list(input["commits"]).slice(0, MAX_COMMITS).map(fields);
  return {
    release,
    time: event ? number(input["time"]) : undefined,
    env: text(input["env"]) ?? "production",
    service: text(input["service"]),
    by: text(input["by"]),
    url: address(input["url"]),
    repo: address(input["repo"])?.replace(/\/+$/, ""),
    commits: commits.flatMap(({ id, author, message, parents }) => {
      const known = text(id);
      return known
        ? {
            id: known,
            author: text(author) ?? "",
            message: text(message, MAX_MESSAGE) ?? "",
            ...(Array.isArray(parents) && { parents: parents.slice(0, 20).map(plain) }),
          }
        : [];
    }),
  };
}

/** How many sessions one item may count. Anyone with the public key can send any number. */
const MAX_VISITS = 1_000_000;
/** From our browser SDK: a session that begins, or one that did so before and has now crashed. */
export function parseVisit({ release, env, crashed }: Fields): Visits {
  const name = text(release);
  if (!name) throw new BadInput("This needs a release.");
  return {
    release: name,
    env: text(env) ?? "production",
    count: crashed ? 0 : 1,
    crashed: crashed ? 1 : 0,
  };
}

/** The longest address of a page that is read. Less of it is kept: see vitals.ts. */
const MAX_PATH = 2000;
/**
 * A word of a name in an address: a short number or a year, letters of one case, also with a capital
 * first, as in "JavaScript", or with a short number after them, as in "oauth2". What else can be a
 * name is for the option `page` of the SDK, so this need not grow.
 */
const PLAIN_WORD =
  /^(?:\d{1,3}|(?:19|20)\d\d|\p{Lu}{1,5}|[\p{Lo}\p{Lm}\p{M}]+|(?=.{1,24}$)\p{Lu}?[\p{Ll}\p{M}]+(?:\p{Lu}[\p{Ll}\p{M}]{2,})*\d{0,2})$/u;
/**
 * Whether a part of an address reads like a name. Any other can be an ID or a secret, such as
 * "INV-17", where a number needs two words that aren't in capitals, "ab12-cd34", or several numbers
 * that aren't a date.
 */
function isName(part: string): boolean {
  const words = part.split(/[-_. ]/);
  const count = (kind: RegExp) => words.filter((one) => kind.test(one)).length;
  const [short, years] = [count(/^\d{1,3}$/), count(/^\d{4}$/)];
  return (
    /\p{L}/u.test(part) &&
    words.every((one) => PLAIN_WORD.test(one)) &&
    count(/\p{L}\d+$/u) < 2 &&
    years < 3 &&
    short < (years ? 3 : 2) &&
    (!short || count(/[^\d\p{Lu}]$/u) > 1)
  );
}

/** A path with :id for each part that doesn't read like a name, or each order would be a page. */
export const patternOf = (path: string) =>
  path
    .replace(/[?#][^]*/, "")
    .replace(/(?<=.)\/$/, "")
    .split("/")
    .map((part) => {
      try {
        const name = decodeURIComponent(part).normalize();
        return !name || isName(name) ? name : ":id";
      } catch {
        return ":id";
      }
    })
    .join("/");
/** The pattern of a route. What stands for a part in it stays, such as ":id", "[id]" or "$id". */
const routeOf = (route: string) =>
  route
    .replace(QUERY, "")
    .replace(/(?<=.)\/$/, "")
    .split("/")
    .map((part) => (/^[:[{$(*]/.test(part) ? part : patternOf(part)))
    .join("/");

/** Only what surely is one of these numbers. A made up value must not count as fast. */
const vitalsIn = (read: (vital: Vital) => unknown): Load["values"] =>
  Object.fromEntries(
    VITALS.map((vital) => [vital, read(vital)] as const).filter(
      ([, value]) => typeof value === "number" && value >= 0 && value < Infinity,
    ),
  );

/** From our browser SDK: how fast a page was. The app can name the page itself. */
export function parseVitals(input: Fields): Load {
  const { release, env } = input;
  const path = text(input["path"], MAX_PATH) ?? "";
  const named = text(input["page"], MAX_PATH);
  // A function that names some pages gives the path of the others back.
  const page = named && named !== path ? named : patternOf(path);
  const device = DEVICES.find((one) => one === input["device"]);
  const values = vitalsIn((vital) => input[vital]);
  if (!page || !device || !Object.keys(values).length)
    throw new BadInput("This needs a path, a device, and lcp, inp or cls as a number.");
  return { page, device, values, env: text(env) ?? "production", release: text(release) };
}

/** Roughly, as browsers don't say it. An iPad can call itself a Mac. */
function deviceOf(agent: string): Device {
  if (/iPad|Tablet|Android(?!.*Mobile)/i.test(agent)) return "tablet";
  return /Mobi/i.test(agent) ? "phone" : "desktop";
}

/**
 * Since version 11, Sentry's SDKs send a span for each number. It names the page only when they know
 * the app's router, and is called "Pageload" or "Navigation" otherwise.
 */
function sentryVitals(span: Fields): Load[] {
  const sent = fields(span["attributes"]);
  const get = (name: string) => fields(sent[name])["value"];
  const values = vitalsIn((vital) => get(`browser.web_vital.${vital}.value`));
  // Another page of a single-page app, or one that came back without being loaded.
  const isLoad = !["soft-navigation", "back-forward-cache"].includes(
    plain(get("browser.navigation.type")),
  );
  const route = text(get("sentry.segment.name"), MAX_PATH);
  const agent = text(get("user_agent.original"), 1000);
  if (!isLoad || !route?.startsWith("/") || !agent || !Object.keys(values).length) return [];
  const [env, release] = [get("sentry.environment"), get("sentry.release")].map((one) => text(one));
  const page = routeOf(route);
  return [{ page, device: deviceOf(agent), values, env: env ?? "production", release }];
}

/** What nothing caught, whether or not the process went on. */
const CRASHES = ["crashed", "unhandled"];

/** One session, or those of a minute as counts. Without a release they say nothing. */
function sentryVisits(input: Fields): Visits[] {
  const { release, environment: env } = fields(input["attrs"]);
  const name = text(release);
  if (!name) return [];
  const all = list(input["aggregates"]).map(fields);
  const sum = (...kinds: string[]) =>
    Math.min(
      all
        .flatMap((one) => kinds.map((kind) => Math.max(0, Math.trunc(number(one[kind]) ?? 0))))
        .reduce((a, b) => a + b, 0),
      MAX_VISITS,
    );
  const isOne = !Array.isArray(input["aggregates"]);
  const crashed = isOne ? Number(CRASHES.includes(plain(input["status"]))) : sum(...CRASHES);
  // The later reports of a session aren't its first.
  const count = isOne
    ? Number(input["init"] === true)
    : sum("exited", "errored", "abnormal", ...CRASHES);
  return count || crashed
    ? [{ release: name, env: text(env) ?? "production", count, crashed, id: text(input["sid"]) }]
    : [];
}

export interface Batch {
  id?: string;
  pings: ParsedPing[];
  events: Event[];
  visits?: Visits[];
  traces?: TracePart[];
  vitals?: Load[];
  metrics?: { readings: Reading[]; refused: Map<string, number> };
  /** Why some of it couldn't be read. */
  problems?: Error[];
  /** Item types that Hoofbeat does not store yet, or couldn't read. */
  ignored: string[];
  /** All item types of an envelope. */
  types?: string[];
}

/** Splits a Sentry envelope: a header line, then an item header and a payload for each item. */
export function parseEnvelope(body: Buffer, now: number): Batch {
  let offset = 0;
  const line = () => {
    const end = body.indexOf(10, offset);
    const part = body.subarray(offset, end < 0 ? body.length : end);
    offset = end < 0 ? body.length : end + 1;
    return part;
  };
  const id = text(parseJson(line())["event_id"]);
  const items: Record<string, Buffer[]> = {
    check_in: [],
    event: [],
    session: [],
    sessions: [],
    span: [],
    transaction: [],
  };
  const ignored = new Set<string>();
  const types = new Set<string>();
  for (let count = 0; offset < body.length; count++) {
    if (count >= MAX_EVENTS) throw tooMany();
    const head = line();
    if (!head.length) continue;
    const header = parseJson(head);
    const length = number(header["length"]);
    let payload: Buffer;
    if (length === undefined) payload = line();
    else {
      if (length < 0 || offset + length > body.length) throw new BadInput("An item is cut short.");
      payload = body.subarray(offset, offset + length);
      offset += length + 1;
    }
    const type = plain(header["type"]).slice(0, 50) || "unknown";
    types.add(type);
    if (Object.hasOwn(items, type)) items[type]?.push(payload);
    else ignored.add(type);
  }
  const { check_in: pings = [], event: events = [], session = [], sessions = [] } = items;
  const { span = [], transaction = [] } = items;
  if (pings.length > MAX_PINGS) throw tooMany();
  checkSize(Buffer.concat([...pings, ...events]));
  const problems: Error[] = [];
  /** One item that can't be read is named, and costs no other. */
  const each = <T>(type: string, read: (input: Fields) => T): T[] =>
    (items[type] ?? []).flatMap((payload) => {
      try {
        return [read(parseJson(payload))];
      } catch (error) {
        problems.push(error as Error);
        ignored.add(type);
        return [];
      }
    });
  let visits: Visits[] = [];
  try {
    checkSize(Buffer.concat([...session, ...sessions]));
    visits = [...each("session", sentryVisits), ...each("sessions", sentryVisits)].flat();
  } catch {
    ignored.add("session"); // An error in the same envelope matters more.
  }
  let traces: TracePart[] = [];
  let vitals: Load[] = [];
  try {
    checkSize(Buffer.concat([...span, ...transaction]));
    const lists = span.map(parseJson).map(({ items }) => items);
    // Older browser SDKs send single spans, which are no requests.
    if (!lists.every(Array.isArray)) ignored.add("span");
    const sent = [
      ...transaction.map(parseJson).flatMap(ofTransaction),
      ...lists.flatMap((items) => list(items).map(fields).map(ofSpan)),
    ];
    const { traces: read, refused } = partsOf(sent, now);
    traces = read;
    // A page has three. Each takes a moment to read and to count.
    for (const one of lists.flatMap((items) => list(items).map(fields))) {
      vitals.push(...sentryVitals(one));
      if (vitals.length > MAX_VITALS) break;
    }
    if (vitals.length > MAX_VITALS) ignored.add("span");
    vitals = vitals.slice(0, MAX_VITALS);
    if (refused) throw new BadInput("Some spans have no valid IDs or times.");
  } catch {
    for (const type of ["span", "transaction"]) if (items[type]?.length) ignored.add(type);
  }
  return {
    ...(id && { id }),
    pings: each("check_in", (input) => parsePing(text(input["monitor_slug"]) ?? "", input)),
    events: each("event", (input) => sentryEvent(input, now)),
    visits,
    traces,
    vitals,
    problems,
    ignored: [...ignored],
    types: [...types],
  };
}

function sentryEvent(input: Fields, now: number): Event {
  const exception = input["exception"];
  const exceptions = list(fields(exception)["values"] ?? exception).map(fields);
  const last = exceptions.at(-1);
  const trace = fields(fields(input["contexts"])["trace"]);
  const logged = fields(input["logentry"]);
  const level = text(input["level"]) ?? "error";
  return {
    time: plausible(sentryTime(input["timestamp"]), now),
    // Loggers and captureMessage() send errors without an exception.
    kind: last || level === "error" || level === "fatal" ? "error" : "log",
    env: text(input["environment"]) ?? "production",
    service: text(input["server_name"]),
    release: text(input["release"]),
    level,
    type: text(last?.["type"]),
    message: text(
      last?.["value"] ?? logged["formatted"] ?? logged["message"] ?? input["message"],
      MAX_MESSAGE,
    ),
    trace: text(trace["trace_id"])?.toLowerCase(),
    span: text(trace["span_id"]),
    data: { format: "sentry", ...input },
  };
}

/** OpenTelemetry's typed value, as plain JSON. */
function otlpValue(input: unknown, depth = 0): unknown {
  const value = fields(input);
  // What is this deep isn't stored either: see redact.ts.
  const read = (inner: unknown) => (depth < 50 ? otlpValue(inner, depth + 1) : null);
  if (value["arrayValue"]) return list(fields(value["arrayValue"])["values"]).map(read);
  if (value["kvlistValue"]) return attributes(fields(value["kvlistValue"])["values"], read);
  const [found] = Object.values(value);
  return isPlain(found) ? found : null;
}

const attributes = (input: unknown, read: (value: unknown) => unknown = otlpValue): Fields =>
  Object.fromEntries(
    list(input)
      .map(fields)
      .map((attribute) => [plain(attribute["key"]), read(attribute["value"])]),
  );
/** The value of an attribute of a trace, of which only plain ones are used. */
const plainValue = (value: unknown) => Object.values(fields(value))[0];

/** What sent it, as OpenTelemetry names that. */
const placeOf = (resource: Fields): Required<Place> => ({
  env:
    text(resource["deployment.environment.name"] ?? resource["deployment.environment"]) ??
    "production",
  service: text(resource["service.name"]),
  release: text(resource["service.version"]),
});

/** OpenTelemetry logs (OTLP/HTTP JSON). A record with an exception is an error. */
export function parseOtlpLogs(input: Fields, now: number): Event[] {
  let [count, size, values] = [0, 0, 0];
  return list(input["resourceLogs"])
    .map(fields)
    .flatMap((group) => {
      const resource = attributes(fields(group["resource"])["attributes"]);
      const records = list(group["scopeLogs"]).flatMap((scope) =>
        list(fields(scope)["logRecords"]).map(fields),
      );
      // Each event keeps its own copy of the resource, so a small request could fill the disk.
      count += records.length;
      const json = Buffer.from(JSON.stringify(resource));
      size += records.length * json.length;
      values += records.length * countValues(json);
      if (count > MAX_EVENTS || size > MAX_BODY || values > MAX_VALUES) throw tooMany();
      return records.map((record): Event => {
        const own = attributes(record["attributes"]);
        const type = text(own["exception.type"]);
        const problem = text(own["exception.message"], MAX_MESSAGE);
        const body = otlpValue(record["body"]);
        const time = numberOf(record["timeUnixNano"] ?? record["observedTimeUnixNano"]) / 1e6;
        return {
          time: plausible(time, now),
          kind: type || problem ? "error" : "log",
          ...placeOf(resource),
          level: text(record["severityText"])?.toLowerCase(),
          type,
          message: problem ?? text(body, MAX_MESSAGE),
          trace: text(record["traceId"])?.toLowerCase(),
          span: text(record["spanId"]),
          data: {
            format: "otlp",
            attributes: own,
            resource,
            // Becomes the message once its secrets are removed, which needs the names in it.
            ...(body && typeof body === "object" ? { body } : {}),
          },
        };
      });
    });
}

/**
 * A span in any format. Its times are in milliseconds. All is read before it gets to the store, so
 * nothing that is sent can fail there.
 */
interface Sent {
  place: Place;
  trace: string;
  id: string;
  parent: string;
  name: string;
  start: number;
  end: number;
  /** Those that are kept. One that isn't plain is undefined. */
  attributes: Record<string, string | number | boolean | undefined>;
  /** How many it had. */
  total: number;
  /** Answers a request, and the pattern of its address if that is known apart from `http.route`. */
  isServer: boolean;
  /** Neither that nor a call to something else. */
  isInner: boolean;
  route?: string | undefined;
  hasFailed: boolean;
  /** Counted as a request. */
  isRequest?: true;
}

/** The attributes that are kept, all by OpenTelemetry's names. Any other can hold anything. */
const KEPT = new Set(
  `http.request.method http.method http.response.status_code http.status_code http.route
   url.full url.path url.scheme http.url http.target http.scheme http.host
   server.address server.port net.peer.name net.peer.port net.host.name net.host.port
   db.system db.system.name db.name db.namespace db.operation db.operation.name
   db.operation.batch.size db.sql.table db.collection.name db.mongodb.collection
   db.stored_procedure.name db.query.summary db.response.status_code db.response.returned_rows
   db.statement db.query.text
   rpc.system rpc.system.name rpc.service rpc.method rpc.grpc.status_code rpc.response.status_code
   messaging.system messaging.operation messaging.operation.name messaging.operation.type
   messaging.destination.name
   exception.type exception.message error.type
   code.function code.function.name code.namespace code.filepath code.file.path code.lineno
   code.line.number thread.id thread.name sentry.op sentry.origin`.split(/\s+/),
);
/** Those that are an address, which is kept up to its query. */
const ADDRESS = /^(?:url\.(?:full|path)|http\.(?:url|target))$/;
const SQL = /^db\.(?:statement|query\.text)$/;

/** `read` takes the value out of what is around it. */
function keptOf(
  given: (readonly [name: unknown, value: unknown])[],
  read = (value: unknown) => value,
): Pick<Sent, "attributes" | "total"> {
  const attributes: Sent["attributes"] = {};
  let total = 0;
  for (const [name, one] of given) {
    const isKept = typeof name === "string" && KEPT.has(name);
    const value = isKept ? read(one) : one;
    if (value === undefined || value === null) continue;
    total++;
    if (isKept)
      attributes[name] = isPlain(value) ? (value as string | number | boolean) : undefined;
  }
  return { attributes, total };
}

/** Whoever sends a request can make others up, and each would be an endpoint. */
const METHODS = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE|QUERY)$/;

/** What is cut from the pattern of an address. "/:lang?/about" and "PostsController#index" are ones. */
const QUERY = /[?#][\w.[\]%-]+=.*/s;

const WORD = String.raw`[a-z_]\w*`;
/**
 * What is kept of SQL besides words and signs, for each database that is known to speak it: a name
 * in the quotes that can only hold a name there, and $1 where that can't be an amount of money.
 */
const DIALECTS = (
  [
    [
      /^(?:postgres(?:ql)?|cockroachdb|(?:aws\.)?redshift)$/i,
      String.raw`"${WORD}"|\$\d+(?![\w$])|[[\]]`,
    ],
    [/^oracle(?:\.db)?$/i, `"${WORD}"`],
    [/^(?:mysql|mariadb)$/i, `\`${WORD}\``],
    [/^(?:mssql|microsoft\.sql_server|sqlite)$/i, String.raw`\[${WORD}\]`],
  ] as const
).map(([system, quoted]) => ({
  system,
  // The first group is kept. A word right before a quote, as in E'...', can change how it is read.
  token: new RegExp(
    String.raw`(\s+|${WORD}(?![\w'"\`])|-(?!-)|\/(?!\*)|;\s*$|[?:@%.,()=<>!+*&|^~]|${quoted})|'[^'\\]*'(?!')|\d[\w.]*`,
    "giy",
  ),
}));

/** Others can have a secret without quotes: ALTER USER app IDENTIFIED BY ... Spans of pg have a prefix. */
const STATEMENT = /^\s*(?:[a-z_.]+:)?(?:select|insert|update|delete|merge|replace|with)\b/i;

/**
 * SQL with ? for each text and number. It ends with … at the first thing that isn't surely one of
 * these, such as a backslash, a comment or a second statement. Of what neither reads nor writes
 * rows, only the first word is kept. Nothing, if the database isn't known to speak SQL.
 */
export function withoutValues(sql: string, system: string): string | undefined {
  const token = DIALECTS.find((one) => one.system.test(system))?.token;
  if (!token) return undefined;
  if (!STATEMENT.test(sql))
    return sql.trim().replace(/^((?:pg\.query:)?[a-z]*)[^a-z][^]*$/i, "$1…");
  let [kept, end] = ["", 0];
  for (const [all, same] of sql.matchAll(token)) {
    kept += same ?? "?";
    end += all.length;
  }
  return end < sql.length ? `${kept}…` : kept;
}

/** Sentry's operations whose name is one in the code, or a route. */
const IN_CODE = /^(?:function|middleware|request_handler|router|template|view)\b/;

/**
 * What is stored of a span. `clean` removes secrets. It comes before anything is cut, as half a
 * secret can't be recognised.
 */
function details(span: Sent, from: number, clean: <T>(value: T) => T): Span {
  const given = span.attributes;
  const all = Object.keys(given);
  const first = (...names: string[]) =>
    names.map((name) => text(given[name], Infinity)).find(Boolean);
  const system = first("db.system.name", "db.system") ?? "";
  const kept: Fields = {};
  for (const [name, sent] of Object.entries(given)) {
    const value = SQL.test(name) ? withoutValues(plain(sent), system) : sent;
    if (value !== undefined) kept[name] = value;
  }
  const cut = (value: string, most: number) => value.slice(0, most).toWellFormed();
  const address = (value: string) => value.replace(/[?#][^]*/, "");
  const attributes = Object.entries(clean(kept)).map(([name, value]) => {
    if (typeof value !== "string") return [name, value];
    const route = name === "http.route" ? value.replace(QUERY, "") : value;
    return [name, cut(ADDRESS.test(name) ? address(value) : route, 1000)];
  });
  return {
    // Together, as an ID that is only digits could be taken for a card number.
    ids: `${span.id}-${SPAN_ID.test(span.parent) ? span.parent : ""}`,
    name: cut(nameOf(), MAX_NAME),
    at: Math.round((span.start - from) * 1000) / 1000,
    ms: Math.round((span.end - span.start) * 1000) / 1000,
    ...(span.hasFailed && { failed: true }),
    ...(span.isRequest && { request: true }),
    attributes: Object.fromEntries(attributes) as Fields,
    ...(span.total > attributes.length && { leftOut: span.total - attributes.length }),
  };

  /** Some hold what the span was about, such as a query, an address or the key in a cache. */
  function nameOf(): string {
    const name = clean(span.name);
    const op = first("sentry.op") ?? "";
    if (system || /^db\b/.test(op) || all.some((one) => SQL.test(one))) {
      if (/^[a-z_.-]+$/i.test(name)) return name;
      const place = first("db.collection.name", "db.sql.table", "db.mongodb.collection");
      const known = [first("db.operation.name", "db.operation"), place].filter(Boolean).join(" ");
      return clean(withoutValues(span.name, system) ?? (known || "database"));
    }
    if (/^http\b/.test(op) || first("http.request.method", "http.method")) return address(name);
    return op && !IN_CODE.test(op) ? clean(op) : name;
  }
}

const idOf = (id: unknown) => plain(id).toLowerCase();
/** Not cut yet: see details(). */
const nameIn = (name: unknown) => text(name, Infinity) ?? "";
const SPAN_ID = /^(?!0+$)[0-9a-f]{16}$/i;
const TRACE_ID = /^(?!0+$)[0-9a-f]{32}$/i;

/** A span that answers an HTTP request. */
interface Server {
  id: string;
  parent: string;
  /** The one that it is inside of, if both are one request. */
  outer?: Server | undefined;
  span: Sent;
  method: string;
  route: string | undefined;
  time: number;
  ms: number;
  hasFailed: boolean;
}

/** Spans by their trace and by what sent them, and how many can't be read. */
function partsOf(sent: Sent[], now: number): { traces: TracePart[]; refused: number } {
  if (sent.length > MAX_EVENTS) throw tooMany();
  const parts = new Map<string, TracePart & { from: number; sent: Sent[]; servers: Server[] }>();
  let refused = 0;
  for (const span of sent) {
    const { start, end, place } = span;
    if (
      !TRACE_ID.test(span.trace) ||
      !SPAN_ID.test(span.id) ||
      // Up to the last date that exists.
      !(start > 0 && end >= start && end < 8.64e15)
    ) {
      refused++;
      continue;
    }
    const { trace } = span;
    const key = JSON.stringify([trace, place.env, place.service, place.release]);
    const part = parts.get(key) ?? {
      ...place,
      trace,
      time: plausible(start, now),
      from: start,
      requests: [],
      sent: [],
      servers: [],
      spans: [],
    };
    parts.set(key, part);
    part.sent.push(span);
    part.spans.push((clean) => details(span, part.from, clean));
    if (!span.isServer) continue;
    const given = span.attributes;
    const verb = text(given["http.request.method"] ?? given["http.method"], 20)?.toUpperCase();
    // Without one, it isn't HTTP.
    if (!verb) continue;
    const method = METHODS.test(verb) ? verb : "OTHER";
    const status = numberOf(given["http.response.status_code"] ?? given["http.status_code"]);
    // Some call each 404 an error, and others don't say that a 500 is one.
    if (status > 0) span.hasFailed = status >= 500;
    part.servers.push({
      span,
      id: span.id,
      parent: span.parent,
      method,
      route: (text(given["http.route"]) ?? span.route)?.replace(QUERY, ""),
      time: plausible(start, now),
      ms: end - start,
      hasFailed: span.hasFailed,
    });
  }
  for (const { sent, servers, requests } of parts.values()) {
    // A framework, such as Next.js, can have a span of its own inside that of Node's server. They
    // are one request, and often only the inner one knows the route.
    if (servers.length > 1) {
      const byId = new Map(servers.map((one) => [one.id, one]));
      const inner = new Map(sent.filter((one) => one.isInner).map((one) => [one.id, one.parent]));
      for (const one of servers) {
        let id: string | undefined = one.parent;
        // Those of middleware can be in between. They could also go round in a circle.
        for (let depth = 0; depth < 100 && id && !byId.has(id); depth++) id = inner.get(id);
        const found = byId.get(id ?? "");
        if (found !== one) one.outer = found;
      }
      for (const one of servers) {
        let last = one;
        for (let depth = 0; depth < 10; depth++) last = last.outer ?? last;
        last.route ||= one.route;
      }
    }
    for (const one of servers) {
      if (one.outer) continue;
      one.span.isRequest = true;
      const { method, time, ms, hasFailed } = one;
      const { "url.path": path, "http.target": target } = one.span.attributes;
      // Express has no route for "/?a=b". Never another address, which can have an ID in it.
      const isRoot = /^\/(?:\?|$)/.test(plain(path ?? target));
      const route = one.route || (isRoot ? "/" : "without a route");
      requests.push({ endpoint: `${method} ${route}`, time, ms, hasFailed });
    }
  }
  return { traces: [...parts.values()], refused };
}

/** OpenTelemetry traces (OTLP/HTTP JSON). */
export function parseOtlpTraces(input: Fields, now: number) {
  const sent = list(input["resourceSpans"])
    .map(fields)
    .flatMap((group) => {
      const place = placeOf(attributes(fields(group["resource"])["attributes"], plainValue));
      return list(group["scopeSpans"])
        .flatMap((scope) => list(fields(scope)["spans"]).map(fields))
        .map((span): Sent => {
          const thrown = list(span["events"])
            .map(fields)
            .findLast(({ name }) => name === "exception");
          return {
            place,
            trace: idOf(span["traceId"]),
            id: idOf(span["spanId"]),
            parent: idOf(span["parentSpanId"]),
            name: nameIn(span["name"]),
            start: numberOf(span["startTimeUnixNano"]) / 1e6,
            end: numberOf(span["endTimeUnixNano"]) / 1e6,
            ...keptOf(
              [...list(thrown?.["attributes"]), ...list(span["attributes"])]
                .map(fields)
                .map(({ key, value }) => [key, value]),
              plainValue,
            ),
            isServer: span["kind"] === 2,
            isInner: !(numberOf(span["kind"]) > 1),
            hasFailed: fields(span["status"])["code"] === 2,
          };
        });
    });
  const { traces, refused } = partsOf(sent, now);
  return {
    traces,
    refused: new Map(refused ? [["spans have no valid IDs or times", refused]] : []),
  };
}

/** The most numbers in a message. Each takes as long as many spans, and a project has fewer sets. */
const MAX_POINTS = 5000;
/** The most boundaries of a histogram, and labels of a number. */
const MAX_BOUNDS = 30;
const MAX_LABELS = 10;
/** The highest number that is taken. Any more and a sum of them wouldn't be one. */
const MAX_NUMBER = 1e100;
const nanos = (value: unknown) => numberOf(value) / 1e6;

/** OpenTelemetry metrics (OTLP/HTTP JSON). `refused` also gets what the store has no room for. */
export function parseOtlpMetrics(input: Fields) {
  const refused = new Map<string, number>();
  const refuse = (count: number, why: string) => {
    if (count) refused.set(why, (refused.get(why) ?? 0) + count);
  };
  const readings: Reading[] = [];
  let [count, size] = [0, 0];
  const digest = (...all: unknown[]) =>
    createHash("sha256").update(JSON.stringify(all)).digest("base64url").slice(0, 22);
  /** A list of values, such as the arguments of a process, is no label, but tells apart too. */
  const valueOf = (given: unknown) => {
    const value = plainValue(given);
    if (isPlain(value)) return value;
    try {
      return [JSON.stringify(value)];
    } catch {
      return []; // Too deep to be written.
    }
  };
  /** All that says which ones belong together, in one order. */
  const labelsOf = (given: unknown) =>
    Object.entries(attributes(given, valueOf)).sort(([a], [b]) => (a < b ? -1 : 1));

  for (const group of list(input["resourceMetrics"]).map(fields)) {
    const sent = fields(group["resource"])["attributes"];
    const { env, service } = placeOf(attributes(sent, plainValue));
    const sender = digest(labelsOf(sent));
    for (const scope of list(group["scopeMetrics"]).map(fields)) {
      const { name: library, version, attributes: about } = fields(scope["scope"]);
      // Once for all of its numbers, as it can be long.
      const origin = digest(sender, plain(library), plain(version), labelsOf(about));
      for (const metric of list(scope["metrics"]).map(fields)) {
        const type = ["gauge", "sum", "histogram"].find((one) => metric[one]);
        const data = fields(metric[type ?? "exponentialHistogram"] ?? metric["summary"]);
        const points = list(data["dataPoints"]).map(fields);
        count += points.length;
        const [name, unit = ""] = [metric["name"], metric["unit"]].map((one) =>
          text(one, MAX_BODY),
        );
        // Each number keeps its own copy of these.
        size += points.length * ((name?.length ?? 0) + unit.length);
        if (count > MAX_POINTS || size > MAX_BODY) throw tooMany();
        const temporality = numberOf(data["aggregationTemporality"]);
        const isTotal = type !== "gauge" && temporality === 2;
        // What goes up and down is a level, such as how many connections are open.
        const isLevel = type === "gauge" || (type === "sum" && !data["isMonotonic"] && isTotal);
        const grows: Kind = type === "sum" ? "counter" : "histogram";
        const kind = isLevel ? "gauge" : grows;
        if (!type) {
          refuse(
            points.length,
            "are of exponential histograms or summaries, which aren't supported",
          );
          continue;
        }
        if (!name || (!isLevel && temporality !== 1 && temporality !== 2)) {
          refuse(points.length, "are of metrics without a name or a temporality");
          continue;
        }
        for (const point of points) {
          // It only says that there is no number.
          if (numberOf(point["flags"] ?? 0) & 1) continue;
          const isMany = kind === "histogram";
          const all = list(point["bucketCounts"]);
          const counts = isMany ? (all.length ? all : [point["count"]]).map(numberOf) : [];
          const bounds = isMany ? list(point["explicitBounds"]).map(numberOf) : [];
          // One without any values can lack its sum.
          const sum = point["sum"] ?? (counts.some(Boolean) ? undefined : 0);
          if (sum === undefined && isMany) {
            refuse(1, "are of histograms without a sum");
            continue;
          }
          const value = number(isMany ? sum : (point["asInt"] ?? point["asDouble"])) ?? NaN;
          const time = nanos(point["timeUnixNano"]);
          const isRight =
            time > 0 &&
            time < 8.64e15 &&
            Math.abs(value) <= MAX_NUMBER &&
            counts.length === (isMany ? bounds.length + 1 : 0) &&
            counts.every((one) => one >= 0 && one <= Number.MAX_SAFE_INTEGER) &&
            bounds.every((one, index) => Number.isFinite(one) && !(one <= bounds[index - 1]!));
          if (!isRight || bounds.length > MAX_BOUNDS) {
            refuse(
              1,
              isRight
                ? `have more than ${MAX_BOUNDS} boundaries`
                : "have no valid time, number or boundaries",
            );
            continue;
          }
          const labels = labelsOf(point["attributes"]);
          // Without one that can be read, nobody knows it, which is 0.
          const start = nanos(number(point["startTimeUnixNano"]) ?? 0);
          const id = () => digest(origin, name, unit, kind, labels, bounds, start);
          readings.push({
            env,
            service,
            name,
            unit,
            kind,
            time,
            bounds,
            values: [value, ...counts],
            labels: labels
              .map(([key, one]): [string, string] => [key, plain(one)])
              .filter(([key, one]) => key && one)
              .slice(0, MAX_LABELS),
            ...((isTotal || isLevel) && { sender }),
            ...(isTotal && !isLevel && { stream: { id: id(), start } }),
          });
        }
      }
    }
  }
  return { metrics: { readings, refused }, refused };
}

/** Sentry's names for what is the fault of a caller. Any other, also a text of the app's, is a failure. */
const NO_FAULT =
  /^(?:ok|unset|cancelled|invalid_argument|not_found|already_exists|permission_denied|resource_exhausted|failed_precondition|aborted|out_of_range|unauthenticated)$/;
/** An operation that is a call to something else, or the answer to one. */
const CALL = /client|server|queue/;
/** Where the name of a request comes from, when it is a pattern. */
const PATTERNS = ["route", "view", "component"];
const patternIn = (name: unknown, source: unknown) =>
  PATTERNS.includes(plain(source)) ? text(name)?.replace(/^[A-Z]{1,20} /, "") : undefined;
const sentryTime = (sent: unknown) =>
  typeof sent === "number" ? sent * 1000 : Date.parse(plain(sent));

/** Sentry's older SDKs send a request with all of its spans once it is over. */
function ofTransaction(input: Fields): Sent[] {
  const contexts = fields(input["contexts"]);
  const root = fields(contexts["trace"]);
  const place = {
    env: text(input["environment"]) ?? "production",
    release: text(input["release"]),
    service: undefined,
  };
  const asSent = (span: Fields, more: Fields = {}): Sent => ({
    place,
    trace: idOf(span["trace_id"] ?? root["trace_id"]),
    id: idOf(span["span_id"]),
    parent: idOf(span["parent_span_id"]),
    name: nameIn(span["description"] ?? span["op"]),
    start: sentryTime(span["start_timestamp"]),
    end: sentryTime(span["timestamp"]),
    ...keptOf(Object.entries({ ...more, ...fields(span["data"]), "sentry.op": span["op"] })),
    isServer: false,
    isInner: !CALL.test(plain(span["op"])),
    hasFailed: !NO_FAULT.test(text(span["status"]) ?? "ok"),
  });
  const name = input["transaction"];
  const { start_timestamp, timestamp, transaction_info: info } = input;
  const main = asSent(
    { ...root, start_timestamp, timestamp, description: name },
    {
      "http.request.method": fields(input["request"])["method"],
      "http.response.status_code": fields(contexts["response"])["status_code"],
    },
  );
  const isServer = root["op"] === "http.server";
  const route = patternIn(name, fields(info)["source"]);
  return [
    { ...main, isServer, route },
    ...list(input["spans"]).map((span) => asSent(fields(span))),
  ];
}

/** The newer ones send each span once it is over. */
function ofSpan(span: Fields): Sent {
  const sent = fields(span["attributes"]);
  const get = (name: string) => fields(sent[name])["value"];
  return {
    place: {
      env: text(get("sentry.environment")) ?? "production",
      release: text(get("sentry.release")),
      service: undefined,
    },
    trace: idOf(span["trace_id"]),
    id: idOf(span["span_id"]),
    parent: idOf(span["parent_span_id"]),
    name: nameIn(span["name"]),
    start: sentryTime(span["start_timestamp"]),
    end: sentryTime(span["end_timestamp"]),
    ...keptOf(Object.entries(sent), (one) => fields(one)["value"]),
    isServer: get("sentry.op") === "http.server",
    isInner: !CALL.test(plain(get("sentry.op"))),
    // It is about the name of the segment, which other spans have as well.
    route:
      span["is_segment"] === true
        ? patternIn(span["name"], get("sentry.segment.name.source"))
        : undefined,
    hasFailed:
      span["status"] === "error" && !NO_FAULT.test(text(get("sentry.status.message")) ?? ""),
  };
}
