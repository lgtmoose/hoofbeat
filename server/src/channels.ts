// The services that take an alert as one JSON request: where to send it, what to say, and what
// their answer means. Written from each service's public documentation. Slack, email and the signed
// webhook are in alerts.ts.
import { cut, lines, type Channel, type Message } from "./alerts.ts";
import { isBroken } from "./rules.ts";

const TIMEOUT = 10_000;
/** Short enough for all of them. Pushover takes 1,024 characters, and Google Chat 4 KB. */
const MAX_TEXT = 1000;
const MAX_TITLE = 200;
/** The longest that a service is believed when it says when to come back. */
const MAX_WAIT = 3_600_000;

/** A refusal that says how long to leave the whole channel alone, in milliseconds. */
export class Refused extends Error {
  wait: number | undefined;
  /** Did the service itself say no? Without that, the request may have arrived. */
  isSure: boolean;
  constructor(reason: string, wait?: number, isSure = false) {
    super(reason);
    this.wait = wait;
    this.isSure = isSure;
  }
}

/** A message in the parts that the services need. All of its text comes from outside. */
interface Facts {
  icon: string;
  title: string;
  /** What is new, and how everything in the alert stands now. */
  text: string;
  now: string;
  url: string;
  /** Names the problem: the same in all of its messages, until it needs a new incident. */
  key: string;
  /** Incidents that must not stay open: those that `key` replaces, or the one of a test. */
  stale: string[];
  action: "open" | "acknowledge" | "close";
  isTest: boolean;
  /** Did something break, or is this a reminder? */
  urgent: boolean;
  /** What `ref` found in the answer to the first message. */
  thread: string | undefined;
}

/** The part of fetch() that is used here. */
export interface Init {
  method: "POST";
  headers: Record<string, string>;
  body: string;
  redirect: "manual";
  signal: AbortSignal;
}
export type Send = (url: string, init: Init) => Promise<Response>;

interface Request {
  url: string;
  body: object;
  headers?: Record<string, string>;
}

interface Service {
  name: string;
  /** What each variable must look like, and in words. One with a usual value can be left out. */
  settings: Record<string, [form: RegExp, words: string, usual?: string]>;
  /** The first request is the message. If a later one fails, all of them are sent again, which must
   * do no harm. */
  requests: (facts: Facts, ...settings: string[]) => Request[];
  /** Finds what later messages need to join the first one. */
  ref?: (answer: Answer, facts: Facts) => string | undefined;
  /** Does it keep an incident open until it is told that the problem is over? */
  closes?: boolean;
}

/** What is remembered of a problem at a service that `closes`. */
interface Incident {
  /** Every incident that may be open. The last one is in use, and the others must be closed. */
  keys: string[];
  /** Has somebody answered the one in use? */
  acknowledged: boolean;
}

/** The fields of the answers that are read. None of them is sure to be there. */
interface Answer {
  ok?: boolean;
  status?: unknown;
  result?: { message_id?: number };
  description?: unknown;
  message?: unknown;
  error?: unknown;
  errors?: unknown;
  retry_after?: unknown;
  parameters?: { retry_after?: unknown };
}

/** For chats that read markup: inside a code block without its signs, nothing is a link, a mention
 * or a format. */
const code = (text: string) => text.replaceAll("`", "ˋ").replaceAll("<", "‹");
const chat = (facts: Facts, link: string) =>
  `${facts.icon} \`${code(facts.title)}\`\n\`\`\`\n${code(facts.text)}\n\`\`\`${facts.url && `\n${link}`}`;

/** The same address with other parameters. A topic or thread in it is kept. */
function withParams(address: string, params: Record<string, string>): string {
  const url = new URL(address);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return url.href;
}

export const SERVICES: Service[] = [
  {
    name: "pagerduty",
    settings: {
      HOOFBEAT_PAGERDUTY_KEY: [/^[a-z\d]{32}$/i, "the 32 letters and digits of an integration key"],
      HOOFBEAT_PAGERDUTY_REGION: [/^(us|eu)$/, "us or eu", "us"],
    },
    closes: true,
    requests({ key, stale, action, title, now, url }, routing_key = "", region) {
      const event = { routing_key, dedup_key: key };
      const close = (dedup_key: string) => ({ routing_key, dedup_key, event_action: "resolve" });
      const open = {
        ...event,
        event_action: "trigger",
        client: "Hoofbeat",
        client_url: url || undefined,
        links: url ? [{ href: url, text: "Open or acknowledge in Hoofbeat" }] : undefined,
        payload: {
          summary: title,
          source: "Hoofbeat",
          severity: "error",
          custom_details: { details: now },
        },
      };
      const acknowledge = { ...event, event_action: "acknowledge" };
      const first = { open, acknowledge, close: close(key) }[action];
      return [first, ...stale.map(close)].map((body) => ({
        url: `https://events.${region === "eu" ? "eu." : ""}pagerduty.com/v2/enqueue`,
        body,
      }));
    },
  },
  {
    name: "teams",
    settings: {
      HOOFBEAT_TEAMS_URL: [
        /^https:\/\/(?![^/]*\.office\.com[:/])[^\s/@?#]+\/\S+$/i,
        "the https:// address of a Workflows webhook. The old ones at office.com are retired",
      ],
    },
    // Plain text runs: Teams reads Markdown and mentions only in other kinds of text.
    requests({ icon, title, text, url }, address = "") {
      const block = (line: string, weight = "Default") => ({
        type: "RichTextBlock",
        inlines: [{ type: "TextRun", text: line, weight }],
      });
      const shown = text.split("\n").filter((line) => line.trim());
      const card = {
        $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard",
        version: "1.2",
        body: [
          block(`${icon} ${title}`, "Bolder"),
          // Each line costs more than its text, and a card can be 28 KB.
          ...shown.slice(0, 50).map((line) => block(line)),
        ],
        actions: url ? [{ type: "Action.OpenUrl", title: "Open or acknowledge", url }] : [],
      };
      const contentType = "application/vnd.microsoft.card.adaptive";
      return [
        { url: address, body: { type: "message", attachments: [{ contentType, content: card }] } },
      ];
    },
  },
  {
    name: "discord",
    settings: {
      HOOFBEAT_DISCORD_URL: [
        /^https:\/\/((ptb|canary)\.)?discord(app)?\.com\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+(\?\S*)?$/,
        "the address of a webhook, such as https://discord.com/api/webhooks/1/x",
      ],
    },
    requests: (facts, address = "") => [
      {
        url: withParams(address, { wait: "true" }), // Without it, Discord doesn't say what it refused.
        body: { content: chat(facts, `<${facts.url}>`), allowed_mentions: { parse: [] } },
      },
    ],
  },
  {
    name: "google chat",
    settings: {
      HOOFBEAT_GOOGLE_CHAT_URL: [
        /^https:\/\/chat\.googleapis\.com\/v1\/spaces\/[\w-]+\/messages\?\S*token=\S+$/,
        "the whole address of a webhook, with its key and token",
      ],
    },
    requests: (facts, address = "") => [
      {
        url: withParams(address, { messageReplyOption: "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD" }),
        body: {
          text: chat(facts, `<${facts.url}|Open or acknowledge>`),
          thread: { threadKey: facts.key },
        },
      },
    ],
    ref: (_, { key }) => key,
  },
  {
    name: "telegram",
    settings: {
      HOOFBEAT_TELEGRAM_TOKEN: [/^\d+:[\w-]{30,}$/, "a bot's token, such as 123456:ABC-DEF"],
      HOOFBEAT_TELEGRAM_CHAT: [/^(-?\d+|@\w+)$/, "the number of a chat, or a channel's @name"],
    },
    // Marked by position, so no text can break the markup. Nothing in a code block is a mention.
    requests({ icon, title, text, url, thread }, token, chat_id) {
      const start = `${icon} `.length;
      const entities = [
        { type: "code", offset: start, length: title.length },
        { type: "pre", offset: start + title.length + 1, length: text.length },
      ];
      const reply = { message_id: Number(thread), allow_sending_without_reply: true };
      const body = {
        chat_id,
        text: `${icon} ${title}\n${text}\n${url}`,
        entities,
        link_preview_options: { is_disabled: true },
        reply_parameters: thread ? reply : undefined,
      };
      return [{ url: `https://api.telegram.org/bot${token}/sendMessage`, body }];
    },
    ref: ({ result }, { thread }) => thread ?? result?.message_id?.toString(),
  },
  {
    name: "ntfy",
    settings: {
      HOOFBEAT_NTFY_URL: [
        /^https?:\/\/[^\s/@?#]+\/[-\w]{1,64}$/,
        "the address of a topic, such as https://ntfy.sh/my-topic",
      ],
      HOOFBEAT_NTFY_TOKEN: [/^\w+$/, "an access token", ""],
    },
    requests({ icon, title, text, url, urgent }, address = "", token = "") {
      const { origin, pathname } = new URL(address);
      const body = {
        topic: pathname.slice(1),
        title: `${icon} ${title}`,
        message: text,
        priority: urgent ? 5 : 3,
        click: url || undefined,
      };
      return [
        { url: `${origin}/`, body, headers: token ? { authorization: `Bearer ${token}` } : {} },
      ];
    },
  },
  {
    name: "pushover",
    settings: {
      HOOFBEAT_PUSHOVER_TOKEN: [/^[a-z\d]{30}$/i, "the 30 letters and digits of an app's token"],
      HOOFBEAT_PUSHOVER_USER: [/^[a-z\d]{30}$/i, "the 30 letters and digits of a user or group"],
    },
    requests({ icon, title, text, url, urgent }, token, user) {
      const link = url ? { url, url_title: "Open or acknowledge" } : {};
      const priority = urgent ? 1 : 0;
      const body = { token, user, title: `${icon} ${title}`, message: text, priority, ...link };
      return [{ url: "https://api.pushover.net/1/messages.json", body }];
    },
  },
];

function actionOf({ event, jobs }: Message): Facts["action"] {
  if (event === "test") return "open";
  if (event === "recovered" || !jobs.some((job) => isBroken(job.status))) return "close";
  return event === "acknowledged" ? "acknowledge" : "open";
}

/** Names a problem. With the time, because the number of an alert comes again after a restore or
 * with an empty data folder. Without the path of the link, which has a key. */
const keyOf = ({ url, alert }: Message, opened: number) =>
  `${url ? new URL(url).host : "hoofbeat"}-alert-${alert}-${opened}`;

/** Every incident that may be open once `message` is sent. It is stored before that, so a lost
 * answer can't leave one behind. Nobody is called again about an acknowledged incident, so a new
 * one takes its place, with another key: a service may handle "close" and "open" in any order.
 * Somebody may also have answered in the service, so another broken job always gets a new one. */
function reserve(message: Message, thread: string | undefined, opened: number): string {
  const base = keyOf(message, opened);
  if (!thread) return JSON.stringify({ keys: [base], acknowledged: false } satisfies Incident);
  const { keys, acknowledged } = JSON.parse(thread) as Incident;
  const next = `${base}-${message.id}`;
  const isNew = acknowledged || (message.event === "updated" && message.urgent);
  // On another try it has its key already.
  if (!isNew || actionOf(message) !== "open" || keys.includes(next)) return thread;
  return JSON.stringify({ keys: [...keys, next], acknowledged: false } satisfies Incident);
}

/** Without line breaks and control characters, so nobody can add lines of their own. */
export const oneLine = (text: string) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();

function factsOf(message: Message, keys: string[], thread: string | undefined): Facts {
  const broken = message.jobs.some((job) => isBroken(job.status));
  const isTest = message.event === "test";
  const key = keys.at(-1) ?? "";
  const title = cut(oneLine(message.title), MAX_TITLE);
  // Each job has its share, so one long error can't hide the others.
  const say = (changes: Message["jobs"]) =>
    cut(
      lines(changes, MAX_TEXT)
        .replace(/(?!\n)\p{Cc}/gu, " ")
        .trim(),
      MAX_TEXT,
    ) || title;
  return {
    icon: broken ? "🔴" : "✅",
    title,
    text: say(message.changes),
    now: say(message.jobs),
    url: message.url,
    key,
    stale: isTest ? [key] : keys.slice(0, -1),
    action: actionOf(message),
    isTest,
    urgent: !!message.urgent && broken,
    thread,
  };
}

/** Sends JSON. An error says what went wrong without the address, which may be secret. */
export async function ask(
  fetch: Send,
  url: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", ...headers },
      body,
      // A signed request must not be passed on to wherever the receiver points.
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (error) {
    const { name, cause } = error as { name?: string; cause?: { code?: string } };
    if (name === "TimeoutError") throw new Refused(`it didn't answer in ${TIMEOUT / 1000} seconds`);
    throw new Refused(`it can't be reached (${cause?.code ?? "no connection"})`);
  }
}

/** Sends one request. An error has the reason that the service gave, without `secrets`. */
async function call({ url, body, headers }: Request, secrets: string[], fetch: Send) {
  const response = await ask(fetch, url, JSON.stringify(body), headers);
  // Once it said yes, an answer that can't be read is no reason to send the message again.
  const answer = ((await response.json().catch(() => undefined)) ?? {}) as Answer;
  if (response.ok && answer.ok !== false && answer.status !== 0) return answer;
  const { error, errors } = answer;
  const inner = (error as { message?: unknown } | undefined)?.message;
  const said = [answer.description, answer.message, inner, error, errors]
    .flat()
    .filter((one) => typeof one === "string")
    .join(", ");
  const safe = secrets.reduce((text, secret) => text.replaceAll(secret, "…"), said);
  const reason = safe.trim().replace(/\.$/, "").slice(0, 200);
  const after = Number(
    response.headers.get("retry-after") ?? answer.retry_after ?? answer.parameters?.retry_after,
  );
  const wait = after > 0 ? Math.min(after * 1000, MAX_WAIT) : undefined;
  const limited = response.status === 429 ? 10_000 : undefined;
  throw new Refused(
    `it answered ${response.status}${reason && `: ${reason.toWellFormed()}`}`,
    wait ?? limited,
    response.status < 500,
  );
}

/** The services that are set up. Tests use `via` to send their requests somewhere else. */
export function servicesFrom(
  env: Record<string, string | undefined>,
  via = (url: string) => url,
  fetch: Send = globalThis.fetch,
): Channel[] {
  return SERVICES.flatMap(({ name, settings, requests, ref, closes }) => {
    const names = Object.keys(settings);
    const given = names.map((variable) => env[variable]?.trim() ?? "");
    if (!given.some(Boolean)) return [];
    const missing = names.filter((one, at) => !given[at] && settings[one]?.[2] === undefined);
    if (missing.length) throw new Error(`Alerts are half set up. Also set ${missing.join(", ")}.`);
    const values = Object.entries(settings).map(([variable, [form, words, usual = ""]], at) => {
      const value = given[at] || usual;
      const isRight = form.test(value) && (!value.includes("://") || URL.canParse(value));
      // The value isn't shown: it is a secret, and this ends up in a log.
      if (given[at] && !isRight) throw new Error(`${variable} is wrong. It must be ${words}.`);
      return value;
    });
    // In parts, because an answer may repeat only one, or write an address in another way.
    const secrets = values.flatMap(
      (value) => value.replace(/%\w\w/g, " ").match(/[\w-]{8,}/g) ?? [],
    );
    const send = (request: Request) => call({ ...request, url: via(request.url) }, secrets, fetch);
    const channel: Channel = {
      name,
      ...(closes && { reserve }),
      async send(message, thread, opened) {
        const saved = closes ? (thread ?? reserve(message, thread, opened)) : undefined;
        const incident = saved ? (JSON.parse(saved) as Incident) : undefined;
        const keys = incident?.keys ?? [thread ?? keyOf(message, opened)];
        const facts = factsOf(message, keys, thread);
        const [first, ...rest] = requests(facts, ...values) as [Request, ...Request[]];
        let lost: Error | undefined;
        const answer = await send(first).catch((error: Error): Answer => {
          if (!facts.isTest || (error as Refused).isSure) throw error;
          // A test isn't tried again, but it may have arrived, so it is closed all the same.
          lost = error;
          return {};
        });
        for (const request of rest)
          for (let tries = 1; ; tries++)
            try {
              await send(request);
              break;
            } catch (error) {
              if (!facts.isTest) throw error;
              if (tries === 3)
                throw new Error(
                  `a test incident may still be open there, so look and resolve it by hand: ${(error as Error).message}`,
                  { cause: error },
                );
              await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        if (lost) throw lost;
        if (!incident) return ref?.(answer, facts);
        if (facts.action === "close") return "";
        const acknowledged = incident.acknowledged || facts.action === "acknowledge";
        return JSON.stringify({ keys: [facts.key], acknowledged } satisfies Incident);
      },
    };
    return [channel];
  });
}
