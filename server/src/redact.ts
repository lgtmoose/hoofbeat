// Removes secrets and personal data before anything is stored. What it removes is replaced by the
// name of the rule, such as "[password removed]". It covers what programs print in normal ways.
// Somebody who wants to get a secret past it can.
import { createHmac } from "node:crypto";
import { isIPv6 } from "node:net";

const MAX_DEPTH = 40;

/** Names whose value is a secret, whatever it looks like. Compared in lower case, without - and _. */
const SECRET_NAME =
  /passw(?:or)?d|passphrase|secret|apikey|accesskey|privatekey|encryptionkey|signingkey|accountkey|masterkey|sshkey|sessionkey|authkey|sharedkey|licensekey|tokenvalue|totp|pincode|onetimecode|pwdhash|tokenhash|authheader|(?:client|stripe|webhook|hmac|servicerole)key$|(?:auth|mfa|verification|recovery|backup)codes?$|(?:cvv|cvc)2?$|securitycode|socialsecurity|passcode|authorization|cookie|credential|csrf|xsrf|pwd$|(?:db|sql|pg|smtp|mail|user|root|admin)pass$|sess(?:ion)?id$|^(?:auth|session|bearer|otp|connectsid|sessionid|sid|jwt|pin|cvv|cvc|ssn|dsn)$|(?:auth|access|refresh|bearer|id|session|api|bot)?token$|(?:auth|access|refresh|api|session|id|bearer)tokens$/;
const SECRET_NAMES = new RegExp(SECRET_NAME, "g");
/** Short names that are also parts of words, so they count only as a word: card_cvc and userPin, but not spinner. */
const SECRET_WORD =
  /(?:^| )(?:(?:cvv|cvc)2?|ssn|pin|otp|pw)(?: |$)|(?:^| )(?:pass|auth|session|jwt|bearer)$/;
const spaced = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ");
const isSecret = (name: string) => SECRET_NAME.test(plain(name)) || SECRET_WORD.test(spaced(name));

const NAME = String.raw`(?:(?:passw(?:or)?d|secret)(?:s|hash|\d|[_-]?conf\w{0,20}|[_-][\w-]{0,30})?|passphrase|passcode|(?:api|access|secret|private|encryption|signing|account|master)[_-]?key(?:[_-]?base)?|credentials?|token|sess(?:ion)?[_-]?id|dbpass|(?:(?<![a-z0-9])|(?<=%5B)|(?-i:(?<=[a-z0-9])(?=P)))pass)`;
/** Names that are also common words, so they count only in quotes. */
const WORD = String.raw`(?<=["'])(?:auth|session|jwt|otp|pin|cvv|cvc|ssn|sid|bearer|tokens|connect\.sid)(?=\\?["'])`;
/** SecretString, passwordValue: only in front of a quote or =, because SecretManager: is prose. */
const LONG = String.raw`(?:passw(?:or)?d|secret)\w{1,30}`;
/** Everything that stands between a name and its value: "a": 1, a=1, [a] => 1. Not a::b, which is code. */
const IS = String.raw`(?:\\?["'])?(?:\]|%5D)?(?:\\?["'])?[ \t]{0,20}(?:=>|=|:(?!:))[ \t]{0,20}`;
const VALUE = String.raw`(?!\[[\w ]{1,30} removed)[^\s"'&;]{4,}`;
const LABEL = `(?:name|key)${IS}(?:\\\\?["'])?[\\w.[\\]-]{0,100}`;
const PAIR = `${LABEL}${NAME}\\]?(?:\\\\?["'])?[,\\s]\\s{0,20}(?:\\\\?["'])?value${IS}`;
/** Up to the closing quote, which the pattern's second group has opened. In JSON inside a string, that is \". */
const QUOTED = String.raw`(?:[^"'\\\n]+|(?!\2)(?:\\.|[^\n])){3,}`;

/** A raw @ in a password, and what follows it. No :, ? or comma, as those can follow the host. */
const MORE = String.raw`@{1,3}[\w!$%*+.^~-]{1,100}`;
/** Long ones, such as tokens. Without quotes, as the next @ can be in another field. Not a port, and not in a query. */
const LONGER = String.raw`(?<=://(?!\[)[^\s:/@?#]{0,100}:)(?!\d{1,5}[^\w@!$%*+.^~-])[^\s/@"'<>]{1,3000}`;

/** What each pattern's first group matches is kept. Each pattern takes time in proportion to the text, so a long text can't hold up the server. */
const PATTERNS: [string, RegExp][] = [
  [
    "private key",
    /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,30}-----|$)/g,
  ],
  ["token", /(?<![\w-])eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/g],
  // GitHub, GitLab, Slack, Stripe, OpenAI and Anthropic, Google, AWS, npm, SendGrid, Hoofbeat
  [
    "key",
    /\b(?:gh[oprsu]_\w{20,}|github_pat_\w{20,}|glpat-[\w-]{20,}|xox[a-z]-[\w-]{10,}|(?:sk|rk|pk)_(?:live|test)_\w{10,}|whsec_\w{10,}|sk-[\w-]{20,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16}|npm_\w{30,}|hoof_\w{30,}|SG\.[\w-]{16,}\.[\w-]{16,})/g,
  ],
  ["authorization", /(\b(?:Bearer|Basic) )[\w.~+/=-]{8,}/gi],
  // curl -u user:password, <password>...</password>
  ["password", /(\s(?:-u|--user)[ =]["']?[^\s:"']{1,100}:)[^\s"']+/g],
  ["secret", new RegExp(`(<[\\w:-]{0,40}${NAME}>)[^<\\r\\n]+`, "gi")],
  // The password in https://user:password@host, also with a few plain @ in it
  [
    "password",
    new RegExp(
      `(://[^\\s:/@]{0,100}:)(?:(?:[^\\s/@]{1,200}|${LONGER})(?:${MORE}){0,3}|(?:${MORE}){1,3})(?=@)`,
      "g",
    ),
  ],
  // cookie: ['...', '...'], as Node prints headers
  ["secret", new RegExp(`((?:${NAME}|cookie|authorization)${IS})\\[[^[\\]]{4,}\\]`, "gi")],
  // "token": "..."
  [
    "secret",
    new RegExp(
      `((?:${NAME}|${LONG}|${WORD}|pwd|cookie|authorization)${IS}\\[?\\s?b?(\\\\?["']))${QUOTED}`,
      "gi",
    ),
  ],
  // "cvv": 123
  ["secret", new RegExp(`(${WORD}${IS})\\d{3,}`, "gi")],
  // {"name": "DB_PASSWORD", "value": "..."}, the same in YAML and XML, and the other way round
  ["secret", new RegExp(`(${PAIR}(\\\\?["']))${QUOTED}`, "gi")],
  ["secret", new RegExp(`(${PAIR})${VALUE}`, "gi")],
  [
    "secret",
    new RegExp(
      `(value${IS}\\\\?["'])[^"'\\\\\\n]{3,1000}(?=\\\\?["'],?\\s{0,20}\\\\?["']?${LABEL}(?:${NAME}\\]|(?<!\\[[\\w.-]{0,100})${NAME}))`,
      "gi",
    ),
  ],
  // SQL: PASSWORD '...', IDENTIFIED BY '...'
  ["secret", new RegExp(`(\\b(?:password|identified by)[ \\t]{1,20}(["']))${QUOTED}`, "gi")],
  // The rest of a header's line
  ["header", /(\b(?:cookie|authorization)\s?(?:=|:(?!:))(?!\s?\\?["'])\s?)[^\r\n]{4,}/gi],
  // PASSWORD=... on its own line, as env prints it: whatever it holds
  ["secret", new RegExp(`(^[ \\t]{0,20}(?:export )?[\\w.-]{0,100}${NAME}=)(?!["'])\\S+`, "gim")],
  // DB_PWD=..., but not the PWD=/folder of a shell
  ["secret", new RegExp(`((?<!old)pwd${IS})(?![/~.\\\\]|[a-z]:)${VALUE}`, "gi")],
  // password=..., then --api-key ...
  ["secret", new RegExp(`((?:${NAME}${IS}|${LONG}=))${VALUE}`, "gi")],
  ["secret", new RegExp(`((?:^|\\s)--[\\w-]{0,40}${NAME}\\s["']?)${VALUE}`, "gi")],
];
const EMAIL =
  /(?<![\w.+%-])[\w.+%-]+(?:@|%40)(?=([\w-]{1,63}\.))\1(?:[\w-]{1,63}\.){0,4}[a-z]{2,24}\b/gi;
const CARD = /(?<![\w.-])\d(?:[ -]?\d){12,18}(?![\w-])/g;
const IPV4 = /(?<![\w.-]|\w\/)(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}(?![\w-]|\.\w)/g;

/** Public and private addresses: 2001:..., fd00:..., fe80:... */
const IPV6 = /(?<![\w:])(?:[23][0-9a-f]{3}|f[cde][0-9a-f]{2}):[0-9a-f:]{1,33}[0-9a-f](?!\w)/gi;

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
  /** Leaves IP addresses whole. */
  keepIps?: boolean;
}

const decode = (name: string) => name.replace(/%5B/gi, "[").replace(/%5D/gi, "]");
const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
/** One word, or more in brackets as forms have them: user[password], token[0] */
const NAMED = /^[\w.-]+(?:\[[\w.-]*\])*$/;
/** The words in a name, without the numbers at its end: user and password */
function wordsOf(given: string): string[] {
  const name = decode(given);
  const words = NAMED.test(name) ? name.split(/[[\]]+/).filter(Boolean) : [name];
  while (words.length > 1 && !/\D/.test(words.at(-1) ?? "")) words.pop();
  return words;
}
/** If words are only a secret together, such as api[key], and if that is with whole words, so not valid[tokens] */
function jointOf(words: string[], parts: string[]): [boolean, boolean] {
  if (words.length < 2) return [false, false];
  const matches = [...parts.join("").matchAll(SECRET_NAMES)];
  // Each is looked for once, as a name can be long.
  const across = new Set(matches.map(([one]) => one));
  for (const one of across) if (parts.some((part) => part.includes(one))) across.delete(one);
  const [starts, ends] = [new Set<number>(), new Set<number>()];
  let at = 0;
  for (const word of spaced(words.join(" ")).split(" ")) {
    starts.add(at);
    ends.add(at + word.replace(/s?\d{0,9}$/, "").length).add((at += word.length));
  }
  const isExact = matches.some(
    ({ 0: one, index }) => across.has(one) && starts.has(index) && ends.has(index + one.length),
  );
  return [across.size > 0, isExact];
}
// Without empty names: the whole event has no name.
const plainSet = (names: string[]) =>
  new Set(names.map((name) => plain(decode(name))).filter(Boolean));

/** The first three groups of an IPv6 address */
const network = (address: string) =>
  `${address.split("::")[0]?.split(":").slice(0, 3).join(":")}::`;

/** As in NAMED, also encoded */
const IN_BRACKETS = String.raw`(?:(?:\[|%5[Bb])[\w.-]{0,50}(?:\]|%5[Dd])){0,9}`;

/** Any `name=`, with the quote before its value */
const ASSIGNED = new RegExp(
  String.raw`(?<![\w.-])([\w.-]{1,100}${IN_BRACKETS})=(?:\\?["'])?(?!\[(?:email \w{10}|[\w ]{1,30} removed)\])`,
  "g",
);
/** Its value ends before the next name, an escape, and a stack frame's position. */
const ITS_VALUE = new RegExp(
  String.raw`(?:[^\s"'&;,|\\):]|[,|](?![\w.-]{1,50}${IN_BRACKETS}=)|\\(?![nrt"'\\])|\)(?=\S)|:(?!\d{1,9}:\d{1,9}(?:\)|$)))+`,
  "my",
);
/** In text, "auth=timeout" and "unit_pass=12" aren't secrets, and "pwd=/app" is a folder. */
const COMMON = /(?:auth|session|bearer|otp|pin|pass|sid|pwd)$/;

/** What stands for something that was removed, also in an address that was encoded. */
export const MARKER =
  /(?:\[|%5B)(?:[\w -]|%20){1,60}(?: |%20|\+)removed(?:\]|%5D)|(?:\[|%5B)email(?: |%20|\+)[\da-f]{10}(?:\]|%5D)/i;

/**
 * A value that is the same for many people once it is stored: something was removed, or it is a
 * shortened IP address. An email address has a code of its own. DuckDB reads this pattern too.
 */
export const SHARED = / removed\]|^(?:\d{1,3}\.){3}0$|^[\da-f]{1,4}(?::[\da-f]{1,4}){0,2}::$/i;

/** `salt` makes the codes that stand for email addresses differ between installations. */
export function redactor(salt: string, { remove = [], keep = [], keepIps }: RedactOptions = {}) {
  const [removed, kept] = [plainSet(remove), plainSet(keep)];
  // The same address always gets the same code, so people can still be counted.
  const person = (address: string) =>
    `[email ${createHmac("sha256", salt).update(address.toLowerCase().replace("%40", "@")).digest("hex").slice(0, 10)}]`;

  function assigned(value: string): string {
    let [done, end, next] = ["", 0, 0];
    // A long text can have the same name very often.
    const known = new Map<string, ReturnType<typeof judge>>();
    for (const { 0: all, 1: name = "", index } of value.matchAll(ASSIGNED)) {
      if (index < next) continue;
      const found = known.get(name) ?? judge(name);
      known.set(name, found);
      const { isKept, isGone, isSecret, isCommon } = found;
      if (!isKept && !isGone && (!isSecret || isCommon)) continue;
      const from = (ITS_VALUE.lastIndex = index + all.length);
      if (!ITS_VALUE.test(value)) continue;
      next = ITS_VALUE.lastIndex;
      if (isKept) continue;
      done += `${value.slice(end, from)}[secret removed]`;
      end = next;
    }
    return done + value.slice(end);
  }

  function text(value: string): string {
    // Most strings are short names, which can't hold any of these.
    if (value.length < 13 && !/[@=:.-]/.test(value)) return value;
    let clean = value;
    for (const [name, pattern] of PATTERNS)
      clean = clean.replace(
        pattern,
        (_, before: unknown) => `${typeof before === "string" ? before : ""}[${name} removed]`,
      );
    clean = clean
      .replace(EMAIL, person)
      .replace(CARD, (number) => (isCard(number) ? "[card number removed]" : number));
    clean = assigned(clean);
    if (keepIps) return clean;
    return clean
      .replace(IPV4, "$1.0")
      .replace(IPV6, (address) => (isIPv6(address) ? network(address) : address));
  }

  /** The events of one request share their resource, which may be large. */
  const shared = new WeakMap<object, unknown>();

  /** Worked out once for a list, because its name can be long and it can have many items. */
  const judge = (name: string) => {
    const all = wordsOf(name);
    const words = all.length > 1 ? all.filter((one) => /\D/.test(one)) : all;
    const word = words.at(-1) as string;
    const parts = words.map(plain);
    // As without brackets: session[email] and token[limit] aren't secrets. Also pass[pass1].
    const last = words.length > 1 ? word.replace(/(?<=pass)\d{1,9}$/i, "") : word;
    const secrets = words.filter((one) => isSecret(one === word ? last : `${one}_x`));
    const whole = parts.join("");
    const [isJoint, isExact] = jointOf(all, all.map(plain));
    // What is set for the whole name counts more than what is set for a word in it, and with its
    // numbers even more.
    const exact = plain(decode(name));
    const isKept = kept.has(exact) || (kept.has(whole) && !removed.has(exact));
    const isGone = !isKept && [exact, whole, ...parts].some((part) => removed.has(part));
    const isFine =
      !(secrets.length ? isExact : isJoint) && secrets.every((one) => kept.has(plain(one)));
    return {
      name,
      word,
      isKept,
      isGone,
      isSecret: !isFine,
      isCommon:
        !isExact &&
        (!secrets.length || (secrets.every((one) => one === word) && COMMON.test(plain(last)))),
    };
  };

  function clean<T>(value: T, name = judge(""), depth = 0): T {
    if (depth !== 1 || typeof value !== "object" || value === null)
      return cleanOne(value, name, depth);
    const done = shared.get(value) ?? cleanOne(value, name, depth);
    shared.set(value, done as object);
    return done as T;
  }

  function cleanOne<T>(value: T, name: ReturnType<typeof judge>, depth: number): T {
    if (value === null || value === undefined || value === "" || name.isKept) return value;
    if (name.isGone || (name.isSecret && typeof value !== "boolean"))
      return `[${text(name.name.slice(0, 50))
        .replace(/[[\]]+/g, " ")
        .trim()} removed]` as T;
    if (typeof value === "number" && value > 1e12) {
      const printed = text(String(value));
      return (printed === String(value) ? value : printed) as T;
    }
    if (typeof value === "string") return text(value) as T;
    if (typeof value !== "object") return value;
    if (depth > MAX_DEPTH) return "[too deep]" as T;
    if (Array.isArray(value)) {
      const named = (item: unknown, pattern: RegExp) =>
        typeof item === "string" && pattern.test(decode(item)) ? judge(item) : name;
      // Headers and query strings also arrive as ["name", "value"].
      const [first, second] = value as unknown[];
      if (value.length === 2 && typeof first === "string") {
        const own = named(first, NAMED);
        // Also ["cvv", 123] and ["password", ["..."]], but not ["auth", 401] or ["pass", 12].
        const isSure =
          own.isGone ||
          /^(?:(?:(?:new|old|current)[_-]?)?passw(?:or)?d|passphrase|cv[vc]2?|ssn|(?:set-)?cookie)$/i.test(
            own.word,
          );
        const isPlain = typeof second === "number" || Array.isArray(second);
        if (typeof second === "string" || (isSure && isPlain))
          return [text(first), clean(second, own, depth + 1)] as T;
      }
      // So do command lines, "--password" and then its value, and Node's raw headers.
      const before = /^(?:[\w.]*-[\w.-]*|cookie|authorization)$/i;
      return value.map((item, index) =>
        clean(item, named(value[index - 1], before), depth + 1),
      ) as T;
    }
    // So do settings of containers, as {name, value}.
    const all = Object.entries(value) as [string, unknown][];
    const labels = all
      .filter(([key, item]) => /^(?:name|key)$/i.test(key) && typeof item === "string")
      .map(([, item]) => judge(item as string));
    const label =
      labels.find((one) => !one.isKept && (one.isSecret || one.isGone)) ??
      labels.find((one) => one.isKept);
    // Two names can look the same after this, such as addresses in one network.
    const seen = new Map<string, number>();
    const entries = all.map(([key, item]) => {
      const cleaned = text(key);
      const count = (seen.get(cleaned) ?? 0) + 1;
      seen.set(cleaned, count);
      return [
        count > 1 ? `${cleaned} (${count})` : cleaned,
        clean(item, label && /^value$/i.test(key) ? label : judge(key), depth + 1),
      ];
    });
    return Object.fromEntries(entries) as T;
  }
  return { text, clean };
}
