// Each service is a real local HTTP server that answers as its documentation says. None of this
// was tried against the real services.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, channelsFrom } from "../src/alerts.ts";
import { Store } from "../src/store.ts";

const SECOND = 1000;
const HOUR = 3_600_000;
const LINK = "https://hoof.example.com/alerts/1?key=abc";

const SECRET = "s3cretS3cretS3cretS3cretS3cret"; // 30 characters, as Pushover wants.
const DISCORD = `https://discord.com/api/webhooks/123456789012/${SECRET}`;
const GOOGLE = `https://chat.googleapis.com/v1/spaces/AAA/messages?key=${SECRET}&token=${SECRET}`;
const TEAMS = `https://prod-1.westus.logic.azure.com/workflows/${SECRET}/run?sp=%2Ft&sig=${SECRET}`;
const ENV: Record<string, Record<string, string>> = {
  pagerduty: { HOOFBEAT_PAGERDUTY_KEY: `${SECRET}xx` },
  teams: { HOOFBEAT_TEAMS_URL: TEAMS },
  discord: { HOOFBEAT_DISCORD_URL: DISCORD },
  "google chat": { HOOFBEAT_GOOGLE_CHAT_URL: GOOGLE },
  telegram: { HOOFBEAT_TELEGRAM_TOKEN: `12345:${SECRET}`, HOOFBEAT_TELEGRAM_CHAT: "-100" },
  ntfy: { HOOFBEAT_NTFY_URL: `https://ntfy.sh/${SECRET}`, HOOFBEAT_NTFY_TOKEN: SECRET },
  pushover: { HOOFBEAT_PUSHOVER_TOKEN: SECRET, HOOFBEAT_PUSHOVER_USER: SECRET },
};
const ALL = Object.assign({}, ...Object.values(ENV)) as Record<string, string>;

interface Received {
  method: string;
  /** The address that the real service would have been asked at. */
  url: string;
  headers: IncomingHttpHeaders;
  // oxlint-disable-next-line typescript/no-explicit-any
  body: any;
}
type Answer = [status: number, body: unknown, headers?: Record<string, string>];

/** What each service says when all is well, from its documentation. */
function usual(url: string, count: number): Answer {
  if (url.includes("pagerduty")) return [202, { status: "success", message: "Event processed" }];
  if (url.includes("azure")) return [202, ""];
  if (url.includes("discord")) return [200, { id: `${900 + count}`, content: "" }];
  if (url.includes("googleapis")) return [200, { name: "spaces/A/messages/B" }];
  if (url.includes("telegram")) return [200, { ok: true, result: { message_id: 70 + count } }];
  if (url.includes("ntfy")) return [200, { id: "x", event: "message" }];
  return [200, { status: 1, request: "x" }];
}

async function setup(
  t: TestContext,
  env: Record<string, string>,
  answer: (url: string, count: number, request: Received) => Answer | Promise<Answer> = usual,
) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    const reply = async () => {
      const url = decodeURIComponent(request.url?.slice(1) ?? "");
      const { method = "", headers } = request;
      const one = { method, url, headers, body: JSON.parse(text || "{}") };
      received.push(one);
      const [status, body, more] = await answer(url, received.length, one);
      const out = typeof body === "string" ? body : JSON.stringify(body);
      response.writeHead(status, { connection: "close", ...more }).end(out);
    };
    request.on("end", () => void reply());
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const channels = channelsFrom(env, (url) => `${origin}/${encodeURIComponent(url)}`);
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  const alerts = new Alerts(store, channels, {
    link: (id) => LINK.replace("/1?", `/${id}?`),
    remindMs: 4 * HOUR,
  });
  await store.write(() => store.addProject("test"));
  t.after(async () => {
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  let now = Date.now();
  const step = async (pings: Record<string, "ok" | "fail">, wait = SECOND, message = "boom") => {
    await store.write(() => {
      for (const [job, state] of Object.entries(pings))
        store.ping(1, { job, env: "production", state, message }, now);
    });
    await store.write(() => alerts.group(now));
    await alerts.deliver(now);
    now += wait;
  };
  const acknowledge = () => store.write(() => alerts.acknowledge(1, "Sam", undefined, now));
  /** What arrived since the last call. */
  const take = () => received.splice(0);
  return { store, alerts, step, acknowledge, take, received, now: () => now };
}

const env = (...names: string[]) =>
  Object.assign({}, ...names.map((name) => ENV[name])) as Record<string, string>;

/** Opens an alert, reminds, answers, breaks one more job, and recovers. */
async function wholeLife({ step, acknowledge }: Awaited<ReturnType<typeof setup>>) {
  await step({ a: "fail" }, 4 * HOUR);
  await step({});
  await acknowledge();
  await step({});
  await step({ a: "ok" });
  await step({});
}

test("PagerDuty: one incident is opened, acknowledged and resolved", async (t) => {
  const kit = await setup(t, env("pagerduty"));
  await wholeLife(kit);
  const sent = kit.take();
  assert.deepEqual(
    sent.map(({ body }) => body.event_action),
    ["trigger", "trigger", "acknowledge", "resolve"],
  );
  const key = sent[0]?.body.dedup_key;
  assert.match(key, /^hoof\.example\.com-alert-1-\d{13}$/);
  for (const { url, body } of sent) {
    assert.equal(url, "https://events.pagerduty.com/v2/enqueue");
    assert.equal(body.dedup_key, key);
    assert.equal(body.routing_key, `${SECRET}xx`);
  }
  const { payload, links, client_url } = sent[0]?.body ?? {};
  assert.equal(payload.summary, "a is failing");
  assert.match(payload.custom_details.details, /boom/);
  assert.deepEqual([payload.source, payload.severity], ["Hoofbeat", "error"]);
  assert.deepEqual([links[0].href, client_url], [LINK, LINK]);
  // The next problem is an incident of its own.
  await kit.step({ a: "fail" });
  assert.match(kit.take()[0]?.body.dedup_key, /-alert-2-\d{13}$/);
});

test("PagerDuty: an account in the EU has its own address", async (t) => {
  const kit = await setup(t, { ...env("pagerduty"), HOOFBEAT_PAGERDUTY_REGION: "eu" });
  await kit.step({ a: "fail" });
  assert.equal(kit.take()[0]?.url, "https://events.eu.pagerduty.com/v2/enqueue");
});

/** The incidents that are open, and whether they were acknowledged, as PagerDuty keeps them. Each
 * new one calls somebody. */
function incidents(sent: Received[]) {
  const open = new Map<string, string>();
  let calls = 0;
  for (const { body } of sent) {
    const { dedup_key: key, event_action: action } = body;
    if (action === "trigger" && !open.has(key)) {
      open.set(key, "open");
      calls++;
    }
    if (action === "acknowledge" && open.has(key)) open.set(key, "acknowledged");
    if (action === "resolve") open.delete(key);
  }
  return { open: [...open.values()], calls };
}

test("PagerDuty: people are called again when Hoofbeat needs a new answer", async (t) => {
  const kit = await setup(t, env("pagerduty"));
  const { step, store, alerts, now } = kit;
  const all: Received[] = [];
  const check = (open: string[], calls: number) => {
    all.push(...kit.take());
    assert.deepEqual(incidents(all), { open, calls });
  };
  await step({ a: "fail" });
  await store.write(() => alerts.acknowledge(1, "Sam", 1, now()));
  await step({}, HOUR);
  check(["acknowledged"], 1);
  await step({}); // The snooze is over.
  check(["open"], 2);
  await step({}, 4 * HOUR);
  await step({}); // A reminder that nobody answered is about the same incident.
  check(["open"], 2);

  await kit.acknowledge();
  await step({});
  check(["acknowledged"], 2);
  await step({ a: "ok", b: "fail" }); // Too late to join, so this is an alert of its own.
  check(["open"], 3);
  await step({ c: "fail" }); // One more problem, so one more call.
  await store.write(() => alerts.acknowledge(2, "Sam", undefined, now()));
  await step({});
  check(["acknowledged"], 4);
  await step({ b: "ok" }); // Part of it is over, and Sam is still on it.
  check(["acknowledged"], 4);
  await step({ d: "fail" }); // Another job joins the acknowledged alert.
  check(["open"], 5);
  await step({ c: "ok", d: "ok" });
  check([], 5);
});

test("an incident is closed when its job is deleted and the answer was lost", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let lost = true;
  const kit = await setup(t, env("pagerduty", "ntfy"), (url, count) =>
    lost ? [500, ""] : usual(url, count),
  );
  const { step, store, alerts, now } = kit;
  const remove = (alert: number) =>
    store.write(() => {
      store.run("DELETE FROM changes");
      store.run("UPDATE alerts SET closed = ? WHERE id = ?", now(), alert);
    });
  const all: Received[] = [];
  const left = () => {
    all.push(...kit.take());
    return incidents(all.filter(({ url }) => !url.includes("ntfy"))).open;
  };
  await step({ a: "fail" }, HOUR);
  assert.deepEqual(left(), ["open"]);
  await remove(1);
  lost = false;
  await step({}, HOUR);
  await step({}, HOUR);
  assert.deepEqual(left(), []);
  // The page says that it was closed, and not that the first message was sent.
  assert.deepEqual(new Set(alerts.deliveries(1).map(({ event }) => event)), new Set(["recovered"]));

  // The same when the lost answer was about the incident that replaced an acknowledged one.
  await step({ b: "fail" });
  await store.write(() => alerts.acknowledge(2, "Sam", 1, now()));
  await step({}, HOUR);
  assert.deepEqual(left(), ["acknowledged"]);
  lost = true;
  await step({}, HOUR);
  await remove(2);
  lost = false;
  await step({}, HOUR);
  await step({}, HOUR);
  assert.deepEqual(left(), []);
});

test("the first alert of a new data folder doesn't join an old incident or thread", async (t) => {
  const keys: string[] = [];
  for (let folder = 0; folder < 2; folder++) {
    const kit = await setup(t, env("pagerduty", "google chat"));
    await kit.step({ a: "fail" });
    for (const { body } of kit.take()) keys.push(body.dedup_key ?? body.thread.threadKey);
  }
  assert.equal(new Set(keys).size, 2);
});

test("an incident ends with its alert, even when there is no message about that", async (t) => {
  const kit = await setup(t, env("pagerduty", "ntfy"));
  const { store, step, take, now } = kit;
  const actions = () =>
    take().map(
      ({ body }) =>
        `${body.event_action ?? "ntfy"} ${/alert-(\d+)/.exec(body.dedup_key)?.[1] ?? ""}`,
    );
  const event = { kind: "error" as const, env: "production", type: "TypeError", message: "x" };
  await store.write(() => store.addEvents(1, [{ ...event, time: now() }]));
  await step({});
  assert.deepEqual(actions().toSorted(), ["ntfy ", "trigger 1"]);
  await store.write(() => store.resolve(1, "fixed", "Sam", now()));
  await step({});
  await step({});
  assert.deepEqual(actions(), ["resolve 1"]);

  await step({ a: "fail" });
  assert.deepEqual(actions().toSorted(), ["ntfy ", "trigger 2"]);
  // As if its job was deleted.
  await store.write(() => {
    store.run("DELETE FROM changes");
    store.run("UPDATE alerts SET closed = ? WHERE id = 2", now());
  });
  await step({});
  await step({});
  assert.deepEqual(actions(), ["resolve 2"]);
});

test("chats: one thread for each problem", async (t) => {
  const kit = await setup(t, env("discord", "google chat", "telegram"));
  await kit.step({ a: "fail" });
  const first = kit.take();
  await kit.step({ a: "ok" });
  const later = kit.take();
  const of = (sent: Received[], host: string) => sent.filter(({ url }) => url.includes(host));

  assert.equal(of(first, "discord")[0]?.url, `${DISCORD}?wait=true`);
  // A webhook can't reply, so what is new is a message of its own, and the first one is left alone.
  assert.deepEqual(
    of(later, "discord").map(({ method, url }) => [method, url]),
    [["POST", `${DISCORD}?wait=true`]],
  );
  assert.match(of(later, "discord")[0]?.body.content, /^✅ `a recovered`/);
  assert.deepEqual(of(later, "discord")[0]?.body.allowed_mentions, { parse: [] });

  const google = [...of(first, "googleapis"), ...of(later, "googleapis")];
  assert.deepEqual(
    google.map(({ body }) => body.thread.threadKey.replace(/\d{13}$/, "<time>")),
    ["hoof.example.com-alert-1-<time>", "hoof.example.com-alert-1-<time>"],
  );
  assert.equal(new Set(google.map(({ body }) => body.thread.threadKey)).size, 1);
  const option = "&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
  assert.ok(google.every(({ url }) => url === GOOGLE + option));

  assert.equal(of(first, "telegram")[0]?.body.reply_parameters, undefined);
  const [answer] = of(later, "telegram");
  assert.match(String(answer?.body.reply_parameters.message_id), /^7\d$/);
  assert.equal(answer?.body.reply_parameters.allow_sending_without_reply, true);
});

test("Discord: a thread that is part of the address is kept", async (t) => {
  const kit = await setup(t, { HOOFBEAT_DISCORD_URL: `${DISCORD}?thread_id=5` });
  await kit.step({ a: "fail" });
  await kit.step({ a: "ok" });
  assert.deepEqual(
    kit.take().map(({ url }) => url.slice(DISCORD.length)),
    ["?thread_id=5&wait=true", "?thread_id=5&wait=true"],
  );
});

test("a hostile job or error can't mention people, add a link or break the markup", async (t) => {
  const kit = await setup(t, ALL);
  const evil =
    "``` @everyone <@1> <users/all> <https://evil.example|Open> [x](https://evil.example) </pre>*_ <at>all</at>\u0000\uD800";
  await kit.step({ "`@here` <users/all> <at>x</at>": "fail" }, SECOND, evil);
  const sent = kit.take();
  assert.equal(sent.length, 7);
  const find = (host: string) => sent.find(({ url }) => url.includes(host))?.body;
  for (const { body } of sent) assert.ok(!/\\u0000|\\ud800/i.test(JSON.stringify(body)));

  // In chats that read markup, everything from outside is in one code block that it can't leave.
  for (const [text, link] of [
    [find("discord").content, `<${LINK}>`],
    [find("googleapis").text, `<${LINK}|Open or acknowledge>`],
  ]) {
    assert.match(text, /^🔴 `[^`<]+`\n```\n[^`<]+\n```\n<[^<]+>$/);
    assert.ok(text.endsWith(link));
  }
  assert.deepEqual(find("discord").allowed_mentions, { parse: [] });

  const { text, entities, parse_mode, link_preview_options } = find("telegram");
  assert.equal(parse_mode, undefined);
  assert.equal(link_preview_options.is_disabled, true);
  // Without the blocks, only our own words are left.
  const [title, block] = entities as { type: string; offset: number; length: number }[];
  assert.deepEqual([title?.type, block?.type], ["code", "pre"]);
  const end = (block?.offset ?? 0) + (block?.length ?? 0);
  assert.equal(text.slice(0, title?.offset), "🔴 ");
  assert.equal(text.slice((title?.offset ?? 0) + (title?.length ?? 0), block?.offset), "\n");
  assert.equal(text.slice(end), `\n${LINK}`);

  const card = find("azure").attachments[0].content;
  assert.ok(
    card.body.every(
      (part: { type: string; inlines: { type: string }[] }) =>
        part.type === "RichTextBlock" && part.inlines.every(({ type }) => type === "TextRun"),
    ),
  );
  assert.deepEqual([card.actions[0].url, card.msteams], [LINK, undefined]);
  assert.equal(find("pushover").html, undefined);
});

test("long texts stay inside every limit", async (t) => {
  const kit = await setup(t, ALL);
  const many = Object.fromEntries(
    Array.from({ length: 30 }, (_, n) => [`${n}${"語".repeat(300)}`, "fail"]),
  ) as Record<string, "fail">;
  await kit.step(many, SECOND, "🐎<`\n".repeat(2000));
  await kit.step({ ["x".repeat(900)]: "fail" });
  const sent = kit.take();
  const bytes = (text: string) => Buffer.byteLength(text);
  for (const { url, body } of sent) {
    if (body.payload) assert.ok(body.payload.summary.length <= 1024);
    if (url.includes("azure")) assert.ok(bytes(JSON.stringify(body)) <= 28_000);
    if (url.includes("discord")) assert.ok(body.content.length <= 2000);
    if (url.includes("googleapis")) assert.ok(bytes(body.text) <= 4000);
    if (url.includes("telegram")) assert.ok(body.text.length <= 4096);
    if (url.includes("ntfy")) assert.ok(bytes(body.message) <= 4096 && bytes(body.title) <= 1000);
    if (url.includes("pushover"))
      assert.ok(body.message.length <= 1024 && body.title.length <= 250 && body.url.length <= 512);
  }
  // Two for each, and PagerDuty's first incident is closed.
  assert.equal(sent.length, 15);
});

test("one long error doesn't hide the other jobs", async (t) => {
  const kit = await setup(t, ALL);
  await kit.step({ first: "fail" }, SECOND, "x".repeat(5000));
  kit.take();
  await kit.step({ long: "fail" }, 0, "y".repeat(5000));
  await kit.step({ second: "fail", third: "fail" }, SECOND, "z".repeat(5000));
  const sent = kit.take().filter(({ body }) => JSON.stringify(body).includes("third"));
  assert.equal(sent.length, 7);
  for (const { url, body } of sent) {
    const text = JSON.stringify(body);
    assert.match(text, /second: .*zzz.*third: .*zzz/, url);
    if (url.includes("pagerduty")) assert.match(text, /first: .*xxx.*long: .*yyy.*second: /);
  }
});

test("a cut never leaves half of a character, which a service could refuse", async (t) => {
  const kit = await setup(t, env("ntfy"));
  for (const start of ["a", "aa"])
    await kit.step({ [start + "🐎".repeat(200)]: "fail" }, HOUR, "🐎".repeat(2000));
  const sent = kit.take();
  assert.equal(sent.length, 2);
  for (const { body } of sent) assert.ok(body.title.isWellFormed() && body.message.isWellFormed());
});

test("ntfy and Pushover: urgent when something breaks, and normal when it recovers", async (t) => {
  const kit = await setup(t, env("ntfy", "pushover"));
  await wholeLife(kit);
  const sent = kit.take();
  const priorities = (host: string) =>
    sent.filter(({ url }) => url.includes(host)).map(({ body }) => body.priority);
  assert.deepEqual(priorities("ntfy"), [5, 5, 3, 3]);
  assert.deepEqual(priorities("pushover"), [1, 1, 0, 0]);
  const ntfy = sent.find(({ url }) => url === "https://ntfy.sh/");
  assert.equal(ntfy?.headers.authorization, `Bearer ${SECRET}`);
  assert.equal(ntfy?.body.topic, SECRET);
  assert.equal(ntfy?.body.click, LINK);
});

test("a channel that asks for a pause gets one, and holds up no other", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let limited = true;
  const kit = await setup(t, env("discord", "telegram", "ntfy"), (url, count) => {
    if (!limited || url.includes("ntfy")) return usual(url, count);
    if (url.includes("discord")) return [429, { message: "x" }, { "retry-after": "1500" }];
    return [429, { ok: false, description: "Too Many", parameters: { retry_after: 1200 } }];
  });
  await kit.step({ a: "fail" }, 400 * SECOND);
  await kit.step({ b: "fail" }, 810 * SECOND); // A second alert, which waits as well.
  const hosts = () =>
    kit
      .take()
      .map(({ url }) => new URL(url).host)
      .toSorted();
  assert.deepEqual(hosts(), ["api.telegram.org", "discord.com", "ntfy.sh", "ntfy.sh"]);
  limited = false;
  await kit.step({}, 310 * SECOND); // After 1,200 seconds.
  assert.deepEqual(hosts(), ["api.telegram.org", "api.telegram.org"]);
  await kit.step({});
  assert.deepEqual(hosts(), ["discord.com", "discord.com"]);
});

test("a channel that doesn't answer holds up no other", async (t) => {
  let answerAll = () => {};
  const stuck = new Promise<void>((resolve) => (answerAll = resolve));
  const kit = await setup(t, env("pagerduty", "ntfy"), async (url, count) => {
    if (url.includes("pagerduty")) await stuck;
    return usual(url, count);
  });
  const slow = kit.step({ a: "fail" });
  while (!kit.alerts.deliveries(1).some(({ done }) => done))
    await new Promise((resolve) => setTimeout(resolve, 10));
  await kit.store.write(() => {
    kit.store.ping(1, { job: "a", env: "production", state: "ok" }, kit.now());
    kit.alerts.group(kit.now());
  });
  await kit.alerts.deliver(kit.now());
  const done = kit.alerts.deliveries(1).filter((one) => one.done);
  assert.deepEqual(
    done.map(({ channel, event }) => [channel, event]),
    [
      ["ntfy", "opened"],
      ["ntfy", "recovered"],
    ],
  );
  answerAll();
  await slow;
});

test("secrets are in no error, log or stored answer", async (t) => {
  const logged: unknown[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => logged.push(...parts));
  // A service that repeats everything it was sent, in each of the places where errors are found.
  const kit = await setup(t, ALL, (url, _, { headers, body }) => {
    const all = JSON.stringify([headers.authorization, body]);
    const errors = [`x${all}`, decodeURIComponent(url)];
    return [400, { description: url, message: all, error: { message: url }, errors }];
  });
  await kit.step({ a: "fail" });
  const answers = await kit.alerts.test();
  const stored = kit.alerts.deliveries(1);
  assert.equal(stored.length, 7);
  assert.ok(stored.every(({ error }) => error?.startsWith("it answered 400: ")));
  assert.equal(Object.keys(answers).length, 7);

  // And nobody at the address at all.
  const nowhere = channelsFrom(ALL, (url) => `http://127.0.0.1:1/${url}`);
  kit.alerts.channels = nowhere;
  const unreachable = await kit.alerts.test();
  assert.ok(Object.values(unreachable).every((one) => /can't be reached \(\w+/.test(one)));

  const shown = logged.map((one) =>
    one instanceof Error ? `${one.stack} ${String(one.cause)}` : one,
  );
  assert.equal(shown.length, 14);
  assert.ok(!JSON.stringify([shown, answers, stored, unreachable]).includes(SECRET));
});

test("the reason of a refusal is shown, also when the status says that all is well", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const answers: Record<string, Answer> = {
    pagerduty: [400, { status: "invalid event", message: "Event is invalid", errors: ["No key"] }],
    telegram: [200, { ok: false, description: "Bad Request: chat not found" }],
    pushover: [200, { status: 0, errors: ["user is invalid"] }],
    discord: [404, { message: "Unknown Webhook", code: 10015 }],
    azure: [302, "", { location: "https://example.com" }],
    googleapis: [403, { error: { code: 403, message: "No access." } }],
  };
  const kit = await setup(t, ALL, (url, count) => {
    const host = Object.keys(answers).find((one) => url.includes(one));
    return (host && answers[host]) || usual(url, count);
  });
  assert.deepEqual(await kit.alerts.test(), {
    pagerduty: "Error: it answered 400: Event is invalid, No key",
    teams: "Error: it answered 302",
    discord: "Error: it answered 404: Unknown Webhook",
    "google chat": "Error: it answered 403: No access",
    telegram: "Error: it answered 200: Bad Request: chat not found",
    ntfy: "sent",
    pushover: "Error: it answered 200: user is invalid",
  });
});

test("the test alert reaches every channel, and leaves no incident open", async (t) => {
  const kit = await setup(t, ALL);
  const answers = await kit.alerts.test();
  assert.deepEqual(new Set(Object.values(answers)), new Set(["sent"]));
  const sent = kit.take();
  const pager = sent.filter(({ url }) => url.includes("pagerduty")).map(({ body }) => body);
  assert.deepEqual(
    pager.map(({ event_action }) => event_action),
    ["trigger", "resolve"],
  );
  assert.equal(pager[0].dedup_key, pager[1].dedup_key);
});

test("an incident whose answer was lost is closed, though its reason to open is gone", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let lost = false;
  const kit = await setup(t, env("pagerduty"), (url, count) =>
    lost ? [500, ""] : usual(url, count),
  );
  const { step, store } = kit;
  await step({ b: "fail", c: "fail" });
  await kit.acknowledge();
  await step({});
  lost = true;
  await step({ d: "fail" }, HOUR);
  await store.write(() => {
    store.run("DELETE FROM changes WHERE job = (SELECT id FROM jobs WHERE name = 'd')");
    store.run("DELETE FROM jobs WHERE name = 'd'");
  });
  lost = false;
  await step({});
  const all = kit.take();
  assert.deepEqual(incidents(all).open, ["open"]);
  await step({ b: "ok", c: "ok" });
  assert.deepEqual(incidents([...all, ...kit.take()]).open, []);
});

test("an incident that was opened on a full disk is closed when its job is deleted", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const kit = await setup(t, env("pagerduty"));
  const { step, store, alerts, now } = kit;
  await store.write(() => {
    store.ping(1, { job: "a", env: "production", state: "fail" }, now());
    alerts.group(now());
  });
  // The disk is full as soon as the service has its first request.
  const write = store.write.bind(store);
  const full = t.mock.method(store, "write", (work: () => unknown) =>
    kit.received.length ? Promise.reject(new Error("disk is full")) : write(work),
  );
  await alerts.deliver(now());
  full.mock.restore();
  assert.deepEqual(incidents(kit.received).open, ["open"]);
  await store.write(() => {
    store.run("DELETE FROM changes");
    store.run("UPDATE alerts SET closed = ?", now());
  });
  await step({}, 2 * 60 * SECOND);
  await step({}, 2 * 60 * SECOND);
  await step({});
  assert.deepEqual(incidents(kit.received).open, []);
  assert.equal(kit.received.length, 2);
});

test("on a full disk people are still called, and the incident is closed later", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const kit = await setup(t, env("pagerduty", "ntfy"));
  const { step, store, alerts, now } = kit;
  const actions = () => kit.take().map(({ body }) => String(body.event_action ?? "ntfy"));
  const fill = () =>
    t.mock.method(store, "write", () => Promise.reject(new Error("disk is full"))).mock;
  /** Queues what is new, and then has no room to say what was sent. */
  const queue = async (pings: Record<string, "ok" | "fail">) => {
    await store.write(() => {
      for (const [job, state] of Object.entries(pings))
        store.ping(1, { job, env: "production", state }, now());
      alerts.group(now());
    });
    const full = fill();
    await alerts.deliver(now());
    return full;
  };
  const threads = () => store.rows("SELECT ref FROM threads WHERE channel = 'pagerduty'");

  let full = await queue({ a: "fail" });
  assert.deepEqual(actions().toSorted(), ["ntfy", "trigger"]);
  await alerts.deliver(now() + 2 * 60 * SECOND);
  assert.deepEqual(actions(), []);
  full.restore();
  assert.equal(threads().length, 0);
  await alerts.deliver(now() + 4 * 60 * SECOND);
  assert.equal(threads().length, 1);
  assert.deepEqual(actions(), []);
  await step({ a: "ok" });
  assert.deepEqual(actions().toSorted(), ["ntfy", "resolve"]);
  assert.equal(threads().length, 0);

  // The same when the message was never stored, and its job is gone when there is room again.
  full = await queue({ b: "fail" });
  assert.deepEqual(actions().toSorted(), ["ntfy", "trigger"]);
  full.restore();
  await store.write(() => {
    store.run("DELETE FROM changes");
    store.run("UPDATE alerts SET closed = ?", now());
  });
  await step({}, 2 * 60 * SECOND);
  await step({}, 2 * 60 * SECOND);
  await step({});
  await step({});
  assert.deepEqual(actions(), ["resolve"]);
});

test("on a full disk an incident is closed too when the answer was lost", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let lost = true;
  const kit = await setup(t, env("pagerduty"), (url, count) =>
    lost ? [500, ""] : usual(url, count),
  );
  const { step, store, alerts, now } = kit;
  await store.write(() => {
    store.ping(1, { job: "a", env: "production", state: "fail" }, now());
    alerts.group(now());
  });
  const full = t.mock.method(store, "write", () => Promise.reject(new Error("disk is full")));
  await alerts.deliver(now());
  full.mock.restore();
  assert.deepEqual(incidents(kit.received).open, ["open"]);
  lost = false;
  await store.write(() => {
    store.run("DELETE FROM changes");
    store.run("UPDATE alerts SET closed = ?", now());
  });
  for (let round = 0; round < 4; round++) await step({}, 2 * 60 * SECOND);
  assert.deepEqual(
    kit.take().map(({ body }) => body.event_action),
    ["trigger", "resolve"],
  );
});

test("PagerDuty: nobody is called about a problem that was over in the meantime", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let answer: Answer | undefined = [429, {}, { "retry-after": "1200" }];
  const kit = await setup(
    t,
    env("pagerduty", "ntfy"),
    (url, count) => (url.includes("pagerduty") && answer) || usual(url, count),
  );
  const { step, store, alerts, now } = kit;
  const actions = () =>
    kit
      .take()
      .map(
        ({ body }) =>
          `${body.event_action ?? "ntfy"} ${/alert-(\d+)/.exec(body.dedup_key)?.[1] ?? ""}`,
      )
      .toSorted();
  // During the pause one alert is opened and closed, and another one is also updated.
  await step({ a: "fail" }, 400 * SECOND);
  await step({ a: "ok" });
  await step({ b: "fail" });
  await step({ c: "fail" });
  await step({ b: "ok", c: "ok" });
  assert.deepEqual(actions(), [...Array<string>(5).fill("ntfy "), "trigger 1"]);
  answer = undefined;
  await step({}, 1300 * SECOND);
  for (let round = 0; round < 4; round++) await step({});
  assert.deepEqual(actions(), ["resolve 1", "resolve 2"]);
  // The page doesn't say that PagerDuty was told about them.
  const told = [1, 2].flatMap((alert) => alerts.deliveries(alert));
  assert.deepEqual(
    told.filter(({ channel }) => channel === "pagerduty").map(({ event, done }) => [event, !!done]),
    [
      ["recovered", true],
      ["recovered", true],
    ],
  );

  // An error that was marked as fixed while PagerDuty was down, after its answer was lost.
  answer = [500, ""];
  const event = { kind: "error" as const, env: "production", type: "TypeError", message: "x" };
  await store.write(() => store.addEvents(1, [{ ...event, time: now() }]));
  await step({}, HOUR);
  assert.deepEqual(actions(), ["ntfy ", "trigger 3"]);
  await store.write(() => store.resolve(1, "fixed", "Sam", now()));
  answer = undefined;
  for (let round = 0; round < 3; round++) await step({});
  assert.deepEqual(actions(), ["resolve 3"]);
});

test("PagerDuty: nobody is called about a problem that somebody answered", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let isDown = true;
  const kit = await setup(t, env("pagerduty", "ntfy"), (url, count) =>
    isDown && url.includes("pagerduty") ? [429, {}, { "retry-after": "600" }] : usual(url, count),
  );
  const { step, store, alerts, now } = kit;
  const actions = () =>
    kit
      .take()
      .flatMap(({ body }) => (body.event_action ? [`${body.event_action} ${body.dedup_key}`] : []));
  const start = now();
  const key = (alert: number, opened: number) => `hoof.example.com-alert-${alert}-${opened}`;
  // Answered while PagerDuty was down.
  await step({ a: "fail" });
  await step({ b: "fail" });
  await kit.acknowledge();
  await step({}, HOUR);
  assert.deepEqual(actions(), [`trigger ${key(1, start)}`]);
  isDown = false;
  for (let round = 0; round < 4; round++) await step({});
  assert.deepEqual(actions(), [`acknowledge ${key(1, start)}`]);
  // What breaks after the answer does call somebody.
  await step({ b: "ok" });
  await step({ b: "fail" });
  const [again, ...rest] = actions();
  assert.match(again ?? "", /^trigger .*-\d+-\d+$/);
  assert.equal(rest.length, 1);
  await step({ a: "ok", b: "ok" }, HOUR);
  kit.take();

  // PagerDuty is set up while somebody is already on it.
  const all = alerts.channels;
  alerts.channels = all.filter(({ name }) => name === "ntfy");
  await step({ d: "fail", e: "fail" });
  await store.write(() => alerts.acknowledge(2, "Sam", undefined, now()));
  await step({});
  alerts.channels = all;
  kit.take();
  await step({ d: "ok" });
  await step({});
  assert.deepEqual(actions(), []);
  await step({ f: "fail" });
  assert.match(actions().join(), /^trigger [^,]*$/);
});

test("a job that was failing and is late now calls nobody again", async (t) => {
  const kit = await setup(t, env("pagerduty", "ntfy", "pushover"));
  const { step, store, alerts, now } = kit;
  const config = { schedule: "every 1 hour" };
  const ping = (job: string, state: "ok" | "fail") =>
    store.write(() => store.ping(1, { job, env: "production", state, config }, now()));
  await ping("a", "fail");
  await step({}, 3 * HOUR);
  await kit.acknowledge();
  await step({});
  kit.take();
  const urgent = () =>
    kit
      .take()
      .filter(({ body }) => body.event_action === "trigger" || [1, 5].includes(body.priority))
      .map(({ url }) => new URL(url).host)
      .toSorted();
  await store.write(() => store.tick(now()));
  await step({});
  assert.equal(alerts.changes(1, true)[0]?.status, "late");
  assert.equal(kit.received.length, 2); // Both chats still say so.
  assert.deepEqual(urgent(), []);
  await ping("a", "fail");
  await step({});
  assert.equal(alerts.changes(1, true)[0]?.status, "failing");
  assert.deepEqual(urgent(), []);
  assert.equal(alerts.get(1)?.acked_by, "Sam");
  // It was good for a while, next to a job that wasn't. So this is a new problem.
  await ping("b", "fail");
  await step({ c: "fail" });
  await store.write(() => alerts.acknowledge(2, "Sam", undefined, now()));
  await ping("b", "ok");
  for (let round = 0; round < 4; round++) await step({});
  kit.take();
  await ping("b", "fail");
  await step({});
  assert.deepEqual(urgent(), ["api.pushover.net", "events.pagerduty.com", "ntfy.sh"]);
  assert.equal(alerts.get(2)?.acked, null);
});

test("PagerDuty: a test that can't be closed is tried again, and then says so", async (t) => {
  let refused = 1;
  const kit = await setup(t, env("pagerduty"), (url, count, { body }) =>
    body.event_action === "resolve" && refused-- > 0 ? [500, ""] : usual(url, count),
  );
  const actions = () => kit.take().map(({ body }) => body.event_action);
  assert.deepEqual(await kit.alerts.test(), { pagerduty: "sent" });
  assert.deepEqual(actions(), ["trigger", "resolve", "resolve"]);
  refused = 9;
  assert.match(
    String((await kit.alerts.test())["pagerduty"]),
    /a test incident may still be open there.*500/,
  );
  assert.deepEqual(actions(), ["trigger", "resolve", "resolve", "resolve"]);
});

test("PagerDuty: another broken job calls somebody, though the answer was given there", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let lost = false;
  const kit = await setup(t, env("pagerduty"), (url, count) =>
    lost ? [500, ""] : usual(url, count),
  );
  await kit.step({ a: "fail" });
  const [first] = kit.take();
  lost = true; // The same try again has the same key.
  await kit.step({ b: "fail" }, HOUR);
  lost = false;
  await kit.step({});
  const [one, two, closed, ...more] = kit.take().map(({ body }) => body);
  assert.deepEqual(more, []);
  assert.deepEqual([one.event_action, two.event_action], ["trigger", "trigger"]);
  assert.notEqual(one.dedup_key, first?.body.dedup_key);
  assert.equal(two.dedup_key, one.dedup_key);
  assert.deepEqual([closed.event_action, closed.dedup_key], ["resolve", first?.body.dedup_key]);
  await kit.step({ a: "ok" }); // Nothing new broke.
  assert.equal(kit.take()[0]?.body.dedup_key, one.dedup_key);
  await kit.step({ b: "ok" });
  const last = kit.take().map(({ body }) => [body.event_action, body.dedup_key]);
  assert.deepEqual(last, [["resolve", one.dedup_key]]);
});

test("ntfy and Pushover: a message that waited isn't urgent once it is over or answered", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let isDown = true;
  const kit = await setup(t, env("ntfy", "pushover"), (url, count) =>
    isDown ? [500, ""] : usual(url, count),
  );
  await kit.step({ a: "fail" }, 400 * SECOND);
  await kit.step({ b: "fail" });
  await kit.step({ b: "ok" });
  await kit.acknowledge();
  kit.take();
  isDown = false;
  await kit.step({}, HOUR);
  await kit.step({});
  const sent = kit.take().map(({ body }) => body);
  const opened = sent.filter(({ title }) => /^🔴 [ab] is failing/.test(title));
  assert.deepEqual(
    opened.map(({ priority }) => priority as number).toSorted((a, b) => a - b),
    [0, 0, 3, 3],
  );
});

test("PagerDuty: a test whose answer was lost is closed", async (t) => {
  let refused = 2; // The trigger, and the first try to close it.
  let status = 500;
  const kit = await setup(t, env("pagerduty"), (url, count) =>
    refused-- > 0 ? [status, ""] : usual(url, count),
  );
  const actions = () => kit.take().map(({ body }) => body.event_action);
  assert.deepEqual(await kit.alerts.test(), { pagerduty: "Error: it answered 500" });
  assert.deepEqual(actions(), ["trigger", "resolve", "resolve"]);
  refused = 9;
  assert.match(String((await kit.alerts.test())["pagerduty"]), /may still be open there.*500/);
  assert.deepEqual(actions(), ["trigger", "resolve", "resolve", "resolve"]);
  status = 400; // It said no, so there is nothing to close.
  refused = 9;
  assert.deepEqual(await kit.alerts.test(), { pagerduty: "Error: it answered 400" });
  assert.deepEqual(actions(), ["trigger"]);
});

test("an incident is closed even when the service refused that for days", async (t) => {
  t.mock.method(console, "error", () => undefined);
  let refuses = false;
  const kit = await setup(t, env("pagerduty"), (url, count) =>
    refuses ? [400, { message: "Invalid key" }] : usual(url, count),
  );
  const { step, store, alerts } = kit;
  await step({ a: "fail" });
  refuses = true;
  await step({ a: "ok" });
  // As if that was two days ago.
  store.run("UPDATE deliveries SET created = created - ?", 48 * HOUR);
  const next = () => Number(store.rows("SELECT max(next) AS next FROM deliveries")[0]?.["next"]);
  await alerts.deliver(next());
  store.run("UPDATE deliveries SET attempts = 20");
  await alerts.deliver(next());
  const [waiting] = alerts.deliveries(1).filter(({ done }) => !done);
  assert.equal(waiting?.event, "recovered");
  assert.ok(next() - Date.now() > 0.9 * HOUR && next() - Date.now() <= HOUR);
  kit.take();
  refuses = false;
  await alerts.deliver(next());
  assert.deepEqual(
    kit.take().map(({ body }) => body.event_action),
    ["resolve"],
  );
  await alerts.deliver(next() + 48 * HOUR);
  assert.equal(kit.take().length, 0);
});

test("a channel that asks for a long pause is noticed after five minutes", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const kit = await setup(t, env("ntfy"), () => [429, {}, { "retry-after": "3600" }]);
  await kit.step({ a: "fail" });
  assert.equal(kit.alerts.overdue(), false);
  kit.store.run("UPDATE deliveries SET created = created - ?", 6 * 60 * SECOND);
  assert.equal(kit.alerts.overdue(), true);
  kit.store.run("UPDATE deliveries SET attempts = 0"); // It waits, but nothing was refused.
  assert.equal(kit.alerts.overdue(), false);
});

test("an accepted message isn't sent again when the answer can't be read", async (t) => {
  const kit = await setup(t, ALL, () => [200, "<html>"]);
  await kit.step({ a: "fail" }, HOUR);
  await kit.step({});
  assert.equal(kit.take().length, 7);
});

test("a wrong setting stops the start, and names the variable but not its value", () => {
  const wrong: [string, string][] = [
    ["HOOFBEAT_PAGERDUTY_KEY", "wrongvalue"],
    ["HOOFBEAT_PAGERDUTY_REGION", "wrongvalue"],
    ["HOOFBEAT_TEAMS_URL", "http://wrongvalue.example.com/x"],
    ["HOOFBEAT_TEAMS_URL", "https://wrongvalue.webhook.office.com/webhookb2/x"],
    ["HOOFBEAT_TEAMS_URL", "https://user:wrongvalue@example.com/x"],
    ["HOOFBEAT_TEAMS_URL", "https://wrongvalue:x/x"],
    ["HOOFBEAT_DISCORD_URL", "https://example.com/api/webhooks/1/wrongvalue"],
    ["HOOFBEAT_GOOGLE_CHAT_URL", "https://chat.googleapis.com/v1/spaces/wrongvalue/messages"],
    ["HOOFBEAT_TELEGRAM_TOKEN", "wrongvalue"],
    ["HOOFBEAT_TELEGRAM_CHAT", "wrongvalue"],
    ["HOOFBEAT_NTFY_URL", "https://ntfy.sh/wrong/value"],
    ["HOOFBEAT_NTFY_TOKEN", "wrong value"],
    ["HOOFBEAT_PUSHOVER_TOKEN", "wrongvalue"],
    ["HOOFBEAT_PUSHOVER_USER", "wrongvalue"],
  ];
  assert.equal(new Set(wrong.map(([name]) => name)).size, Object.keys(ALL).length + 1);
  for (const [name, value] of wrong)
    assert.throws(
      () => channelsFrom({ ...ALL, [name]: value }),
      ({ message }: Error) => message.startsWith(`${name} is wrong. `) && !message.includes(value),
    );
  const half = { HOOFBEAT_TELEGRAM_TOKEN: ALL["HOOFBEAT_TELEGRAM_TOKEN"] };
  assert.throws(() => channelsFrom(half), /Also set HOOFBEAT_TELEGRAM_CHAT\./);
  assert.throws(() => channelsFrom({ HOOFBEAT_PAGERDUTY_REGION: "eu" }), /HOOFBEAT_PAGERDUTY_KEY/);
  assert.deepEqual(channelsFrom({ HOOFBEAT_DISCORD_URL: "" }), []);
  assert.equal(channelsFrom({ ...ALL, HOOFBEAT_NTFY_TOKEN: "" }).length, 7);
});
