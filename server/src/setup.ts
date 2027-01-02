// What people, the API and coding agents can set up. All of them use the checks and functions here.
// The fields are JSON Schemas, which the API and MCP also publish, so what they say is what counts.
import { createHash, createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as fields from "./check-fields.ts";
import type { Secrets, Site } from "./checks.ts";
import { BadInput, parseConfig } from "./ingest.ts";
import { BUILT_IN, dropping, MAX_LENGTH, parseFilters } from "./noise.ts";
import { MARKER } from "./redact.ts";
import type { Relay } from "./relay.ts";
import {
  newJob,
  intervalSeconds,
  broken,
  accept,
  DEFAULTS,
  MAX_RULE_TEXT,
  parseRules,
  pause,
  resume,
  seenOf,
  USUAL_RUNS,
  windowsOf,
  type JobConfig,
} from "./rules.ts";
import { type Run, sameEnv, StoreError, type Job, type Project, type Store } from "./store.ts";
import { isWatched, nextRoom } from "./watch.ts";

export type Fields = Record<string, unknown>;
export interface Field {
  type: string | string[];
  description?: string;
  default?: string | number;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  enum?: string[];
  format?: "date-time";
  /** Of an object. */
  additionalProperties?: { type: "string" };
  /** Of a list, where `maxLength` is that of each text. It needs one, unless this says 0. */
  items?: { type: "string" };
  minItems?: 0;
}
export type Shape = Record<string, Field>;
export type Kind = "job" | "check";
export interface Who {
  by: string;
  now: number;
  isAgent?: true;
  /** Whether checks may ask private addresses. Only an agent's changes depend on it. */
  allowPrivate?: boolean;
}

/** Fewer seconds between two runs of a check are refused. */
const SHORTEST = 30;
/** How often a check runs, unless somebody says so. */
const EVERY = "every 5 minutes";
const TEN_YEARS = 10 * 366 * 86_400;
const YEAR = 366 * 86_400_000;

/** Null, and what a new one leaves out, is the default. */
const setting = (type: string, rest: Omit<Field, "type">): Field => ({
  type: [type, "null"],
  ...rest,
});
const text = (maxLength: number, description?: string, usual?: string) =>
  setting("string", {
    maxLength,
    ...(description && { description }),
    ...(usual && { default: usual }),
  });
const whole = (minimum: number, maximum: number, description: string, usual?: number) =>
  setting("integer", {
    minimum,
    maximum,
    description,
    ...(usual !== undefined && { default: usual }),
  });

const limit = (description: string) =>
  setting("number", { minimum: -1e15, maximum: 1e15, description });
const choice = (all: string[], description: string) =>
  setting("string", { enum: all, description });

/** A job is known by these three. */
export const PLACE = {
  name: { type: "string", maxLength: 200 },
  env: text(200, "Its environment", "production"),
  project: {
    type: ["string", "integer"],
    description: "Its name or number. Needed when there are several",
  },
} satisfies Shape;

const SCHEDULE = text(200, 'Cron with five fields, or "every 5 minutes"');
const TIMES = {
  grace: whole(0, TEN_YEARS, "Seconds that a run may start late", DEFAULTS.grace),
  limit: whole(1, TEN_YEARS, "Seconds that a run may take", DEFAULTS.limit),
};
const SHARED = {
  timezone: text(100, "Of the schedule, such as Europe/Amsterdam", DEFAULTS.timezone),
  failures: whole(1, 1000, "Bad runs in a row before an alert", DEFAULTS.failures),
  recoveries: whole(1, 1000, "Good runs in a row to recover", DEFAULTS.recoveries),
  maintenance: text(
    1000,
    'Planned work, during which nothing that goes wrong counts, in its timezone: "0 2 * * 0 for 2 hours" every Sunday, "2026-01-31T22:00 for 90 minutes" once. A semicolon goes between two',
  ),
};
const RULES = text(
  MAX_RULE_TEXT,
  'What the numbers of a finished run must be, such as "rows > 0, queue < 500", with > >= < <= or =. "rows usual" learns what is usual. "count" and "duration", in seconds, are numbers too',
);
const CONFIG: Record<keyof JobConfig, Field> = {
  schedule: SCHEDULE,
  ...SHARED,
  ...TIMES,
  rules: RULES,
};
const PUBLIC = { public: text(100, "Its name on the public status page. Null hides it") };

/** Another setting of a check needs a line here, one in `Site`, and an input on its page. */
export const SITE: Record<Exclude<keyof Site, "publicOnly">, Field> = {
  url: {
    type: "string",
    maxLength: 2000,
    description:
      "Needed for a new check. A TCP port is host:port, a DNS record a name, events a text or events:?text=checkout&kind=log&service=web&level=info, and a metric its name or metric:?name=queue.size&service=web&label=queue=mail&stat=max, also with kind and unit",
  },
  kind: choice(
    Object.keys(fields.KINDS),
    "http, the default, is a web page or an API. mcp lists the tools of an MCP server. events counts the errors and logs that arrive here. metric compares a number that an app sends with limits",
  ),
  method: choice(fields.METHODS, "GET is the default"),
  headers: setting("object", {
    additionalProperties: { type: "string" },
    description: `All own headers of the request. Their values are secret: only the names are in an answer. The value ${fields.SAVED} keeps the one that is there`,
  }),
  body: text(20_000, "What to send. It is secret: an answer only says that there is one"),
  timeout: whole(1, 30, "Seconds before it gives up", 10),
  status: whole(200, 599, "The only right status. Null is any from 200 to 299"),
  contains: text(200, "Text that the page must contain"),
  slowest: setting("number", {
    minimum: 0.1,
    maximum: 30,
    description: "Seconds. A right answer that takes longer is a failure",
  }),
  certificateDays: whole(
    0,
    365,
    "Warn this many days before the certificate expires. 0 is never",
    14,
  ),
  domainDays: whole(
    0,
    365,
    "Warn this many days before the domain name expires. 14 is the default, and 0 is never",
  ),
  jsonPath: text(200, "A value in the JSON answer that is checked, such as data.items[0].state"),
  jsonIs: choice(fields.RULES, "How it is compared. equals is the default"),
  jsonValue: text(200, "What it is compared with, as text"),
  headerName: text(200, "A header of the answer that is checked"),
  headerIs: choice(fields.RULES, "How it is compared. equals is the default"),
  headerValue: text(200, "What it is compared with"),
  record: choice(fields.RECORDS, "The type of the DNS record. A is the default"),
  recordValue: text(1000, "What one of the DNS records must be"),
  minutes: whole(
    5,
    1440,
    "Of events and metrics, how many minutes are counted. 60 is the default, and 10 for a metric",
  ),
  expect: choice(
    Object.keys(fields.EXPECTED),
    "How many events are right. some, the default, is at least one. usual compares with the same time in the last 4 weeks. limits is from least to most, which a metric needs",
  ),
  least: limit("The fewest events, or the lowest number of a metric, that are right"),
  most: limit("The most events, or the highest number of a metric, that are right"),
};

export const SHAPES: Record<Kind, Shape> = {
  job: { ...PLACE, ...CONFIG, ...PUBLIC },
  check: {
    ...PLACE,
    ...SITE,
    schedule: { ...SCHEDULE, type: "string", default: EVERY },
    ...SHARED,
    ...PUBLIC,
  },
};
/** Only for the API, and made for `hoofbeat sync`. */
export const SYNC: Shape = {
  source: text(
    100,
    "The file that keeps this, by a name of its own. No other source can change it then. What such a request leaves out goes back to the default if the one before had it. Null lets go of it",
  ),
  dryRun: setting("boolean", {
    description: "Changes nothing. `changed` in the answer names the settings that would change",
  }),
};
export const DROP: Field = {
  type: ["array", "null"],
  items: { type: "string" },
  minItems: 0,
  maxLength: MAX_LENGTH,
  description:
    'All own rules for errors that are dropped, such as "message: *is not defined*". A rule begins with message, type, release, env or address, and * is any text',
};
export const PROJECT = {
  name: { type: "string", maxLength: 60 },
  sentryDsn: text(
    500,
    "A copy of each envelope that Sentry's SDKs send to this project goes to this DSN, with personal data. Null stops it",
  ),
  extensions: choice(
    ["drop", "keep"],
    "Errors that browser extensions throw. drop is the default. keep is for a project that is an extension itself, with another SDK than ours, which never sends them",
  ),
  crawlers: choice(["drop", "keep"], "Errors in browsers of web crawlers. drop is the default"),
  drop: DROP,
} satisfies Shape;
export const UNTIL: Field = {
  type: "string",
  format: "date-time",
  description: "When it resumes by itself, such as 2026-01-31T09:30:00Z. Without it, never",
};

export const schemaOf = (properties: Shape | Record<string, Fields>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

/** A time that names its zone. Without one, it would be read in the server's own. */
export function timeOf(value: string): number | undefined {
  const [, day = ""] =
    /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/i.exec(value) ?? [];
  const time = Date.parse(value);
  // 30 February would be read as 2 March.
  const exists = day && new Date(Date.parse(day) || 0).toISOString().startsWith(day);
  return exists && !Number.isNaN(time) ? time : undefined;
}

function wrong(field: Field, value: unknown): string | undefined {
  const types = [field.type].flat();
  const { minimum = -Infinity, maximum = Infinity, maxLength = Infinity } = field;
  if (value === null && types.includes("null")) return undefined;
  if (types.includes("boolean"))
    return typeof value === "boolean" ? undefined : "must be true or false.";
  if (types.includes("array"))
    return Array.isArray(value) &&
      value.length >= (field.minItems ?? 1) &&
      value.every((one) => typeof one === "string" && one && one.length <= maxLength)
      ? undefined
      : `must be a list of texts, each with ${maxLength} characters at most.`;
  if (types.includes("object"))
    return typeof value === "object" &&
      !Array.isArray(value) &&
      Object.values(value ?? {}).every((one) => typeof one === "string")
      ? undefined
      : "must be an object that holds only text.";
  if (!types.includes("string")) {
    const isWhole = !types.includes("number");
    if (Number.isFinite(value) && (!isWhole || Number.isInteger(value)))
      if (Number(value) >= minimum && Number(value) <= maximum) return undefined;
    const most = maximum < Infinity ? ` to ${maximum}` : "";
    return `must be a number from ${minimum}${most}${isWhole ? ", without a fraction" : ""}.`;
  }
  if (types.includes("integer") && Number.isInteger(value)) return undefined;
  if (field.enum)
    return field.enum.includes(value as string)
      ? undefined
      : `must be one of: ${field.enum.join(", ")}.`;
  if (typeof value !== "string" || !value || value.includes("\0") || !value.isWellFormed())
    return "must be a text that isn't empty.";
  if (value.length > maxLength) return `can have ${maxLength} characters at most.`;
  if (field.format && timeOf(value) === undefined)
    return "must be a time with a zone, such as 2026-01-31T09:30:00Z.";
  return undefined;
}

/** Refuses what isn't right, and trims text, but not what a check sends. `words` are what a page calls the fields. */
export function check(
  shape: Shape,
  needed: string[],
  input: Fields,
  words: Record<string, string> = {},
): Fields {
  const trim = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(trim);
    return typeof value === "string" ? value.trim() : value;
  };
  const given: Fields = Object.fromEntries(
    Object.entries(input).map(([name, value]) => [name, name === "body" ? value : trim(value)]),
  );
  const missing = needed.find((name) => (given[name] ?? "") === "");
  for (const [name, value] of Object.entries(given)) {
    if (value === undefined) continue;
    const field = Object.hasOwn(shape, name) ? shape[name] : undefined;
    const known = Object.keys(shape).join(", ") || "none";
    if (!field)
      throw new BadInput(`Unknown field "${name.slice(0, 50)}". The known ones are: ${known}.`);
    const problem = name === missing ? undefined : wrong(field, value);
    if (problem) throw new BadInput(`${words[name] ?? name} ${problem}`);
  }
  if (missing) throw new BadInput(`This needs a ${missing}.`);
  return given;
}

/** The known fields of a form or a query, which hold only text. An empty one is null. */
export function fromText(shape: Shape, sent: URLSearchParams): Fields {
  const found: Fields = {};
  for (const [name, { type }] of Object.entries(shape)) {
    const given = sent.get(name)?.trim();
    if (given === undefined) continue;
    if (!given) found[name] = null;
    else if (type.includes("object")) found[name] = fields.headersOf(given);
    else if (type.includes("array")) found[name] = given.split(/\s*\n\s*/);
    else found[name] = type.includes("string") ? given : Number(given);
  }
  return found;
}

/** What to tell somebody whose change was refused. Anything else is a fault of Hoofbeat's. */
export function refusal(error: unknown): string {
  if (error instanceof BadInput || error instanceof StoreError) return error.message;
  throw error;
}

/** What is given replaces what was there. */
function merge<T>(shape: Shape, was: Partial<T> | null | undefined, given: Fields): T {
  const all = Object.entries(shape).map(([name, field]) => {
    const value = given[name] === undefined ? (was as Fields | null)?.[name] : given[name];
    return [name, value ?? field.default] as const;
  });
  return Object.fromEntries(all.filter(([, value]) => value !== undefined)) as T;
}

/** What the form of a new check starts with. */
export const USUAL = {
  ...merge<Partial<Site>>(SITE, null, {}),
  schedule: EVERY,
  env: "production",
  failures: DEFAULTS.failures,
  domainDays: 14,
};

/** An address for agents: any value of a query can be a secret, whatever its name is. */
export function withoutQuery(address: string): string {
  if (/^(events|metric):/.test(address)) return address;
  const [start = "", ...query] = address.split("?");
  if (!query.length) return address;
  const hidden = query.join("?").replace(/(^|&)([^=&]*=)?[^&]+/g, "$1$2[value removed]");
  return `${start}?${hidden}`;
}

/** Sentry's SDKs want a number at the end of a DSN. This one tells nothing about projects. */
const numberOf = (store: Store, project: number) =>
  createHmac("sha256", `dsn:${store.meta("salt")}`)
    .update(String(project))
    .digest()
    .readUIntBE(0, 6);
export const dsnOf = (store: Store, url: URL, project: number, key: string) =>
  `${url.protocol}//${key}@${url.host}/${numberOf(store, project)}`;

/** A project by its name or number, by the number in its DSNs, or the only one there is. */
export function projectOf(store: Store, given: unknown): Project {
  const all = store.projects();
  if (given === undefined && all.length === 1) return all[0] as Project;
  const found =
    all.find(({ name }) => name === given) ??
    all.find(({ id }) => String(id) === String(given)) ??
    // The command-line tool has only a DSN.
    all.find(({ id }) => String(numberOf(store, id)) === String(given));
  if (found) return found;
  const names = all.slice(0, 20).map(({ name }) => name);
  const start = given === undefined ? "This needs a project" : "There is no such project";
  throw new BadInput(`${start}. The projects are: ${names.join(", ") || "none"}.`);
}

/** Finds a job, or a check when only that will do. */
export function jobOf(store: Store, kind: Kind, id: number): Job {
  const job = store.job(id);
  if (!job || (kind === "check" && !job.site))
    throw new BadInput(`There is no ${kind} ${id}.`, 404);
  return job;
}

/** The Events page shows who changed what, and the Activity page also how. */
function record(
  store: Store,
  { project, name, env, site }: Job,
  did: string,
  who: Who,
  data = {},
  changed: string[] = [],
) {
  const what = `${did} the ${site ? "check" : "job"} ${name}`;
  const message = `${who.by} ${what}`;
  const of = store.projectName(project);
  store.note(
    `${what} (${of ? `${of}, ` : ""}${env})${changed.length ? `: ${changed.join(", ")}` : ""}`,
  );
  const event = { time: who.now, kind: "log" as const, level: "info", service: "hoofbeat" };
  store.addEvents(project, [{ ...event, env, message, data }]);
}

/** All that can be changed, by name. */
const settingsOf = (job: Partial<Job>, secrets?: Secrets): Fields => ({
  source: job.source ?? null,
  ...job.config,
  ...job.site,
  ...secrets,
  public: job.public ?? null,
});

interface Saved {
  job: Job;
  created: boolean;
  /** The names of the settings that are different now. */
  changed: string[];
}

/**
 * Adds a job or a check, or changes the one with this name, environment and project. `given` went
 * through `check()`. With an `id`, that one is changed. With `isNew`, a name that is taken is refused.
 */
export async function save(
  store: Store,
  kind: Kind,
  given: Fields,
  who: Who,
  { id, isNew, usual }: { id?: number; isNew?: boolean; usual?: string | undefined } = {},
): Promise<Saved> {
  const { now } = who;
  let dry: Saved | undefined;
  let learns: string[] = [];
  const work = (): Saved => {
    const { name, project: place, env, source: file, dryRun, ...settings } = given;
    const ping = {
      job: name as string,
      env: (env ?? "production") as string,
      state: "ok" as const,
    };
    const project = id === undefined ? projectOf(store, place).id : 0;
    const old = id === undefined ? store.find(project, ping.job, ping.env) : jobOf(store, kind, id);
    if (old && isNew) throw new BadInput("This project already has a job with this name.");
    if (old && !old.site !== (kind === "job"))
      throw new BadInput(`This name belongs to a ${old.site ? "website check" : "job"}.`, 409);
    if (file && old?.source && old.source.name !== file)
      throw new BadInput(
        `The file of the source "${old.source.name}" keeps this. Take it out there first.`,
        409,
      );
    const source = (
      file === undefined
        ? old?.source
        : file && { name: file, settings: Object.keys(settings).sort() }
    ) as Job["source"];
    // Somebody else can have added another one since this page was opened.
    const rules = old?.config.rules;
    if (usual && !parseRules(rules).some((rule) => rule.name === usual && rule.is === "usual"))
      settings["rules"] = [rules, `${usual} usual`].filter(Boolean).join(", ");
    if (file) for (const gone of old?.source?.settings ?? []) settings[gone] ??= null;

    // Agents are shown a check without its secrets. Sent back like that, it would break.
    for (const [setting, value] of Object.entries(settings))
      if (who.isAgent && typeof value === "string" && MARKER.test(value))
        throw new BadInput(
          `This ${setting} was shown without its secret. Leave it out to keep the old one.`,
        );

    const isCheck = kind === "check";
    const was = old?.config ?? (isCheck ? { schedule: EVERY } : {});
    const config = merge<JobConfig>(CONFIG, was, settings);
    const known = old?.site ? { site: old.site, secrets: store.secrets(old.id) } : undefined;
    const { site, secrets } = isCheck
      ? fields.readSite(merge<Site>(SITE, old?.site, settings), settings, known)
      : { site: null };
    if (site) {
      // Agents read what a failed check was sent, so they must not make one fail that may ask a
      // private address, or choose such an address. Only another address from a person lifts this.
      const isOpen =
        who.isAgent &&
        who.allowPrivate &&
        known &&
        !known.site.publicOnly &&
        !isWatched(known.site.kind);
      const same = isOpen && fields.readSite(merge<Site>(SITE, known.site, {}), {}, known);
      if (same && !isDeepStrictEqual({ site, secrets }, same))
        throw new BadInput(
          "Only a person can change what this check asks for or expects, because it may ask a private address. You can change its schedule, its failures and its other alert settings.",
          403,
        );
      const isNew = site.url !== old?.site?.url;
      // An address can have a secret in it, and what is searched for is shown to everybody.
      const isOther =
        old?.site &&
        old.site.kind !== site.kind &&
        (isWatched(old.site.kind) || isWatched(site.kind));
      if (isOther && settings["url"] === undefined)
        throw new BadInput("Another kind of check needs its url too.");
      if (!isWatched(site.kind) && (isNew ? who.isAgent : old.site?.publicOnly))
        site.publicOnly = true;
    }
    const { warning } = parseConfig({ ...config }, isCheck ? SHORTEST : undefined);
    if (warning) throw new BadInput(warning);
    try {
      windowsOf(config, who.now);
    } catch (error) {
      throw new BadInput((error as Error).message);
    }
    const every = intervalSeconds(config.schedule ?? "") ?? Infinity;
    if (site && isWatched(site.kind) && every > (site.minutes ?? 60) * 60)
      throw new BadInput(
        "Count at least as often as the minutes that are counted, such as every 5 minutes. Add a maintenance for the hours when you are closed.",
      );
    if (
      site &&
      isWatched(site.kind) &&
      !nextRoom(config, site.minutes ?? 60, who.now, site.kind === "metric")
    )
      throw new BadInput(
        "The maintenance leaves no time that is long enough to count. Choose fewer minutes.",
      );
    const shown = settings["public"] as string | null | undefined;
    const before = settingsOf(old ?? {}, known?.secrets);
    const next = { config, site, public: shown === undefined ? (old?.public ?? null) : shown };
    const after = settingsOf({ ...next, source }, secrets);
    const changed = Object.keys({ ...before, ...after }).filter(
      (one) => !isDeepStrictEqual(before[one], after[one]),
    );
    if (old && !changed.length) return { job: old, created: false, changed };
    const learned = usualIn(old?.config);
    learns = usualIn(config).filter((one) => !learned.includes(one));

    let saved = old;
    if (!old) {
      const sent = { ...ping, config };
      if (site) saved = jobOf(store, kind, store.addCheck(project, sent, site, now, secrets));
      else saved = store.addJob(project, sent, now);
    } else if (
      !isDeepStrictEqual([old.config, old.site, known?.secrets], [config, site, secrets])
    ) {
      if (site && old.site?.url !== site.url) store.closeWarnings(old.id, now);
      // This forgets the tools of an MCP server, which are still those to compare with otherwise.
      if (site && !isDeepStrictEqual([old.site, known?.secrets], [site, secrets]))
        store.setSite(old.id, site, secrets);
      // A check runs again at once, unless it is paused, or only planned work changed.
      const isSame = isDeepStrictEqual(
        [{ ...old.config, maintenance: "" }, old.site, known?.secrets],
        [{ ...config, maintenance: "" }, site, secrets],
      );
      const due = site && old.state.status !== "paused" && !isSame ? now : old.state.due;
      // What a new rule learns starts with the runs before, not with those of an earlier rule.
      const kept = Object.entries(old.state.seen ?? {}).filter(([one]) => !learns.includes(one));
      const state = { ...old.state, due, seen: Object.fromEntries(kept) };
      // What stopped was another search. See `isStop`.
      if (site && isWatched(site.kind) && old.site?.url !== site.url && state.status === "failing")
        state.reason = `Before a change: ${state.reason.replace("Before a change: ", "")}`;
      store.update(old, config, state, now);
    }
    const { id: number } = saved as Job;
    if (shown !== undefined) store.publish(saved as Job, shown);
    store.run("UPDATE jobs SET source = ? WHERE id = ?", JSON.stringify(source ?? null), number);
    const job = jobOf(store, kind, number);
    // Not what was sent as headers or a body, only what everybody may see of them.
    const { headers, body, ...safe } = settings;
    const sent = {
      ...safe,
      ...(file !== undefined && { source: file }),
      ...(headers !== undefined && { headers: (site?.headers ?? []).join(", ") }),
      ...(body !== undefined && { body: site?.body ?? false }),
    };
    record(store, job, old ? "changed" : "added", who, sent, old && changed);
    if (!dryRun) return { job, created: !old, changed };
    dry = { job, created: false, changed };
    throw new Error("A dry run takes everything back.");
  };
  const saved = await store.write(work).catch((error: unknown) => {
    if (dry) return dry;
    throw error;
  });
  // Without its history, a rule learns from the next runs.
  if (!dry && learns.length)
    await learnFrom(store, saved.job, learns, now).catch((error: unknown) =>
      console.error("could not learn from earlier runs:", error),
    );
  return saved;
}

const usualIn = (config?: JobConfig) =>
  parseRules(config?.rules).flatMap(({ name, is }) => (is === "usual" ? name : []));

/** The runs before a new rule already say what is usual. */
async function learnFrom(store: Store, { id }: Job, names: string[], since: number) {
  const job = store.job(id);
  if (!job || !names.length) return;
  const plain = newJob(job.config, 0);
  // The rule has seen the later ones itself.
  const isGood = ({ time, level, broke, seconds, numbers }: Run) =>
    time <= since &&
    level === "ok" &&
    !broke &&
    !broken(job.config, plain, {
      state: "ok",
      metrics: Object.fromEntries(numbers),
      ...(seconds !== null && { duration: seconds }),
    });
  await store.flushSoon();
  const runs = (await store.runs(job, USUAL_RUNS)).filter(isGood);
  const before = names.map((name) => {
    const values = runs.map((run) =>
      name === "duration" ? run.seconds : (run.numbers.get(name) ?? null),
    );
    return [name, values.filter((value) => value !== null)] as const;
  });
  await store.write(() => {
    const now = store.job(id);
    if (!now) return;
    // Somebody else can have changed its rules too.
    const still = usualIn(now.config);
    const learned = Object.fromEntries(
      before
        .filter(([name]) => still.includes(name))
        .map(([name, values]) => {
          const later = seenOf(now.state, name);
          return [name, [...later, ...values].slice(0, USUAL_RUNS)];
        }),
    );
    const state = { ...now.state, seen: { ...now.state.seen, ...learned } };
    store.update(now, now.config, state, Date.now());
  });
}

/** The numbers of the last run, which weren't usual, are fine. `shown` is what the person saw. */
export const acceptNumbers = (store: Store, id: number, shown: string | null, who: Who) =>
  store.write(() => {
    const job = jobOf(store, "job", id);
    if (!job.state.odd || JSON.stringify(job.state.odd) !== shown)
      throw new BadInput("The job has run again meanwhile, so look at its numbers first.");
    store.update(job, job.config, accept(job.config, job.state, who.now), who.now);
    record(store, job, "accepted the numbers of", who, job.state.odd);
  });

export function pauseJob(store: Store, kind: Kind, id: number, who: Who, until?: number) {
  if (until !== undefined && !(until > who.now && until <= who.now + YEAR))
    throw new BadInput("until must be in the future, and within a year.");
  return store.write(() => {
    const job = jobOf(store, kind, id);
    const state = pause(job.config, job.state, who.by, who.now, until);
    store.update(job, job.config, state, who.now);
    record(store, job, "paused", who, until && { until: new Date(until).toISOString() });
    return jobOf(store, kind, id);
  });
}

export const resumeJob = (store: Store, kind: Kind, id: number, who: Who) =>
  store.write(() => {
    const job = jobOf(store, kind, id);
    if (job.state.status !== "paused") return job;
    store.update(job, job.config, resume(job.config, job.state, who.now, !!job.site), who.now);
    record(store, job, "resumed", who);
    return jobOf(store, kind, id);
  });

export const removeJob = (store: Store, kind: Kind, id: number, who: Who) =>
  store.write(() => {
    const job = jobOf(store, kind, id);
    store.remove(job, who.now);
    record(store, job, "deleted", who);
  });

export function projectById(store: Store, id: number): Project {
  const found = store.projects().find((project) => project.id === id);
  if (!found) throw new BadInput(`There is no project ${id}.`, 404);
  return found;
}

/** A project's own rules for errors that are dropped. */
export const rulesOf = (store: Store, id: number) =>
  store.filters(id).flatMap(({ rule }) => (rule in BUILT_IN ? [] : rule));

function setRules(store: Store, id: number, rules: string[]) {
  const had = rulesOf(store, id);
  for (const rule of had.filter((one) => !rules.includes(one)))
    store.run("DELETE FROM filters WHERE project = ? AND rule = ?", id, rule);
  for (const rule of rules.filter((one) => !had.includes(one)))
    store.run("INSERT INTO filters (project, rule) VALUES (?, ?)", id, rule);
}

/** Stands for the rules that a project has, and those that would take their place. */
export const stampOf = (store: Store, id: number, rules: string[]) =>
  createHash("sha256")
    .update(JSON.stringify([rulesOf(store, id), rules]))
    .digest("base64url");

/** Saves rules only if somebody has `seen` what they would do, and in place of which. */
export const saveRules = (store: Store, id: number, rules: string[], seen: string | null) =>
  store.write(() => {
    projectById(store, id);
    // Here, as somebody else can save at the same time.
    const isSeen = seen === stampOf(store, id, rules);
    if (isSeen) setRules(store, id, rules);
    return isSeen;
  });

/** Adds a project with its first key, or changes the one with this `id`. */
export const saveProject = (store: Store, relay: Relay, given: Fields, id?: number) =>
  store.write(() => {
    const name = (given["name"] ?? null) as string | null;
    const dsn = given["sentryDsn"] && relay.check(given["sentryDsn"] as string);
    const drop = given["drop"] !== undefined && parseFilters((given["drop"] ?? []) as string[]);
    if (id !== undefined) projectById(store, id);
    if (store.projects().some((other) => other.name === name && other.id !== id))
      throw new BadInput("Another project already has this name.", 409);
    id ??= store.addProject(name as string);
    if (name !== null) store.run("UPDATE projects SET name = ? WHERE id = ?", name, id);
    if (dsn !== undefined)
      store.run("UPDATE projects SET sentry = ? WHERE id = ?", dsn as string | null, id);
    for (const rule of Object.keys(BUILT_IN)) {
      if (given[rule] === "keep")
        store.run(
          "INSERT INTO filters (project, rule, off) VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET off = 1",
          id,
          rule,
        );
      else if (given[rule] !== undefined)
        store.run("UPDATE filters SET off = 0 WHERE project = ? AND rule = ?", id, rule);
    }
    if (drop) setRules(store, id, drop);
    return projectById(store, id);
  });

/** Which stored issues those rules would have dropped, by the latest errors. Changes nothing. */
export async function wouldDrop(store: Store, id: number, given: unknown) {
  const rules = parseFilters((given ?? []) as string[]);
  const errors = await store.latestErrors(projectById(store, id).id);
  const found = new Map<string, { rule: string; issue: number; title: string; errors: number }>();
  for (const error of errors) {
    const rule = dropping(error, rules);
    const issue = error.issue && store.issue(error.issue);
    if (!rule || !issue) continue;
    const key = `${issue.id} ${rule}`;
    const { errors: before = 0 } = found.get(key) ?? {};
    found.set(key, { rule, issue: issue.id, title: issue.title, errors: before + 1 });
  }
  return { looked: errors.length, issues: [...found.values()] };
}

export async function removeEnvironment(store: Store, id: number, env: unknown) {
  const { name } = projectById(store, id);
  const given = sameEnv(String(env));
  if (!store.environments(id).includes(given))
    throw new BadInput(`The project ${name} has no environment with this name.`, 404);
  await store.removeEnvironment(id, given);
}

export const addKey = (store: Store, id: number) =>
  store.write(() => {
    projectById(store, id);
    store.addKey(id);
    return projectById(store, id);
  });

export const removeKey = (store: Store, id: number, key: string) =>
  store.write(() => {
    if (!store.run("DELETE FROM keys WHERE key = ? AND project = ?", key, id).changes)
      throw new BadInput("This project has no such key.", 404);
  });
