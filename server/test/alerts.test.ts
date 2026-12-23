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
  slack,
  webhook,
  type Channel,
  type Message,
} from "../src/alerts.ts";
import { problems } from "../src/health.ts";
import { Store } from "../src/store.ts";

const SECOND = 1000;
const MINUTE = 60_000;

async function setup(t: TestContext, channels: Channel[]) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  const alerts = new Alerts(store, channels);
  await store.write(() => store.addProject("test"));
  t.after(async () => {
    await store.close();
    rmSync(folder, { recursive: true });
  });
  let now = Date.now();
  /** Sends pings, then lets some time pass. */
  const step = async (pings: Record<string, "ok" | "fail">, wait = SECOND, message = "boom") => {
    await store.write(() => {
      for (const [job, state] of Object.entries(pings))
        store.ping(1, { job, env: "production", state, message }, now);
    });
    await store.write(() => alerts.group(now));
    await alerts.deliver(now);
    now += wait;
  };
  return { store, alerts, step };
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
  const { step } = await setup(t, [slack("xoxb-test", "#alerts", origin)]);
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
  assert.ok(calls.every(({ text }) => !text.includes("<")));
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
});

test("half a setup stops the start and names what is missing", () => {
  assert.deepEqual(channelsFrom({}), []);
  assert.throws(() => channelsFrom({ HOOFBEAT_SLACK_TOKEN: "x" }), /HOOFBEAT_SLACK_CHANNEL/);
  const env = { HOOFBEAT_WEBHOOK_URL: "https://example.com", HOOFBEAT_WEBHOOK_SECRET: "x" };
  assert.deepEqual(
    channelsFrom(env).map(({ name }) => name),
    ["webhook"],
  );
});
