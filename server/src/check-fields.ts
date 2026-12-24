// What can be set on a website check, and what is refused. The form reads it here, and so should
// anything else that adds or changes a check.
import { isIP, isIPv4, isIPv6 } from "node:net";
import type { Rule, Secrets, Site } from "./checks.ts";
import { parseConfig } from "./ingest.ts";
import type { JobConfig } from "./rules.ts";
import { StoreError, type Store } from "./store.ts";

/** Fewer seconds between two runs of a check are refused. */
export const SHORTEST = 30;
export const KINDS = {
  http: "Web page or API",
  mcp: "MCP server",
  tcp: "TCP port",
  dns: "DNS record",
} as const;
export const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
export const RULES: Rule[] = ["equals", "contains", "exists"];
export const RECORDS = ["A", "AAAA", "CNAME", "MX", "TXT", "NS"];
export const USUAL = {
  kind: "http",
  env: "production",
  schedule: "every 5 minutes",
  method: "GET",
  record: "A",
  timeout: 10,
  certificateDays: 14,
  domainDays: 14,
  failures: 1,
};
/** Stands for a header's value, or a body, that was saved before. It is never shown again. */
export const SAVED = "(saved)";
/** They belong to the connection, or Hoofbeat sets them itself. */
const OWN =
  /^(?:host|content-length|transfer-encoding|connection|keep-alive|upgrade|te|trailer|expect|accept-encoding|proxy-.*)$/i;

/** The name or address of a host as a URL writes it, so 0x7f.1 is 127.0.0.1. */
function hostOf(given: string): string | undefined {
  const url = /[/@?#\\\s]/.test(given) ? "" : `http://${given}`;
  return URL.canParse(url) ? new URL(url).hostname : undefined;
}

function addressOf(kind: keyof typeof KINDS, given: string): string {
  if (kind === "tcp") {
    const [, name = "", port = ""] = /^(?:tcp:\/\/)?(\[.+\]|[^:]+):(\d{1,5})$/i.exec(given) ?? [];
    const host = hostOf(name);
    if (!host || !(Number(port) >= 1 && Number(port) <= 65_535))
      throw new StoreError("The address must be a host and a port, such as db.example.com:5432.");
    return `tcp://${host}:${Number(port)}`;
  }
  if (kind === "dns") {
    const host = hostOf(given.replace(/^dns:\/\//i, ""));
    if (!host || isIP(host) || /[[:]/.test(given.replace(/^dns:/i, "")))
      throw new StoreError("The address must be a name, such as example.com.");
    return `dns://${host}`;
  }
  const url = URL.canParse(given) ? new URL(given) : undefined;
  if (!url || !/^https?:$/.test(url.protocol))
    throw new StoreError("The address must start with https:// or http://.");
  if (url.username || url.password)
    throw new StoreError(
      "The address can't hold a user name or password: it is shown to the team.",
    );
  url.hash = "";
  return url.href;
}

/** Lines of `Name: value`, an object, or a list of names whose values stay as they are. */
function headerPairs(given: unknown): [string, string][] {
  if (Array.isArray(given)) return given.map((name) => [String(name), SAVED]);
  if (typeof given === "object" && given)
    return Object.entries(given).map(([name, value]) => [name, String(value ?? "").trim()]);
  const lines = typeof given === "string" ? given.split(/\r?\n/).filter((line) => line.trim()) : [];
  return lines.map((line) => {
    const [, name = "", value = ""] = /^([^:]*):(.*)$/s.exec(line) ?? [];
    return [name.trim(), value.trim()];
  });
}

export interface Known {
  site: Site;
  secrets: Secrets;
}
/**
 * Checks what was filled in, or sent as JSON. The names are those of `Site` and `JobConfig`, and
 * a saved `Site` can be sent back: its headers and its body then stay as they are.
 */
export function readCheck(
  input: Record<string, unknown>,
  old?: Known,
): Known & { config: Partial<JobConfig> } {
  const text = (name: string, most: number) => {
    const given = input[name];
    return typeof given === "string" || typeof given === "number"
      ? String(given).trim().slice(0, most).toWellFormed()
      : "";
  };
  const number = (name: string, words: string, least: number, most: number) => {
    const given = text(name, 20);
    const value = Number(given);
    if (!given) return undefined;
    if (value >= least && value <= most && (name === "slowest" || Number.isInteger(value)))
      return value;
    throw new StoreError(`${words} must be a number from ${least} to ${most}.`);
  };
  const choice = <T extends string>(name: string, words: string, all: T[], usual: T): T => {
    const given = text(name, 20) || usual;
    const found = all.find((one) => one === given);
    if (found) return found;
    throw new StoreError(`${words} must be one of ${all.join(", ")}.`);
  };
  const rule = (kind: "json" | "header", subject: "jsonPath" | "headerName", words: string) => {
    const [about, value] = [text(subject, 200), text(`${kind}Value`, 200)];
    if (!about && value)
      throw new StoreError(`${words} is missing, so its value can't be checked.`);
    if (!about) return {};
    const is = choice(`${kind}Is`, "The rule", RULES, "equals");
    if (is !== "exists" && !value) throw new StoreError(`${words} needs a value to compare with.`);
    return {
      [subject]: about,
      [`${kind}Is`]: is,
      ...(is !== "exists" && { [`${kind}Value`]: value }),
    };
  };

  const kind = choice("kind", "The kind", Object.keys(KINDS) as (keyof typeof KINDS)[], "http");
  const url = addressOf(kind, text("url", 2000));
  const failures = number("failures", "Failures in a row", 1, 100) ?? USUAL.failures;
  const schedule = text("schedule", 100) || (old ? "" : USUAL.schedule);
  const { config, warning } = parseConfig({ schedule, failures }, SHORTEST);
  if (warning || !config) throw new StoreError(warning ?? "How often is missing.");
  const slowest = number("slowest", "The slowest answer", 0.1, 30);
  const site: Site = {
    ...(kind !== "http" && { kind }),
    url,
    timeout: number("timeout", "The timeout", 1, 30) ?? USUAL.timeout,
    certificateDays: number("certificateDays", "Days", 0, 365) ?? USUAL.certificateDays,
    ...(slowest && { slowest }),
  };
  const secrets: Secrets = {};
  if (kind === "dns") {
    site.record = choice("record", "The record", RECORDS, "A");
    const value = text("recordValue", 1000);
    if (
      (site.record === "A" && value && !isIPv4(value)) ||
      (site.record === "AAAA" && value && !isIPv6(value))
    )
      throw new StoreError(`The value of ${site.record} records must be an IP address.`);
    if (value) site.recordValue = value;
  }
  if (kind === "tcp" || kind === "dns") return { site, secrets, config };

  const domainDays = number("domainDays", "Days", 0, 365) ?? USUAL.domainDays;
  if (domainDays !== USUAL.domainDays) site.domainDays = domainDays;
  /** Whoever changes the address must not get to see the saved secrets on a server of their own. */
  const keep = (saved: string | undefined, words: string) => {
    if (saved === undefined) throw new StoreError(`${words} has no saved value. Fill it in.`);
    if (old && new URL(old.site.url).origin === new URL(url).origin) return saved;
    throw new StoreError(
      "The address is on another server now. Fill in the headers and body again.",
    );
  };
  const headers = new Map<string, [string, string]>();
  for (const [name, value] of headerPairs(input["headers"])) {
    // Never repeats what was sent: it may be a secret in the wrong place.
    if (!/^[!#$%&'*+.^_`|~\w-]{1,100}$/.test(name) || !value)
      throw new StoreError("Each header needs a name and a value, such as Accept: text/html.");
    const short = name.toLowerCase();
    if (OWN.test(name)) throw new StoreError(`The header ${name} can't be set.`);
    if (headers.has(short)) throw new StoreError(`The header ${name} is there twice.`);
    if (!/^[\t -~\u00a0-\u00ff]{1,8000}$/.test(value))
      throw new StoreError(`The value of the header ${name} is too long, or can't be sent.`);
    const saved = Object.entries(old?.secrets.headers ?? {}).find(
      ([one]) => one.toLowerCase() === short,
    )?.[1];
    headers.set(short, [name, value === SAVED ? keep(saved, `The header ${name}`) : value]);
  }
  if (headers.size > 30) throw new StoreError("A check can have 30 headers.");
  if (headers.size) {
    secrets.headers = Object.fromEntries(headers.values());
    site.headers = Object.keys(secrets.headers);
  }
  if (kind === "mcp") return { site, secrets, config };

  const method = choice("method", "The method", METHODS, "GET");
  if (method !== "GET") site.method = method;
  // `true` is what a saved `Site` has.
  const sent = input["body"] === true ? SAVED : (input["body"] ?? "");
  if (typeof sent !== "string") throw new StoreError("The body must be text.");
  const body = sent.replaceAll("\r\n", "\n");
  if (body.trim()) {
    if (method === "GET" || method === "HEAD")
      throw new StoreError(`A ${method} request has no body. Choose another method.`);
    if (body.length > 20_000) throw new StoreError("The body can have 20,000 characters.");
    secrets.body = body.trim() === SAVED ? keep(old?.secrets.body, "The body") : body;
    site.body = true;
  }
  const status = number("status", "The expected status", 200, 599);
  if (status) site.status = status;
  const contains = text("contains", 200);
  if (contains) site.contains = contains;
  Object.assign(site, rule("json", "jsonPath", "The path in the JSON"));
  Object.assign(site, rule("header", "headerName", "The name of the answer's header"));
  if (method === "HEAD" && (site.contains || site.jsonPath))
    throw new StoreError("The answer to HEAD has no content that could be checked.");
  return { site, secrets, config };
}

/** Adds a check, or changes the one that has this ID. Call it in `store.write`. Returns its ID. */
export function saveCheck(
  store: Store,
  id: number | undefined,
  input: Record<string, unknown>,
  now: number,
): number {
  if (id !== undefined) {
    // Read again: it may have changed since the page was opened.
    const job = store.job(id);
    if (!job?.site) throw new StoreError("This check was deleted.");
    const { site, secrets, config } = readCheck(input, {
      site: job.site,
      secrets: store.secrets(id),
    });
    if (job.site.url !== site.url) store.closeWarnings(id, now);
    store.setSite(id, site, secrets);
    // It runs again at once, unless it is paused.
    const due = job.state.status === "paused" ? null : now;
    store.update(job, { ...job.config, ...config }, { ...job.state, due }, now);
    return id;
  }
  const { site, secrets, config } = readCheck(input);
  const line = (name: string) => {
    const given = input[name];
    return typeof given === "string" ? given.trim().slice(0, 100).toWellFormed() : "";
  };
  // Without a name, it gets the one of its host.
  const name = input["name"] ? line("name") : new URL(site.url).host;
  if (!name) throw new StoreError("A check needs a name.");
  const all = store.projects();
  const project = all.find((one) => String(one.id) === String(input["project"])) ?? all[0];
  if (!project) throw new StoreError("Add a project first.");
  const ping = { job: name, env: line("env") || USUAL.env, state: "ok" as const, config };
  return store.addCheck(project.id, ping, site, now, secrets);
}
