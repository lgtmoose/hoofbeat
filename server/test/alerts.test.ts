import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  Alerts,
  channelsFrom,
  email,
  lines,
  mailer,
  slack,
  title,
  why,
  webhook,
  type AlertOptions,
  type Channel,
  type Message,
} from "../src/alerts.ts";
import { describe } from "../src/grouping.ts";
import { problems } from "../src/health.ts";
import { Store } from "../src/store.ts";

const SECOND = 1000;
const MINUTE = 60_000;

async function setup(t: TestContext, channels: Channel[], options: AlertOptions = {}) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  const alerts = new Alerts(store, channels, options);
  await store.write(() => store.addProject("test"));
  t.after(async () => {
    await store.close();
    rmSync(folder, { recursive: true });
  });
  let now = Date.now();
  /** Sends pings, then lets some time pass. */
  const step = async (
    pings: Record<string, "ok" | "fail">,
    wait = SECOND,
    message = "boom",
    env = "production",
  ) => {
    await store.write(() => {
      for (const [job, state] of Object.entries(pings))
        store.ping(1, { job, env, state, message }, now);
    });
    await store.write(() => alerts.group(now));
    await alerts.deliver(now);
    now += wait;
  };
  return { store, alerts, step, now: () => now };
}

function recorder(name = "fake") {
  const sent: [string, string | undefined, string[]][] = [];
  const channel: Channel & { down: boolean } = {
    name,
    down: false,
    async send(message, thread) {
      if (channel.down) throw new Error("down");
      sent.push([message.title, thread, message.changes.map((change) => change.job)]);
      return thread ?? `thread-${message.alert}`;
    },
  };
  return { sent, channel };
}

test("one problem is one thread, from the first failure to the recovery", async (t) => {
  const { sent, channel } = recorder();
  const { step, store, alerts } = await setup(t, [channel]);
  await step({ a: "ok" });
  await step({ a: "fail" });
  await step({ a: "fail" });
  await step({ a: "ok" });
  assert.deepEqual(sent, [
    ["a is failing", undefined, ["a"]],
    ["a recovered", "thread-1", ["a"]],
  ]);
  assert.match(String(store.changes()[1]?.["reason"]), /a failure: boom\. Last good run: /);
  await step({ a: "fail" });
  assert.deepEqual(sent[2], ["a is failing", undefined, ["a"]]);
  assert.equal(alerts.list(10).length, 2);
});

test("a broken rule is one thread with the other problems of its job", async (t) => {
  const { sent, channel } = recorder();
  const { store, alerts, step, now } = await setup(t, [channel]);
  const config = { rules: "rows > 0", failures: 2 };
  const finish = async (rows: number) => {
    const ping = { job: "nightly-import", env: "production", state: "ok" as const };
    await store.write(() => store.ping(1, { ...ping, config, metrics: { rows } }, now()));
    await step({}, MINUTE);
  };
  await finish(5);
  await finish(0);
  assert.equal(sent.length, 0, "one bad run isn't enough for this job");
  await finish(0);
  assert.deepEqual(sent, [["nightly-import is failing", undefined, ["nightly-import"]]]);
  const text = lines(alerts.changes(1));
  assert.match(
    text,
    /^nightly-import: The run finished, but rows is 0 and must be > 0\. Last good/,
  );
  await step({ "nightly-import": "fail" });
  await finish(7);
  assert.deepEqual(sent.slice(1), [["nightly-import recovered", "thread-1", ["nightly-import"]]]);
});

test("jobs that break together share one message, and later ones join it", async (t) => {
  const { sent, channel } = recorder();
  const { step } = await setup(t, [channel]);
  await step({ a: "fail", b: "fail", c: "fail" }, 2 * MINUTE);
  await step({ d: "fail" }, 10 * MINUTE);
  await step({ e: "fail" });
  await step({ a: "ok", b: "ok", c: "ok" });
  await step({ d: "ok" });
  assert.deepEqual(sent, [
    ["3 jobs need attention", undefined, ["a", "b", "c"]],
    ["4 jobs need attention", "thread-1", ["d"]],
    ["e is failing", undefined, ["e"]],
    ["1 of 4 jobs still needs attention", "thread-1", ["a", "b", "c"]],
    ["All 4 jobs recovered", "thread-1", ["d"]],
  ]);
});

test("a channel that is down gets every message later, in order, and holds up no other", async (t) => {
  const [first, second] = [recorder("first"), recorder("second")];
  first.channel.down = true;
  t.mock.method(console, "error", () => undefined);
  const { step, alerts, store } = await setup(t, [first.channel, second.channel]);
  await step({ a: "fail" });
  await step({ a: "ok" }, 10 * MINUTE);
  assert.equal(second.sent.length, 2);
  assert.equal(first.sent.length, 0);
  assert.equal(alerts.overdue(), false);
  for (let tries = 0; tries < 4; tries++) await step({}, 11 * MINUTE);
  assert.equal(alerts.overdue(), true);
  assert.deepEqual((await problems(store, alerts)).found, ["Alerts can't be delivered."]);
  first.channel.down = false;
  await step({}, 11 * MINUTE);
  await step({}, 11 * MINUTE);
  assert.deepEqual(first.sent, second.sent);
  assert.equal(alerts.overdue(), false);
});

test("reminders repeat until somebody answers, and stop when it recovers", async (t) => {
  const { sent, channel } = recorder();
  const hour = 60 * MINUTE;
  const { step, alerts, store, now } = await setup(t, [channel], { remindMs: 4 * hour });
  const titles = () => sent.splice(0).map(([title]) => title);
  await step({ a: "fail" }, 4 * hour);
  await step({}, 4 * hour);
  await step({}, SECOND);
  assert.deepEqual(titles(), [
    "a is failing",
    "Still broken after 4 hours: a is failing",
    "Still broken after 8 hours: a is failing",
  ]);
  await store.write(() => alerts.acknowledge(1, "Sam", undefined, now()));
  await store.write(() => alerts.acknowledge(1, "Sam", undefined, now()));
  await step({}, 20 * hour);
  await step({}, SECOND);
  assert.deepEqual(titles(), ["Sam is on it: a is failing"]);
  await store.write(() => alerts.acknowledge(1, "Kim", 24, now()));
  await step({}, 23 * hour);
  await step({}, hour);
  assert.deepEqual(titles(), ["Kim snoozed this for 1 day: a is failing"]);
  await step({}, SECOND);
  assert.match(String(titles()), /^Still broken after/);
  assert.equal(alerts.get(1)?.acked_by, null);
  await step({ a: "ok" }, 20 * hour);
  await step({});
  assert.deepEqual(titles(), ["a recovered"]);
});

test("an answer covers only what was broken at the time", async (t) => {
  const { channel } = recorder();
  const { step, alerts, store, now } = await setup(t, [channel], { remindMs: MINUTE * 60 });
  await step({ a: "fail" });
  await store.write(() => alerts.acknowledge(1, "Sam", undefined, now()));
  await step({ b: "fail" });
  const alert = alerts.get(1);
  assert.equal(alert?.acked, null);
  assert.ok(alert?.remind);
});

test("environments alert apart, and quiet ones send nothing", async (t) => {
  const { sent, channel } = recorder();
  const { step, alerts } = await setup(t, [channel], { quiet: ["development"], remindMs: SECOND });
  await step({ a: "fail" }, 0);
  await step({ a: "fail" }, 0, "boom", "staging");
  await step({ a: "fail" }, 0, "boom", "development");
  assert.deepEqual(
    sent.map(([title]) => title),
    ["a is failing", "a (staging) is failing"],
  );
  assert.deepEqual(
    alerts.open().map(({ env }) => env),
    ["development", "staging", "production"],
  );
  assert.equal(alerts.open()[0]?.remind, null);
});

interface Received {
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return (server.address() as AddressInfo).port;
}

async function receiver(t: TestContext, answer: () => [number, object, Record<string, string>?]) {
  const received: Received[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      received.push({ url: request.url ?? "", headers: request.headers, body });
      const [status, json, headers] = answer();
      response.writeHead(status, { connection: "close", ...headers }).end(JSON.stringify(json));
    });
  });
  return { received, origin: `http://127.0.0.1:${await listen(t, server)}` };
}

test("Slack: one thread, a first message that stays current, and no mentions from errors", async (t) => {
  const { received, origin } = await receiver(t, () => [
    200,
    { ok: true, ts: "1.2", channel: "C1" },
  ]);
  const { step } = await setup(t, [slack("xoxb-test", "#alerts", origin)], {
    link: (id) => `https://hoof.example/alerts/${id}`,
  });
  await step({ "<!channel>": "fail" }, SECOND, "<!here> & more");
  await step({ "<!channel>": "ok" });
  const calls = received.map(({ url, body }) => ({ url, ...JSON.parse(body) }));
  assert.deepEqual(
    calls.map(({ url, channel, thread_ts, ts }) => [url, channel, thread_ts, ts]),
    [
      ["/chat.postMessage", "#alerts", undefined, undefined],
      ["/chat.postMessage", "C1", "1.2", undefined],
      ["/chat.update", "C1", undefined, "1.2"],
    ],
  );
  assert.equal(received[0]?.headers.authorization, "Bearer xoxb-test");
  assert.match(calls[0].text, /^🔴 \*&lt;!channel&gt; is failing\*\n.*&lt;!here&gt; &amp; more/);
  assert.match(calls[2].text, /^✅ /);
  const link = "<https://hoof.example/alerts/1|Open or acknowledge>";
  assert.ok(calls.every(({ text }) => text.endsWith(link) && text.split("<").length === 2));
});

test("webhook: signed as LGTMoose expects, and a redirect is not followed", async (t) => {
  let redirect = false;
  const { received, origin } = await receiver(t, () =>
    redirect ? [302, {}, { location: "/elsewhere" }] : [202, {}],
  );
  const { step, alerts } = await setup(t, [webhook(`${origin}/hook`, "secret")]);
  const many = Object.fromEntries(
    Array.from({ length: 30 }, (_, n) => [`${n}-`.padEnd(200, 'é"'), "fail"]),
  );
  await step(many as Record<string, "fail">, SECOND, "x".repeat(5000));
  const [{ headers, body }] = received as [Received];
  const timestamp = String(headers["x-coworker-timestamp"]);
  const expected = createHmac("sha256", "secret").update(`v0:${timestamp}:${body}`).digest("hex");
  assert.equal(headers["x-coworker-signature"], `v0=${expected}`);
  assert.ok(body.length < 10_000, `${body.length} characters`);
  const message = JSON.parse(body) as Message & { total: number };
  assert.equal(message.event, "opened");
  assert.equal(message.total, 30);
  redirect = true;
  assert.match(String((await alerts.test())["webhook"]), /answered 302/);
  assert.deepEqual(
    received.map(({ url }) => url),
    ["/hook", "/hook"],
  );
});

test("email: replies stay in the first message's thread", async (t) => {
  const mails: string[] = [];
  const server = createTcpServer((socket) => {
    let data = "";
    let reading = false;
    socket.write("220 test\r\n");
    socket.on("data", (chunk) => {
      data += chunk.toString();
      if (reading) {
        if (!data.endsWith("\r\n.\r\n")) return;
        mails.push(data);
        reading = false;
        socket.write("250 ok\r\n");
      } else if (data.startsWith("DATA")) {
        reading = true;
        socket.write("354 go\r\n");
      } else if (data.startsWith("QUIT")) socket.end("221 bye\r\n");
      else socket.write("250 ok\r\n");
      data = "";
    });
  });
  const port = await listen(t, server);
  const channel = email(`smtp://127.0.0.1:${port}`, "hoof@example.com", "you@example.com");
  const { step } = await setup(t, [channel]);
  await step({ a: "fail" });
  await step({ a: "ok" });
  assert.equal(mails.length, 2);
  const id = /^Message-ID: (<.+>)/im.exec(mails[0] ?? "")?.[1];
  assert.ok(id);
  assert.match(mails[0] ?? "", /^Subject: a is failing/m);
  assert.match(mails[1] ?? "", /^Subject: Re: a is failing/m);
  assert.ok(mails[1]?.includes(`In-Reply-To: ${id}`));
  assert.match(mails[1] ?? "", /a recovered/);
  for (const [sender, from] of [
    ['"Hoofbeat" <h@example.com>', "Hoofbeat <h@example.com>"],
    ["h@localhost", "h@localhost"],
    ["'\"Hoofbeat\" <h@example.com>'", "h@example.com"],
    ["help@example.com <h@example.com>", "h@example.com"],
    ["<h@example.com> Hoofbeat", "h@example.com"],
    ["h@example.com,ops@example.com", "h@example.com, ops@example.com"],
    ["h@example.com, a@example.com <ops@example.com>", "h@example.com"],
  ] as const) {
    await mailer(`smtp://127.0.0.1:${port}`, sender).sendMail({ to: "a@example.com", text: "x" });
    assert.equal(/^From: (.*?)\r/m.exec(mails.at(-1) ?? "")?.[1], from, sender);
  }
  assert.throws(() => mailer("smtp://x", "Hoofbeat"), /HOOFBEAT_EMAIL_FROM has no address/);
});

test("a recovery is told even when alerts are tidied up before it is grouped", async (t) => {
  const { sent, channel } = recorder();
  const { step, store } = await setup(t, [channel]);
  await step({ a: "fail" });
  await store.write(() => store.ping(1, { job: "a", env: "production", state: "ok" }, Date.now()));
  await store.prune(90, Date.now());
  await step({});
  assert.deepEqual(
    sent.map(([title]) => title),
    ["a is failing", "a recovered"],
  );
});

test("a full disk doesn't repeat a message or hold up the next one", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { sent, channel } = recorder();
  const { step, store, alerts, now } = await setup(t, []);
  alerts.channels = [channel];
  await store.write(() => {
    store.ping(1, { job: "a", env: "production", state: "fail" }, now());
    store.ping(1, { job: "b", env: "staging", state: "fail" }, now());
    alerts.group(now());
  });
  const broken = t.mock.method(store, "write", () => Promise.reject(new Error("disk is full")));
  for (let tries = 0; tries < 3; tries++) await alerts.deliver(Date.now() + 1000);
  assert.equal(sent.length, 2);
  broken.mock.restore();
  await alerts.deliver(Date.now() + 120_000);
  await step({});
  assert.equal(sent.length, 2);
  assert.ok(alerts.list(2).every(({ deliveries }) => deliveries[0]?.["done"]));
});

test("the number of a deleted alert or message is never used again", async (t) => {
  const { sent, channel } = recorder();
  const { step, store, alerts } = await setup(t, [channel]);
  await step({ a: "fail" });
  await store.write(() => store.addProject("next"));
  await store.removeProject(1);
  await store.write(() => {
    store.ping(2, { job: "b", env: "production", state: "fail" }, Date.now());
    alerts.group(Date.now());
  });
  assert.equal(sent.length, 1);
  assert.equal(alerts.open()[0]?.id, 2);
  assert.equal(store.rows("SELECT id FROM deliveries")[0]?.["id"], 2);
});

test("a channel that was removed doesn't make Hoofbeat unwell", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const { channel } = recorder();
  channel.down = true;
  const { step, alerts } = await setup(t, [channel]);
  await step({ a: "fail" });
  for (let tries = 0; tries < 5; tries++) await alerts.deliver(Date.now() + 86_400_000);
  assert.equal(alerts.overdue(), true);
  alerts.channels = [];
  assert.equal(alerts.overdue(), false);
});

test("a message names the project once there are several", async (t) => {
  const { sent, channel } = recorder();
  const { step, store } = await setup(t, [channel]);
  await step({ a: "fail" });
  await store.write(() => store.addProject("shop"));
  await step({ a: "ok" });
  await step({ b: "fail" }, SECOND, "boom", "staging");
  assert.deepEqual(
    sent.map(([title]) => title),
    ["a is failing", "a (test) recovered", "b (test, staging) is failing"],
  );
});

test("half a setup stops the start and names what is missing", () => {
  assert.deepEqual(channelsFrom({}), []);
  assert.throws(() => channelsFrom({ HOOFBEAT_SLACK_TOKEN: "x" }), /HOOFBEAT_SLACK_CHANNEL/);
  const mail = { HOOFBEAT_SMTP_URL: "smtp://x", HOOFBEAT_EMAIL_FROM: "h@example.com" };
  assert.deepEqual(
    channelsFrom({ ...mail, HOOFBEAT_EMAIL_TO: "a@example.com, b@example.com" }).map(
      ({ name }) => name,
    ),
    ["email a@example.com", "email b@example.com"],
  );
  const to = (list: string) => channelsFrom({ ...mail, HOOFBEAT_EMAIL_TO: list });
  assert.deepEqual(
    to('"Ops, Team" <ops@example.com>').map(({ name }) => name),
    ["email ops@example.com"],
  );
  assert.throws(() => to("a@example.com, b"), /no address: "b"/);
  for (const list of [
    "ops@example.com <ops@example.com>",
    '"ops@night" <ops@example.com>',
    '"Ops@Example.com" <ops@example.com>',
    "Ops@Example.com <ops@example.com>",
    '"ops@example.com"',
    "'ops@example.com'",
    '"Ops <ops@example.com>"',
    "Ops @ Example <ops@example.com>",
    "ops@night <ops@example.com>",
    "<ops@example.com> Ops",
    "ops@example.com,",
    "Ops, Team <ops@example.com>",
    '"a@example.com" <b@example.com>',
    '"Kim (a@example.com)" <b@example.com>',
    "b@example.com (Kim)",
  ])
    assert.equal(to(list).length, 1);
  assert.throws(() => to("a@example.com B <b@example.com>"), /comma/);
  assert.throws(() => to("A <a@example.com>\nB <b@example.com>"), /comma/);
  assert.throws(() => to("A <a@mailhost>\nB <b@mailhost>"), /comma/);
  assert.throws(() => to("a@example.com <b@example.com>"), /comma/);
  assert.throws(() => to("devops@example.com <ops@example.com>"), /comma/);
  assert.throws(() => to('"a@example.com" b@example.com'), /comma/);
  assert.deepEqual(to(" , "), []);
  assert.throws(() => to("@".repeat(100_000)), /no address/);
  const env = { HOOFBEAT_WEBHOOK_URL: "https://example.com", HOOFBEAT_WEBHOOK_SECRET: "x" };
  assert.deepEqual(
    channelsFrom(env).map(({ name }) => name),
    ["webhook"],
  );
});

test("what is still broken comes first, however much of it there is", async (t) => {
  const { sent, channel } = recorder();
  const { store, alerts, step, now } = await setup(t, [channel]);
  const count = 1100;
  // Letters, because errors that differ only in a number are one issue.
  const name = (n: number) =>
    String.fromCharCode(97 + (n % 26), 97 + ((n / 26) % 26), 97 + n / 676);
  await store.write(() =>
    store.addEvents(
      1,
      Array.from({ length: count }, (_, n) => ({
        time: now(),
        kind: "error" as const,
        env: "production",
        type: `Error${name(n)}`,
        message: "x",
      })),
    ),
  );
  await step({});
  await store.write(() => {
    for (let id = 1; id < count; id++) store.resolve(id, "fixed", "Sam", now());
    alerts.acknowledge(1, "Sam", undefined, now());
  });
  await step({});
  assert.equal(alerts.changes(1, true)[0]?.issue, count);
  assert.deepEqual(sent.at(-1)?.[2], [store.issue(count)?.title]);
  assert.match(String(sent.at(-1)?.[0]), /1 of 1000 or more errors still open/);

  await step({ a: "fail", b: "fail" });
  await step({ a: "ok" });
  assert.deepEqual(
    alerts
      .open()
      .find(({ kind }) => kind === "job")
      ?.jobs.map(({ job }) => job),
    ["b", "a"],
  );
});

test("what an app sends can't add lines to an alert, or turn its text around", async (t) => {
  const { store, alerts, now } = await setup(t, []);
  const bad = "\r\n\u2028\u2029\u0085\u001b\u202e\u2066";
  const error = {
    time: now(),
    kind: "error" as const,
    env: `a${bad}b`,
    type: `E1${bad}c`,
    message: "d\r\u2028\u202ee",
    service: `f${bad}g`,
    release: `h${bad}i`,
    data: { attributes: { "exception.stacktrace": "E: x\n    at j\r\u202ek (/app/l.js:1:2)" } },
  };
  const told = async () => {
    await store.write(() => alerts.group(now()));
    return alerts.open()[0]!.jobs;
  };
  await store.write(() => store.addEvents(1, [error]));
  const [first] = await told();
  assert.equal(title([first!]), "New error: E1 c: d e (a b)");
  assert.equal(lines([first!]), "E1 c: d e (a b): New at j k in l.js from f g h i");
  // One that comes back says the release too, and a job can have such a name.
  await store.write(() => {
    store.resolve(first!.issue!, "fixed", "Sam", now() - 1);
    store.addEvents(1, [{ ...error, release: `2${bad}0` }]);
    store.ping(1, { job: `m${bad}n`, env: "production", state: "fail" }, now());
  });
  // The next errors wait to share one message.
  await store.write(() => alerts.group(now() + 10 * MINUTE));
  const all = alerts.open().flatMap(({ jobs }) => lines(jobs).split("\n"));
  assert.equal(all.length, 2, all.join("|"));
  assert.match(all.join("|"), /Came back in 2 0 after Sam/);
  assert.match(all.join("|"), /m n: /);
  // Nor can who answers without signing in, a deploy, or the output of a job. That one has lines.
  const seen: Message[] = [];
  alerts.channels = [{ name: "x", send: async (message) => void seen.push(message) }];
  const fake = "\r\nother is failing: \u202eno\n\n\u2028 end";
  await store.write(() => {
    const deploy = { release: `3${bad}1`, by: `Kim${bad}K`, env: "production", commits: [] };
    store.deploy(1, deploy, now() + 11 * MINUTE);
    store.ping(1, { job: "out", env: "production", state: "fail", message: `boom${fake}` }, now() + 12 * MINUTE); // prettier-ignore
    alerts.group(now() + 12 * MINUTE);
  });
  const out = alerts.open().find(({ jobs }) => jobs.some(({ job }) => job === "out"))!;
  await store.write(() => alerts.acknowledge(out.id, `Sam${bad}S`, undefined, now() + 13 * MINUTE));
  // One message of an alert at a time.
  await alerts.deliver(now() + 13 * MINUTE);
  await alerts.deliver(now() + 13 * MINUTE);
  const message = seen.find(({ title: said }) => said.includes("is on it"));
  assert.match(message?.title ?? "", /^Sam S is on it: [ -~]+$/);
  const own = lines(message!.changes).split("\n").filter((line) => !line.startsWith("> ")); // prettier-ignore
  assert.doesNotMatch(lines(message!.changes), /(?!\n)[\p{Cc}\u2028\u202e]/u);
  assert.match(lines(message!.changes), /out: .*boom\n> other is failing: no\n> end\.\n/);
  assert.match(own.at(-1) ?? "", /^Deployed .*: 3 1 by Kim K\.$/);
  // On the page of the alert, the output of a job and the deploys are one text.
  assert.doesNotMatch(message!.changes.map(why).join(""), /[\p{Cc}\u2028\u202e]/u);
  assert.equal(own.length, message!.changes.length + 1);
  // They are grouped as before this was cleaned.
  const words = { time: 1, kind: "error" as const, message: "x\r\u2028y" };
  assert.deepEqual(
    [error, words].map((one) => describe(one).hash),
    ["df340f235649a8860bf5ba03a82fa82a", "bd8135b58a775099342e9d70f0891753"],
  );
  assert.equal(describe({ ...words, message: "\u202e" }).title, "Unknown error");
  // These marks are inside of words in Arabic and Hebrew, which stay whole.
  const marked = "\u05d0\u200f\u05d1\u200e! \u0627\u061c\u0628";
  assert.equal(describe({ ...words, message: marked }).title, "\u05d0\u05d1! \u0627\u0628");
});
