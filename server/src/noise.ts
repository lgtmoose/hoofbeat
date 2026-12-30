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
export const MAX_LENGTH = 200;
/** Safari calls the code of an extension "masked". */
const EXTENSION = /^(?:[a-z-]{1,40}-extension|webkit-masked-url):/;
/** at run (chrome-extension://...), and run@moz-extension://... or global code@... */
const EXTENSION_LINE = new RegExp(
  `^(?:\\s*at (?:async |[^(]*\\()?|[^@]*@)?${EXTENSION.source.slice(1)}`,
);
/** What is built into the browser, such as JSON.parse. A script that a page adds is anonymous too,
 * but has a line. */
const BROWSER_FILE = /^(?:<anonymous>|native|\[native code\])?$/;
const BROWSER_LINE =
  /\((?:<anonymous>|native|index \d+)\)$|^\s*at <anonymous>$|(?:^|@)\[native code\]$/;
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
    const rule = `${field}: ${pattern}`;
    // As it is stored, it must be possible to send it again.
    if (rule.length > MAX_LENGTH)
      throw new BadInput(`"${line.slice(0, 50)}…" has more than ${MAX_LENGTH} characters.`);
    return rule;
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

/** The innermost line of a browser's stack trace that isn't in the browser itself. */
function throwerIn(stack: string): string | undefined {
  const lines = stack.split("\n").filter((line) => line.trim());
  // Chrome begins with the message. Firefox and Safari have only places.
  const places = lines.filter((line) => /^\s*at /.test(line));
  return (places.length ? places : lines).find((line) => !BROWSER_LINE.test(line));
}

/** Whether an extension threw it. When that can't be read, the error is kept. */
function isFromExtension(event: Event, data: Fields | undefined): boolean {
  const stack: unknown = data?.["attributes"]?.["exception.stacktrace"];
  if (typeof stack === "string") return EXTENSION_LINE.test(throwerIn(stack) ?? "");
  const thrown = framesOf(event).find(({ file, line }) => line || !BROWSER_FILE.test(file));
  return EXTENSION.test(thrown?.file ?? "");
}

/** Only in browsers: what a server gets wrong for a crawler is a bug like any other. */
function isFromCrawler(data: Fields | undefined, agent = ""): boolean {
  const platform = data?.["platform"];
  if (platform && platform !== "javascript") return false;
  const headers: unknown = platform && data["request"]?.["headers"];
  const sent = headers && typeof headers === "object" ? (headers as Fields)["User-Agent"] : "";
  // Every crawler that runs scripts calls itself Mozilla. The server of a chat bot doesn't.
  return [agent, textOf(sent) ?? ""].some(
    (one) => one.startsWith("Mozilla/") && CRAWLER.test(one.slice(0, 1000)),
  );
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
