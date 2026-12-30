// Which errors a project doesn't want. Pure, like the rules for jobs: no clock, file or network. It
// sees an error as it would be stored, so what is stored already shows what a rule would drop.
import { framesOf } from "./grouping.ts";
import { BadInput } from "./ingest.ts";
import type { Event } from "./store.ts";

/** These are on until somebody turns them off. The names of the other rules have a colon. */
export const BUILT_IN = {
  extensions: "Errors that browser extensions throw",
  crawlers: "Errors in the browsers of known web crawlers",
};
const FIELDS = ["message", "type", "release", "env", "address"] as const;
const MAX_RULES = 50;
/** Safari calls the code of an extension "masked". */
const EXTENSION = /^(?:[a-z-]{1,40}-extension|webkit-masked-url):/;
const CRAWLER =
  /googlebot|google-inspectiontool|googleother|adsbot-google|mediapartners-google|bingbot|bingpreview|yandex(?:bot|renderresourcesbot|mobilebot)|baiduspider|duckduckbot|applebot|petalbot|amazonbot|bytespider|semrushbot|ahrefsbot|mj12bot|dotbot|gptbot|oai-searchbot|claudebot|perplexitybot|ccbot|meta-externalagent|facebookexternalhit|twitterbot|linkedinbot|slackbot|discordbot|telegrambot|pinterestbot/i;

/** What a project drops, and how often that happened. */
export interface Filter {
  rule: string;
  off: number;
  dropped: number;
  last: number | null;
}

/** "Env:  staging" as "env: staging". */
export function parseFilters(lines: string[]): string[] {
  if (lines.length > MAX_RULES) throw new BadInput(`There can be ${MAX_RULES} rules at most.`);
  const rules = lines.map((line) => {
    const [, name = "", pattern = ""] = /^\s*(\w+)\s*:\s*(.*\S)\s*$/.exec(line) ?? [];
    const field = FIELDS.find((one) => one === name.toLowerCase());
    if (!field || !/[^*\s]/.test(pattern))
      throw new BadInput(
        `"${line.slice(0, 50)}" is not a rule. One looks like "message: *is not defined*", and can also begin with ${FIELDS.slice(1).join(", ")}.`,
      );
    return `${field}: ${pattern}`;
  });
  return [...new Set(rules)];
}

/** Whether the whole text fits, where a star is any text. Each part is looked for only once. */
export function fits(text: string, pattern: string): boolean {
  const [first = "", ...rest] = pattern.split(/\*+/);
  const last = rest.pop();
  if (last === undefined) return text === first;
  if (!text.startsWith(first)) return false;
  let at = first.length;
  for (const part of rest) {
    const found = text.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

type Fields = Record<string, any>;
const textOf = (value: unknown) => (typeof value === "string" ? value.slice(0, 10_000) : undefined);

/** The address of the page or request. Our own SDK for browsers sends paths, and older ones only
 * among the steps. */
function addressOf(data: Fields | undefined): string | undefined {
  const own = data?.["attributes"];
  const steps: unknown = own?.["hoofbeat.steps"];
  const page = Array.isArray(steps)
    ? steps.findLast((step) => typeof step === "string" && /^\S+ page /.test(step))
    : undefined;
  const sent = data?.["request"]?.["url"] ?? own?.["url.full"] ?? own?.["url.path"];
  return textOf(sent ?? page?.replace(/^\S+ page /, ""));
}

function isFromExtension(event: Event, data: Fields | undefined): boolean {
  const sent: unknown = data?.["attributes"]?.["exception.stacktrace"];
  const stack = typeof sent === "string" ? sent : undefined;
  // To read a long stack takes a while.
  if (stack !== undefined && !/-extension:|webkit-masked-url:/.test(stack)) return false;
  // Where it was thrown. What is built into the browser has no file.
  // Safari's names for code outside of functions have a space, which grouping doesn't read. It stays
  // so, or errors that are stored would come back as new ones.
  const readable = stack?.replace(/^(?:global|eval|module) code@/gm, "code@");
  const attributes = { "exception.stacktrace": readable };
  const thrown = framesOf(readable ? { ...event, data: { attributes } } : event).find(({ file }) =>
    file.includes(":"),
  );
  return EXTENSION.test(thrown?.file ?? "");
}

/** Only in browsers: what a server gets wrong for a crawler is a bug like any other. */
function isFromCrawler(data: Fields | undefined, agent = ""): boolean {
  const headers: unknown = data?.["platform"] === "javascript" && data["request"]?.["headers"];
  const sent = headers && typeof headers === "object" ? (headers as Fields)["User-Agent"] : "";
  return CRAWLER.test(agent.slice(0, 1000)) || CRAWLER.test(textOf(sent)?.slice(0, 1000) ?? "");
}

/** The first of the rules that drops this error. `agent` is the browser that sent it. */
export function dropping(event: Event, rules: string[], agent?: string): string | undefined {
  if (!rules.length) return undefined;
  const data = event.data as Fields | undefined;
  const { message, type, release, env } = event;
  const texts: Record<string, string | undefined> = { message, type, release, env };
  texts["address"] = addressOf(data);
  for (const name of FIELDS) texts[name] = texts[name]?.toLowerCase();
  return rules.find((rule) => {
    if (rule === "extensions") return isFromExtension(event, data);
    if (rule === "crawlers") return isFromCrawler(data, agent);
    const at = rule.indexOf(": ");
    const text = texts[rule.slice(0, at)];
    return text !== undefined && fits(text, rule.slice(at + 2).toLowerCase());
  });
}
