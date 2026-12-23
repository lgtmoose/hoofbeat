// Removes secrets and personal data before anything is stored. What it removes is replaced by the
// name of the rule, such as "[password removed]". It covers what programs print in normal ways.
// Somebody who wants to get a secret past it can.
import { createHmac } from "node:crypto";

const MAX_DEPTH = 40;

/** Names whose value is a secret, whatever it looks like. Compared in lower case, without - and _. */
const SECRET_NAME =
  /passw(?:or)?d|passphrase|secret|apikey|accesskey|privatekey|authorization|cookie|credential|csrf|xsrf|^(?:pwd|auth|session|sessionid|sid|jwt|pin|cvv|cvc|ssn|dsn)$|(?:auth|access|refresh|bearer|id|session|api|bot)?token$/;
const IP_NAME =
  /^(?:ip|ipaddress|clientip|remoteip|remoteaddr|clientaddress|xrealip|xforwardedfor)$/;

const NAME = String.raw`(?:passw(?:or)?d|passphrase|secret|credentials?|token|(?:api|access|secret|private)[_-]?key)`;
const VALUE = String.raw`[^\s"'&,;<>()[\]{}]{4,}`;

/** What each pattern's first group matches is kept. Each pattern takes time in proportion to the text, so a long text can't hold up the server. */
const PATTERNS: [string, RegExp][] = [
  [
    "private key",
    /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,30}-----|$)/g,
  ],
  ["token", /(?<![\w-])eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/g],
  // GitHub, GitLab, Slack, Stripe, OpenAI and Anthropic, Google, AWS, npm, SendGrid
  [
    "key",
    /\b(?:gh[oprsu]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|xox[a-z]-[\w-]{10,}|(?:sk|rk|pk)_(?:live|test)_\w{10,}|whsec_\w{10,}|sk-[\w-]{20,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|npm_\w{30,}|SG\.[\w-]{16,}\.[\w-]{16,})/g,
  ],
  ["authorization", /(\b(?:Bearer|Basic) )[\w.~+/=-]{8,}/gi],
  // The password in https://user:password@host
  ["password", /(:\/\/[^\s:/@]{0,100}:)[^\s/@]{1,200}(?=@)/g],
  // cookie: ['...', '...'], as Node prints headers
  [
    "secret",
    new RegExp(
      String.raw`((?:${NAME}|cookie|authorization)(?:\\?["'])?\s?[=:]\s?)\[[^[\]]{4,}\]`,
      "gi",
    ),
  ],
  // "token": "...", up to the closing quote. In JSON inside a string, that is \".
  [
    "secret",
    new RegExp(
      String.raw`((?:${NAME}|cookie|authorization)(?:\\?["'])?\s?[=:]\s?\[?\s?b?(\\?["']))(?:[^"'\\\n]+|(?!\2)(?:\\.|[^\n])){4,}`,
      "gi",
    ),
  ],
  // The rest of a header's line
  ["header", /(\b(?:cookie|authorization)\s?[=:](?!\s?\\?["'])\s?)[^\r\n]{4,}/gi],
  // Pwd=... in a connection string, but not the PWD=/folder of a shell
  ["secret", new RegExp(`(\\bpwd\\s?=\\s?["']?)(?![/~.\\\\]|[a-z]:)${VALUE}`, "gi")],
  // password=..., then --api-key ...
  ["secret", new RegExp(`(${NAME}["']?\\s?[=:]\\s?)${VALUE}`, "gi")],
  ["secret", new RegExp(`(\\s--[\\w-]{0,40}${NAME}\\s["']?)${VALUE}`, "gi")],
];
const EMAIL = /(?<![\w.+%-])[\w.+%-]+@(?=([\w-]{1,63}\.))\1(?:[\w-]{1,63}\.){0,4}[a-z]{2,24}\b/gi;
const CARD = /(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w-])/g;
const IPV4 = /(?<![\w.-]|\w\/)(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}(?![\w-]|\.\w)/g;

/** The checksum that every card number passes, and nine of ten other numbers don't. */
function isCard(text: string): boolean {
  const digits = text.replace(/\D/g, "");
  const sum = digits
    .split("")
    .reverse()
    .reduce((total, digit, index) => {
      const value = Number(digit) * (index % 2 ? 2 : 1);
      return total + (value > 9 ? value - 9 : value);
    }, 0);
  return sum % 10 === 0 && /^[2-6]/.test(digits);
}

export interface RedactOptions {
  /** More names whose value is removed. */
  remove?: string[];
  /** Names whose value is kept as it is. */
  keep?: string[];
}

const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
// Without empty names: the whole event has no name.
const plainSet = (names: string[]) => new Set(names.map(plain).filter(Boolean));

/** `salt` makes the codes that stand for email addresses differ between installations. */
export function redactor(salt: string, { remove = [], keep = [] }: RedactOptions = {}) {
  const [removed, kept] = [plainSet(remove), plainSet(keep)];
  // The same address always gets the same code, so people can still be counted.
  const person = (address: string) =>
    `[email ${createHmac("sha256", salt).update(address.toLowerCase()).digest("hex").slice(0, 10)}]`;

  function text(value: string): string {
    // Most strings are short names, which can't hold any of these.
    if (value.length < 13 && !/[@=:.-]/.test(value)) return value;
    let clean = value;
    for (const [name, pattern] of PATTERNS)
      clean = clean.replace(
        pattern,
        (_, before: unknown) => `${typeof before === "string" ? before : ""}[${name} removed]`,
      );
    return clean
      .replace(EMAIL, person)
      .replace(CARD, (number) => (isCard(number) ? "[card number removed]" : number))
      .replace(IPV4, "$1.0");
  }

  function clean<T>(value: T, name = "", depth = 0): T {
    const short = plain(name);
    if (value === null || value === undefined || value === "" || kept.has(short)) return value;
    if (removed.has(short) || (SECRET_NAME.test(short) && typeof value !== "boolean"))
      return `[${name.slice(0, 50)} removed]` as T;
    if (typeof value === "number" && value > 1e12) {
      const printed = text(String(value));
      return (printed === String(value) ? value : printed) as T;
    }
    if (typeof value === "string") {
      const ip = IP_NAME.test(short) && value.includes(":") && !value.includes(".");
      return (ip ? `${value.split(":").slice(0, 3).join(":")}::` : text(value)) as T;
    }
    if (typeof value !== "object") return value;
    if (depth > MAX_DEPTH) return "[too deep]" as T;
    if (Array.isArray(value)) {
      // Headers and query strings also arrive as ["name", "value"].
      const [first, second] = value as unknown[];
      if (value.length === 2 && typeof first === "string" && typeof second === "string")
        return [text(first), clean(second, first, depth + 1)] as T;
      // So do command lines, "--password" and then its value, and Node's raw headers.
      const isName = (item: unknown): item is string =>
        typeof item === "string" && /^--?\w|^(?:set-)?cookie$|authorization$/i.test(item);
      return value.map((item, index) => {
        const before: unknown = value[index - 1];
        return clean(item, isName(before) ? before : name, depth + 1);
      }) as T;
    }
    const entries = Object.entries(value).map(([key, item]) => [
      text(key),
      clean(item, key, depth + 1),
    ]);
    return Object.fromEntries(entries) as T;
  }
  return { text, clean };
}
