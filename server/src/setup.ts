// What people, the API and coding agents can set up. All of them use the checks and functions here.
// The fields are JSON Schemas, which the API and MCP also publish, so what they say is what counts.
import { isDeepStrictEqual } from "node:util";
import type { Site } from "./checks.ts";
import { BadInput, parseConfig } from "./ingest.ts";
import { MARKER } from "./redact.ts";
import { DEFAULTS, pause, resume, type JobConfig } from "./rules.ts";
import { StoreError, type Job, type Project, type Store } from "./store.ts";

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
};
const CONFIG: Record<keyof JobConfig, Field> = { schedule: SCHEDULE, ...SHARED, ...TIMES };
const PUBLIC = { public: text(100, "Its name on the public status page. Null hides it") };

/** Another setting of a check needs a line here, one in `Site`, and an input on its page. */
export const SITE: Record<Exclude<keyof Site, "publicOnly">, Field> = {
  url: { type: "string", maxLength: 2000, description: "Needed for a new check" },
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
export const PROJECT: Shape = { name: { type: "string", maxLength: 60 } };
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

/** Refuses what isn't right, and trims text. `words` are what a page calls the fields. */
export function check(
  shape: Shape,
  needed: string[],
  input: Fields,
  words: Record<string, string> = {},
): Fields {
  const given: Fields = Object.fromEntries(
    Object.entries(input).map(([name, value]) => [
      name,
      typeof value === "string" ? value.trim() : value,
    ]),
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
};

function readUrl(address: string | undefined): string {
  if (!address) throw new BadInput("A new check needs a url.");
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (!url || !/^https?:$/.test(url.protocol))
    throw new BadInput("The address must start with https:// or http://.");
  if (url.username || url.password)
    throw new BadInput("The address can't hold a user name or password: it is shown to the team.");
  url.hash = "";
  return url.href;
}

/** An address for agents: any value of a query can be a secret, whatever its name is. */
export function withoutQuery(address: string): string {
  const [start = "", ...query] = address.split("?");
  if (!query.length) return address;
  const hidden = query.join("?").replace(/(^|&)([^=&]*=)?[^&]+/g, "$1$2[value removed]");
  return `${start}?${hidden}`;
}

/** A project by its name or number, or the only one there is. */
export function projectOf(store: Store, given: unknown): Project {
  const all = store.projects();
  if (given === undefined && all.length === 1) return all[0] as Project;
  const found =
    all.find(({ name }) => name === given) ?? all.find(({ id }) => String(id) === String(given));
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

/** The Events page shows who changed what. */
function record(store: Store, { project, name, env, site }: Job, did: string, who: Who, data = {}) {
  const message = `${who.by} ${did} the ${site ? "check" : "job"} ${name}`;
  const event = { time: who.now, kind: "log" as const, level: "info", service: "hoofbeat" };
  store.addEvents(project, [{ ...event, env, message, data }]);
}

/**
 * Adds a job or a check, or changes the one with this name, environment and project. `given` went
 * through `check()`. With an `id`, that one is changed. With `isNew`, a name that is taken is refused.
 */
export function save(
  store: Store,
  kind: Kind,
  given: Fields,
  who: Who,
  { id, isNew }: { id?: number; isNew?: boolean } = {},
): Promise<{ job: Job; created: boolean }> {
  const { now } = who;
  return store.write(() => {
    const { name, project: place, env, ...settings } = given;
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

    // Agents are shown a check without its secrets. Sent back like that, it would break.
    for (const [setting, value] of Object.entries(settings))
      if (who.isAgent && typeof value === "string" && MARKER.test(value))
        throw new BadInput(
          `This ${setting} was shown without its secret. Leave it out to keep the old one.`,
        );

    const isCheck = kind === "check";
    const was = old?.config ?? (isCheck ? { schedule: EVERY } : {});
    const config = merge<JobConfig>(CONFIG, was, settings);
    const site = isCheck ? merge<Site>(SITE, old?.site, settings) : null;
    if (site) {
      site.url = readUrl(site.url);
      // Agents read what a failed check was sent, so they must not make one fail that may ask a
      // private address, or choose such an address. Only another address from a person lifts this.
      const isOpen = who.isAgent && who.allowPrivate && old?.site && !old.site.publicOnly;
      if (isOpen && !isDeepStrictEqual(site, merge<Site>(SITE, old.site, {})))
        throw new BadInput(
          "Only a person can change what this check asks for or expects, because it may ask a private address. You can change its schedule, its failures and its other alert settings.",
          403,
        );
      if (site.url === old?.site?.url ? old.site.publicOnly : who.isAgent) site.publicOnly = true;
    }
    const { warning } = parseConfig({ ...config }, isCheck ? SHORTEST : undefined);
    if (warning) throw new BadInput(warning);
    const shown = settings["public"] as string | null | undefined;

    let saved = old;
    if (!old) {
      const sent = { ...ping, config };
      if (site) saved = jobOf(store, kind, store.addCheck(project, sent, site, now));
      else saved = store.addJob(project, sent, now);
    } else if (!isDeepStrictEqual([old.config, old.site], [config, site])) {
      if (site && old.site?.url !== site.url) store.closeWarnings(old.id, now);
      if (site) store.setSite(old.id, site);
      // A check runs again at once, unless it is paused.
      const due = site && old.state.status !== "paused" ? now : old.state.due;
      store.update(old, config, { ...old.state, due }, now);
    } else if (shown === undefined || shown === old.public) return { job: old, created: false };
    const { id: number } = saved as Job;
    if (shown !== undefined) store.publish(saved as Job, shown);
    const job = jobOf(store, kind, number);
    record(store, job, old ? "changed" : "added", who, settings);
    return { job, created: !old };
  });
}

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

/** Adds a project with its first key, or renames the one with this `id`. */
export const saveProject = (store: Store, given: Fields, id?: number) =>
  store.write(() => {
    const name = String(given["name"]);
    if (id !== undefined) projectById(store, id);
    if (store.projects().some((other) => other.name === name && other.id !== id))
      throw new BadInput("Another project already has this name.", 409);
    if (id === undefined) return projectById(store, store.addProject(name));
    store.run("UPDATE projects SET name = ? WHERE id = ?", name, id);
    return projectById(store, id);
  });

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

export const dsnOf = (url: URL, project: number, key: string) =>
  `${url.protocol}//${key}@${url.host}/${project}`;
