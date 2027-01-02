// The fields of a website check that a JSON Schema can't describe: which belong together, what an
// address is, and the secrets, which are kept apart from the rest. See setup.ts for all fields.
import { isIP, isIPv4, isIPv6 } from "node:net";
import type { Rule, Secrets, Site } from "./checks.ts";
import { BadInput } from "./ingest.ts";
import { ALL_STATS } from "./metrics.ts";
import { isWatched } from "./watch.ts";

export const KINDS = {
  http: "Web page or API",
  mcp: "MCP server",
  tcp: "TCP port",
  dns: "DNS record",
  events: "Events that arrive here",
  metric: "Metric that is sent here",
} as const;
export const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
export const RULES: Rule[] = ["equals", "contains", "exists"];
export const RECORDS = ["A", "AAAA", "CNAME", "MX", "TXT", "NS"];
export const EXPECTED = {
  some: "There are some",
  usual: "As many as usual at this time of the week",
  limits: "Between the two limits below",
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

export function addressOf(kind: keyof typeof KINDS, given?: string): string {
  if (!given) throw new BadInput("A new check needs a url.");
  if (kind === "tcp") {
    const [, name = "", port = ""] = /^(?:tcp:\/\/)?(\[.+\]|[^:]+):(\d{1,5})$/i.exec(given) ?? [];
    const host = hostOf(name);
    if (!host || !(Number(port) >= 1 && Number(port) <= 65_535))
      throw new BadInput("The address must be a host and a port, such as db.example.com:5432.");
    return `tcp://${host}:${Number(port)}`;
  }
  if (kind === "dns") {
    const host = hostOf(given.replace(/^dns:\/\//i, ""));
    if (!host || isIP(host) || /[[:]/.test(given.replace(/^dns:/i, "")))
      throw new BadInput("The address must be a name, such as example.com.");
    return `dns://${host}`;
  }
  if (kind === "events") {
    const found = new Map(
      given.startsWith("events:") ? new URLSearchParams(given.slice(7)) : [["text", given]],
    );
    for (const [name, value] of found) {
      if (!["text", "kind", "service", "level"].includes(name) || value.length > 200)
        throw new BadInput(
          "A search for events can have text, kind, service and level, such as events:?text=checkout&kind=log.",
        );
      if (name === "kind" && value !== "error" && value !== "log")
        throw new BadInput("Only the kinds error and log can be counted.");
    }
    return `events:?${new URLSearchParams([...found]).toString()}`;
  }
  if (kind === "metric") {
    const all = given.startsWith("metric:") ? new URLSearchParams(given.slice(7)) : { name: given };
    const found = new URLSearchParams(all);
    const isRight = ([name, value]: [string, string]) =>
      name === "stat"
        ? ALL_STATS.includes(value)
        : (["service", "unit"].includes(name) ||
            (["name", "label", "kind"].includes(name) && value)) &&
          value.length <= 201;
    const isTwice = new Set(found.keys()).size < found.size;
    if (!found.get("name") || isTwice || ![...found].every(isRight))
      throw new BadInput(
        `A metric has a name, and can have service, label, kind, unit and stat, each once, such as metric:?name=queue.size&label=queue=mail&stat=max. The stat is one of ${ALL_STATS.join(", ")}.`,
      );
    return `metric:?${new URLSearchParams(Object.fromEntries(found)).toString()}`;
  }
  const url = URL.canParse(given) ? new URL(given) : undefined;
  if (!url || !/^https?:$/.test(url.protocol))
    throw new BadInput("The address must start with https:// or http://.");
  if (url.username || url.password)
    throw new BadInput("The address can't hold a user name or password: it is shown to the team.");
  url.hash = "";
  return url.href;
}

/** The headers of a form: lines of `Name: value`. */
export function headersOf(lines: string): Record<string, string> {
  const found = new Map<string, string>();
  for (const line of lines.split(/\r?\n/).filter((one) => one.trim())) {
    const [name = "", ...value] = line.split(":");
    if (found.has(name.trim())) throw new BadInput("A header is there twice.");
    found.set(name.trim(), value.join(":").trim());
  }
  return Object.fromEntries(found);
}

interface Known {
  site: Site;
  secrets: Secrets;
}
/** Takes the settings of a check, old ones with those that were `given` now, and leaves out what
 * its kind doesn't use. What was given is only in the secrets, and never in an error. */
export function readSite(merged: Site, given: Record<string, unknown>, old?: Known): Known {
  const { kind = "http", ...site } = merged;
  site.url = addressOf(kind, site.url);
  const secrets: Secrets = {};
  const drop = (...names: (keyof typeof site)[]) => names.forEach((name) => delete site[name]);
  drop("headers", "body");
  const done = () => ({ site: { ...site, ...(kind !== "http" && { kind }) }, secrets });

  if (kind === "dns") {
    const { record = "A", recordValue: value } = site;
    site.record = record;
    if (value && ((record === "A" && !isIPv4(value)) || (record === "AAAA" && !isIPv6(value))))
      throw new BadInput(`The value of ${record} records must be an IP address.`);
  } else drop("record", "recordValue");
  if (kind !== "http")
    drop("method", "status", "contains", "jsonPath", "jsonIs", "jsonValue", "headerName");
  if (kind !== "http") drop("headerIs", "headerValue");
  const isSite = kind === "http" || kind === "mcp";
  if (site.domainDays === 14 || !isSite) drop("domainDays");
  if (isWatched(kind)) {
    const isMetric = kind === "metric";
    const { minutes = isMetric ? 10 : 60, expect = isMetric ? "limits" : "some" } = site;
    const { least = isMetric ? -Infinity : 0, most = Infinity } = site;
    Object.assign(site, { minutes, expect });
    if (1440 % minutes)
      throw new BadInput("The minutes must fit into a day, such as 5, 20, 60 or 1440.");
    if (isMetric && (minutes % 5 || expect !== "limits"))
      throw new BadInput("A metric needs limits, and minutes that 5 goes into, such as 10.");
    const hasLimit = Boolean(given["least"]) || (given["most"] ?? "") !== "";
    if (expect !== "limits" && hasLimit)
      throw new BadInput("The fewest and the most events need limits as what is right.");
    if (expect !== "limits") drop("least", "most");
    else if (
      least > most ||
      (!isMetric && ![least, most].every((one) => one >= 0 && !(one % 1 > 0))) ||
      (most === Infinity && (isMetric ? least === -Infinity : !least))
    )
      throw new BadInput(
        `Give the least or the most ${isMetric ? "that is" : "events that are"} right, or both.`,
      );
  } else drop("minutes", "expect", "least", "most");
  if (!isSite) return done();

  /** Whoever changes the address must not get to see the saved secrets on a server of their own. */
  const keep = (saved: string | undefined, words: string) => {
    if (saved === undefined) throw new BadInput(`${words} has no saved value. Fill it in.`);
    if (old && new URL(old.site.url).origin === new URL(site.url).origin) return saved;
    throw new BadInput("The address is on another server now. Fill in the headers and body again.");
  };
  const saved = Object.entries(old?.secrets.headers ?? {});
  const same = Object.fromEntries(saved.map(([name]) => [name, SAVED]));
  const sent = given["headers"] === undefined ? same : (given["headers"] ?? {});
  const headers = new Map<string, [string, string]>();
  for (const [name, all] of Object.entries(sent as Record<string, string>)) {
    const value = all.trim();
    const short = name.toLowerCase();
    // Doesn't repeat what was sent: it may be a secret in the wrong place.
    if (!/^[!#$%&'*+.^_`|~\w-]{1,100}$/.test(name) || !value)
      throw new BadInput("Each header needs a name and a value, such as Accept: text/html.");
    if (OWN.test(name)) throw new BadInput(`The header ${name} can't be set.`);
    if (headers.has(short)) throw new BadInput(`The header ${name} is there twice.`);
    if (!/^[\t -~\u00a0-\u00ff]{1,8000}$/.test(value))
      throw new BadInput(`The value of the header ${name} is too long, or can't be sent.`);
    const was = saved.find(([one]) => one.toLowerCase() === short)?.[1];
    headers.set(short, [name, value === SAVED ? keep(was, `The header ${name}`) : value]);
  }
  if (headers.size > 30) throw new BadInput("A check can have 30 headers.");
  if (headers.size) {
    secrets.headers = Object.fromEntries(headers.values());
    site.headers = Object.keys(secrets.headers);
  }
  if (kind === "mcp") return done();

  const { method = "GET" } = site;
  if (method === "GET") drop("method");
  const hasBody = method !== "GET" && method !== "HEAD";
  if (given["body"] && !hasBody)
    throw new BadInput(`A ${method} request has no body. Choose another method.`);
  const body = given["body"] === undefined ? old?.secrets.body && SAVED : given["body"];
  if (typeof body === "string" && hasBody) {
    const text = body.replaceAll("\r\n", "\n");
    secrets.body = text.trim() === SAVED ? keep(old?.secrets.body, "The body") : text;
    site.body = true;
  }
  for (const [name, is, value, words] of [
    ["jsonPath", "jsonIs", "jsonValue", "The path in the JSON"],
    ["headerName", "headerIs", "headerValue", "The name of the answer's header"],
  ] as const) {
    if (!site[name] && given[value])
      throw new BadInput(`${words} is missing, so its value can't be checked.`);
    if (!site[name]) drop(is, value);
    else site[is] ??= "equals";
    if (site[is] === "exists") drop(value);
    else if (site[name] && !site[value])
      throw new BadInput(`${words} needs a value to compare with.`);
  }
  if (method === "HEAD" && (site.contains || site.jsonPath))
    throw new BadInput("The answer to HEAD has no content that could be checked.");
  return done();
}
