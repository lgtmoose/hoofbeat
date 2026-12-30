import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { createServer as createRawServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, webhook, type Channel } from "../src/alerts.ts";
import { channelSetup } from "../src/channel-setup.ts";
import type { Send } from "../src/channels.ts";
import { safeFetch } from "../src/checks.ts";
import { problems } from "../src/health.ts";
import { serve } from "../src/http.ts";
import type { User } from "../src/people.ts";
import { Store } from "../src/store.ts";

const HOUR = 3_600_000;
const SECRET = "s3cretS3cretS3cret";

async function listen(t: TestContext, answer: RequestListener) {
  const server = createServer(answer).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function start(t: TestContext, fixed: Channel[] = [], env: Record<string, string> = {}) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("shop"));
  const make = () => new Alerts(store, [...fixed], { quiet: ["laptop"], remindMs: 4 * HOUR });
  const alerts = make();
  /** What arrived: at which channel, and its first line or its title. */
  const sent: [to: string, text: string][] = [];
  const answers: { slack?: object; before?: () => Promise<void> } = {};
  const send: Send = async (url, { body }) => {
    await answers.before?.();
    const said = JSON.parse(body) as Record<string, string>;
    const to = said["channel"] ?? new URL(url).host;
    if (!url.endsWith("chat.update"))
      sent.push([
        to,
        (said["title"] ?? said["text"]?.split("\n")[0] ?? "").replace(/^. |\*/gu, ""),
      ]);
    const ok = { ok: true, channel: to, ts: String(sent.length) };
    return Response.json(answers.slack ?? ok);
  };
  const channels = channelSetup(store, alerts, env, send);
  const url = new URL("https://hoof.example");
  const time = { now: Date.now() };
  const server = serve(store, alerts, "admin", url, () => time.now, false, {}, channels);
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  // oxlint-disable-next-line typescript/no-explicit-any
  const api = async (method: string, path: string, body?: object): Promise<[number, any]> => {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    return [response.status, await response.json()];
  };
  /** Adds a Slack channel that is called like the one it posts to. */
  const slack = (name: string, rest: object = {}) =>
    api("PUT", "/channels", {
      name,
      kind: "slack",
      settings: { token: SECRET, channel: name },
      ...rest,
    });
  const tell = async (work: () => unknown = () => undefined) => {
    await store.write(work);
    await store.write(() => alerts.group(time.now));
    await alerts.deliver(time.now);
    time.now += 6 * 60_000;
    return sent.splice(0);
  };
  const ping = (job: string, state: "ok" | "fail", place = "production", project = 1) =>
    tell(() => store.ping(project, { job, env: place, state, message: "boom" }, time.now));
  const signIn = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const cookie = String(signIn.headers.get("set-cookie")).split(";")[0] as string;
  const page = async (path: string, form?: Record<string, string>) => {
    const response = await fetch(origin + path, {
      redirect: "manual",
      headers: { cookie },
      ...(form && { method: "POST", body: new URLSearchParams(form) }),
    });
    return {
      status: response.status,
      to: response.headers.get("location"),
      text: await response.text(),
    };
  };
  return { store, alerts, channels, make, api, slack, ping, tell, page, time, answers, send, sent };
}

test("a channel hears only about its environments, its project and its jobs", async (t) => {
  const { store, slack, ping, tell, time } = await start(t);
  await store.write(() => store.addProject("blog"));
  await slack("#all");
  await slack("#staging", { envs: ["Staging ", " preview"] });
  await slack("#blog", { project: "blog" });
  await slack("#payouts", { jobs: ["payouts", "refunds"] });
  const to = (sent: [string, string][]) => sent.map(([channel]) => channel);

  assert.deepEqual(to(await ping("a", "fail")), ["#all"]);
  assert.deepEqual(to(await ping("a", "fail", "staging")), ["#all", "#staging"]);
  assert.deepEqual(to(await ping("a", "fail", "production", 2)), ["#all", "#blog"]);
  assert.deepEqual(to(await ping("payouts", "fail")), ["#all", "#payouts"]);
  assert.deepEqual(to(await ping("payouts", "ok")), ["#all", "#payouts"]);
  // Errors that made no job fail aren't about a job.
  const error = { time: time.now, kind: "error" as const, type: "A", message: "x" };
  assert.deepEqual(to(await tell(() => store.addEvents(1, [error]))), ["#all"]);
  // But one that a check raised itself is, such as about its certificate.
  await tell(() => {
    store.addEvents(1, [{ ...error, time: time.now, message: "y" }]);
    store.run("UPDATE issues SET told = 1, owner = (SELECT id FROM jobs WHERE name = 'payouts')");
  });
  await store.write(() => store.run("UPDATE issues SET told = 0 WHERE id = 2"));
  assert.deepEqual(to(await tell()), ["#all", "#payouts"]);
  assert.deepEqual(await ping("payouts", "fail", "laptop"), [], "a quiet environment stays quiet");
});

test("whoever owns one job of a shared alert hears about it from then on", async (t) => {
  const { slack, ping, tell, time } = await start(t);
  await slack("#payouts", { jobs: ["payouts"] });
  assert.deepEqual(await ping("a", "fail"), []);
  time.now -= 5 * 60_000;
  assert.deepEqual(await ping("payouts", "fail"), [["#payouts", "2 jobs need attention"]]);
  await ping("payouts", "ok");
  assert.deepEqual(await ping("a", "ok"), [["#payouts", "All 2 jobs recovered"]]);
  assert.deepEqual(await tell(), []);
});

test("a change keeps what is left out, and new settings start a new thread", async (t) => {
  const { store, alerts, api, slack, ping } = await start(t);
  const [status, added] = await slack("#a", { envs: ["production"] });
  assert.deepEqual(
    [status, added],
    [
      201,
      {
        id: 1,
        name: "#a",
        kind: "slack",
        to: "#a",
        envs: ["production"],
        jobs: null,
        project: null,
      },
    ],
  );
  await ping("a", "fail");
  const threads = () => store.rows("SELECT channel, ref FROM threads");
  const [before] = threads();
  const [, more] = await api("PUT", "/channels", { name: "#A", jobs: ["a"] });
  assert.deepEqual([more.name, more.envs, more.jobs, more.to], ["#a", ["production"], ["a"], "#a"]);
  assert.deepEqual(threads(), [before]);
  const [, less] = await api("PUT", "/channels", { name: "#a", envs: null, jobs: null });
  assert.deepEqual([less.envs, less.jobs], [null, null]);

  await api("PUT", "/channels", { name: "#a", settings: { token: SECRET, channel: "#b" } });
  assert.deepEqual(threads(), []);
  assert.deepEqual(await ping("a", "ok"), [["#b", "a recovered"]]);
  assert.equal(alerts.channels.length, 1);
});

test("who heard about a problem also hears how it ends, and then the smaller choice counts", async (t) => {
  const { api, slack, ping } = await start(t);
  await slack("#a");
  await ping("a", "fail");
  await api("PUT", "/channels", { name: "#a", envs: ["staging"] });
  assert.deepEqual(await ping("a", "ok"), [["#a", "a recovered"]]);
  assert.deepEqual(await ping("a", "fail"), []);
});

test("what waits for a channel goes to its new address, and to none after it is removed", async (t) => {
  const { store, answers, alerts, api, slack, sent, tell, time } = await start(t);
  await store.write(() => store.addProject("blog"));
  await slack("#a");
  const fail = (project: number) =>
    store.ping(project, { job: "a", env: "production", state: "fail" }, time.now);
  await store.write(() => (fail(1), fail(2)));
  await store.write(() => alerts.group(time.now));
  const during = (work: () => Promise<unknown>) => {
    answers.before = async () => {
      delete answers.before;
      await work();
    };
  };
  const other = { token: SECRET, channel: "#b" };
  during(() => api("PUT", "/channels", { name: "#a", settings: other }));
  await alerts.deliver(time.now);
  assert.deepEqual(
    sent.splice(0).map(([to]) => to),
    ["#a"],
    "it stops there",
  );
  answers.slack = { ok: false, error: "old" };
  during(async () => {
    const settings = { ...other, token: `${SECRET}2` };
    await api("PUT", "/channels", { name: "#a", settings });
  });
  assert.equal((await tell()).length, 1);
  delete answers.slack;
  const waiting = store.rows("SELECT attempts, error FROM deliveries WHERE done IS NULL");
  assert.deepEqual(
    waiting.map((row) => ({ ...row })),
    [{ attempts: 0, error: null }],
  );
  during(() => api("DELETE", "/channels/1"));
  assert.deepEqual(
    (await tell()).map(([to]) => to),
    ["#b"],
  );
  assert.deepEqual(await tell(), []);
});

test("an incident is still closed when its channel gets another key", async (t) => {
  const { store, api, ping } = await start(t);
  const give = (letter: string) =>
    api("PUT", "/channels", {
      name: "pager",
      kind: "pagerduty",
      settings: { key: letter.repeat(32) },
    });
  await give("a");
  await ping("a", "fail");
  const threads = () => store.rows("SELECT ref FROM threads");
  const before = threads();
  assert.equal(before.length, 1);
  await give("b");
  assert.deepEqual(threads(), before);
  await ping("a", "ok");
  assert.deepEqual(threads(), []);
});

test("a message on its way doesn't tie the old thread to new settings", async (t) => {
  const { store, answers, slack, ping } = await start(t);
  await slack("#a");
  // The channel changes while Slack answers.
  answers.before = async () => {
    delete answers.before;
    const settings = { token: `${SECRET}2`, channel: "#a" };
    assert.equal((await slack("#a", { settings }))[0], 200);
  };
  assert.equal((await ping("a", "fail")).length, 1);
  assert.deepEqual(store.rows("SELECT * FROM threads"), []);
  assert.deepEqual(await ping("a", "ok"), [["#a", "a recovered"]]);
  assert.equal(store.rows("SELECT * FROM threads").length, 1);
});

test("a new channel starts with the chosen project and environment", async (t) => {
  const { store, page } = await start(t);
  await store.write(() => store.addProject("other"));
  const chosen = (await page("/channels?kind=slack&project=2&env=staging")).text;
  assert.match(chosen, /name="envs"[^>]*>staging<[^]*<option value="2" selected>other</);
  const all = (await page("/channels?kind=slack&project=9")).text;
  assert.match(all, /name="envs"[^>]*><[^]*<option value="">All</);
  assert.doesNotMatch(all, /<option [^>]*selected/);
});

test("secrets are never shown again", async (t) => {
  const { api, slack, page } = await start(t);
  const url = `https://hooks.example/${SECRET}`;
  const [, added] = await api("PUT", "/channels", {
    name: "hook",
    kind: "webhook",
    settings: { url, secret: SECRET },
  });
  assert.equal(added.to, null);
  await slack("#a");
  const [, listed] = await api("GET", "/channels");
  assert.equal(listed.channels.length, 2);
  const shown = JSON.stringify(listed) + (await page("/channels")).text;
  assert.ok(!shown.includes(SECRET));
  // One setting alone can't send the other secrets somewhere else.
  const only = { name: "hook", settings: { url: "https://other.example" } };
  assert.deepEqual(await api("PUT", "/channels", only), [
    400,
    { error: "This also needs secret." },
  ]);
});

test("what can't work is refused with words that help", async (t) => {
  const mail: Channel = { name: "email a@example.com", send: () => Promise.resolve(undefined) };
  const { api, slack } = await start(t, [mail]);
  const refused = async (body: object, reason: RegExp) => {
    const [status, { error }] = await api("PUT", "/channels", { name: "x", ...body });
    assert.equal(status, 400);
    assert.match(error, reason);
  };
  await refused({}, /needs a kind/);
  await refused({ kind: "fax" }, /kind must be one of: slack, email, webhook, pagerduty/);
  await refused({ kind: "discord" }, /needs its settings: url/);
  await refused(
    { kind: "discord", settings: { url: "https://a.b" } },
    /^url is wrong\. It must be/,
  );
  await refused({ kind: "discord", settings: { to: "x" } }, /"to" is no setting of discord: url/);
  await refused({ kind: "telegram", settings: { chat: "1" } }, /^This also needs token\.$/);
  await refused({ kind: "email", settings: { to: "a@b.example" } }, /needs HOOFBEAT_SMTP_URL/);
  await refused(
    { kind: "webhook", settings: { url: "ftp://a", secret: "s" } },
    /url must be an address/,
  );
  const spaced = { url: "https://hooks.exa mple/x", secret: "s" };
  await refused({ kind: "webhook", settings: spaced }, /url must be an address/);
  await refused({ project: 0, kind: "slack", settings: { token: "a", channel: "b" } }, /no such/);
  await refused({ envs: [" "] }, /envs must be a list of texts/);
  await refused({ envs: [] }, /envs must be a list of texts/);
  await refused({ envs: "staging" }, /envs must be a list of texts/);
  await refused(
    { project: "nope", kind: "slack", settings: { token: "a", channel: "b" } },
    /no such/,
  );
  for (const name of ["Slack", "email a@example.com"])
    assert.match((await slack(name))[1].error, /kept for a channel of the environment variables/);
  assert.deepEqual((await api("GET", "/channels"))[1], { channels: [], others: [mail.name] });
});

test("mail goes to one address, and stored channels are there after a restart", async (t) => {
  const smtp = { HOOFBEAT_SMTP_URL: "smtp://127.0.0.1:1", HOOFBEAT_EMAIL_FROM: "a@b.example" };
  const { store, api, slack, make, send, sent, ping } = await start(t, [], smtp);
  const add = (to: string) =>
    api("PUT", "/channels", { name: "Kim", kind: "email", settings: { to } });
  assert.match((await add("a@b.example, c@d.example"))[1].error, /a channel of its own/);
  assert.equal((await add("kim@example.com"))[1].to, "kim@example.com");
  await slack("#a");

  // The mail server isn't set any more.
  const later = make();
  t.mock.method(console, "error", () => undefined);
  const user = { name: "Sam", role: "admin" } as User;
  const again = channelSetup(store, later, {}, send);
  const { body } = await again.answer(user, new URLSearchParams());
  assert.match(body, /It can't send alerts: This also needs HOOFBEAT_SMTP_URL/);
  assert.deepEqual(await later.test(), {
    Kim: "Error: This also needs HOOFBEAT_SMTP_URL, HOOFBEAT_EMAIL_FROM.",
    "#a": "sent",
  });
  sent.splice(0);
  assert.equal((await ping("a", "fail")).length, 1);
  // Not only once a message is refused.
  assert.match((await problems(store, later)).found.join(), /A channel can't send alerts/);
  assert.deepEqual(later.unheard(), []);
  later.channels = later.channels.filter(({ name }) => name === "Kim");
  assert.equal(later.unheard()[0]?.name, "a");

  // A copy of the data alerts nobody.
  const copy = make();
  const off = channelSetup(store, copy, { ...smtp, HOOFBEAT_PAGE_CHANNELS: "False " }, send);
  const wrong = { HOOFBEAT_PAGE_CHANNELS: "no" };
  assert.throws(() => channelSetup(store, make(), wrong), /must be true or false/);
  assert.deepEqual(copy.channels, []);
  const tested = await off.answer(
    user,
    new URLSearchParams(),
    new URLSearchParams("action=test&id=2"),
  );
  assert.match(tested.body, /refused: HOOFBEAT_PAGE_CHANNELS=false turns it off/);
  await off.save({ name: "#a", settings: { token: SECRET, channel: "#a" } });
  assert.deepEqual(copy.channels, []);
  assert.match((await off.answer(user, new URLSearchParams())).body, /false turns it off/);
});

test("new settings are tried at once, and settings that can't be stored aren't used", async (t) => {
  const { store, answers, alerts, channels, slack, sent, ping, time } = await start(t);
  await slack("#a");
  answers.slack = { ok: false, error: "nope" };
  await ping("a", "fail");
  delete answers.slack;
  time.now -= 6 * 60_000;
  await alerts.deliver(time.now);
  assert.deepEqual(sent.splice(0), []);
  await slack("#a", { settings: { token: `${SECRET}2`, channel: "#a" } });
  await alerts.deliver(time.now);
  assert.equal(sent.splice(0).length, 1);

  // It was given up, which says nothing about the settings that came later.
  await store.write(() => store.run("UPDATE deliveries SET done = 5, error = 'nope'"));
  assert.deepEqual(alerts.failing(), []);
  await store.write(() => store.run("UPDATE deliveries SET done = ?", Date.now() + 1));
  assert.equal(alerts.failing().length, 1);

  // As on a full disk: all that is stored together is refused.
  const change = (channel: string) =>
    channels.save({ name: "#a", settings: { token: SECRET, channel } });
  const broken = store.write(() => {
    store.run("PRAGMA defer_foreign_keys = ON");
    store.run("INSERT INTO keys (key, project, created) VALUES ('x', 99, 1)");
  });
  const all = await Promise.allSettled([change("#b"), change("#c"), broken]);
  assert.deepEqual(
    all.map(({ status }) => status),
    Array(3).fill("rejected"),
  );
  await alerts.test("#a");
  assert.equal(sent.splice(0)[0]?.[0], "#a");
});

test("a thread that a full disk kept from being stored isn't used for new settings", async (t) => {
  const { store, api, slack, ping, answers, alerts, sent, tell, time } = await start(t);
  t.mock.method(console, "error", () => undefined);
  await slack("#a");
  const write = store.write.bind(store);
  answers.before = () => {
    delete answers.before;
    store.write = () => Promise.reject(new Error("disk full"));
    return Promise.resolve();
  };
  assert.equal((await ping("a", "fail")).length, 1);
  store.write = write;
  await api("PUT", "/channels", { name: "#a", settings: { token: SECRET, channel: "#b" } });
  time.now = Date.now() + 2 * 60_000;
  await alerts.deliver(time.now);
  assert.deepEqual(sent.splice(0), [], "it was sent already");
  assert.deepEqual(store.rows("SELECT * FROM threads"), []);
  await tell();
  assert.deepEqual(await ping("a", "ok"), [["#b", "a recovered"]]);
});

test("a channel whose job joins an alert later hears that it opened", async (t) => {
  const { store, slack, ping, tell, time } = await start(t);
  await slack("#all");
  await slack("#payouts", { jobs: ["payouts"] });
  assert.equal((await ping("a", "fail")).length, 1);
  time.now -= 5 * 60_000;
  assert.equal((await ping("payouts", "fail")).length, 2);
  assert.deepEqual(
    store
      .rows("SELECT channel, event, first FROM deliveries ORDER BY id")
      .map((row) => ({ ...row })),
    [
      { channel: "#all", event: "opened", first: 1 },
      { channel: "#all", event: "updated", first: 2 },
      { channel: "#payouts", event: "opened", first: 2 },
    ],
  );
  assert.deepEqual(await tell(), []);

  // One that comes when something only recovers got its first message then.
  const events = () =>
    store.rows("SELECT event FROM deliveries WHERE channel = '#late'").map((row) => row["event"]);
  await slack("#late");
  await ping("a", "ok");
  assert.deepEqual(events(), ["updated"]);
  time.now -= 15 * 60_000; // so that it still joins
  await ping("c", "fail");
  await ping("c", "ok");
  await ping("payouts", "ok");
  assert.deepEqual(events(), ["updated", "updated", "updated", "recovered"]);
});

test("the same settings again change nothing", async (t) => {
  const { store, slack, ping } = await start(t);
  await slack("#a");
  await ping("a", "fail");
  const all = () => JSON.stringify(store.rows("SELECT * FROM channels, threads"));
  const before = all();
  assert.match(before, /#a/);
  assert.equal((await slack("#a", { settings: { channel: "#a ", token: SECRET } }))[0], 200);
  assert.equal(all(), before);
  await slack("#a", { settings: { channel: "#b", token: SECRET } });
  assert.deepEqual(store.rows("SELECT * FROM threads"), []);
});

test("a space around a name that was sent makes no difference", async (t) => {
  const { ping, page, slack } = await start(t);
  await slack("#a", { jobs: ["backup "], envs: ["Live "] });
  assert.equal((await ping("backup ", "fail", "live ")).length, 1);
  assert.doesNotMatch((await page("/channels")).text, /No channel hears/);
});

test("a removed channel gets nothing, and one that takes its name starts afresh", async (t) => {
  const { store, api, page, slack, ping, answers, tell, time } = await start(t);
  await slack("#a");
  answers.slack = { ok: false, error: "nope" };
  await ping("a", "fail");
  delete answers.slack;
  assert.match((await page("/channels")).text, /Messages that wait for it: 1\. With new settings/);
  assert.equal((await api("DELETE", "/channels/1"))[0], 200);
  assert.equal((await api("DELETE", "/channels/1"))[0], 404);
  time.now += HOUR;
  assert.deepEqual(await tell(), []);
  await slack("#a");
  assert.deepEqual(await tell(), []);
  assert.equal(store.rows("SELECT * FROM deliveries").length, 0);
  assert.deepEqual(await ping("a", "ok"), [["#a", "a recovered"]]);

  // Another one with this name wasn't told what the old one was.
  await ping("a", "fail");
  await api("DELETE", "/channels/2");
  await slack("#a", { envs: ["staging"] });
  assert.deepEqual(await ping("a", "ok"), []);
});

test("the page adds, tests, changes and removes channels, and says what nobody hears", async (t) => {
  const { store, page, ping, tell, time, api, answers, sent } = await start(t);
  await ping("payouts", "fail", "staging");
  await ping("mine", "fail", "laptop");
  assert.match((await page("/channels")).text, /nobody is told/);
  const form = (await page("/channels?kind=slack")).text;
  assert.match(form, /name="set-token"/);

  const fields = { action: "add", kind: "slack", name: "Ops <1>", envs: "production\r\nqa\r\n" };
  const missing = await page("/channels", { ...fields, "set-channel": "#ops" });
  assert.equal(missing.status, 400);
  assert.match(missing.text, /This also needs token\./);
  assert.match(missing.text, /value="Ops &lt;1&gt;"/);
  const added = await page("/channels", { ...fields, "set-channel": "#ops", "set-token": SECRET });
  assert.deepEqual([added.status, added.to], [303, "/channels?done=saved"]);
  const again = await page("/channels", { ...fields, "set-channel": "#ops", "set-token": SECRET });
  assert.match(again.text, /a channel with this name already/);

  const { text } = await page("/channels");
  assert.match(text, /No channel hears about:\s+payouts \(staging\)\./);
  await tell(() => {
    const error = { time: time.now, kind: "error" as const, message: "x" };
    store.addEvents(1, [
      { ...error, env: "preview" },
      { ...error, env: "qa" },
    ]);
  });
  const { text: more } = await page("/channels");
  assert.match(more, /hears about:\s+errors \(preview\), payouts \(staging\)\./);
  assert.match(text, /slack to #ops\. Hears everything in production, qa\./);
  assert.equal((await page("/channels", { action: "test", id: "1" })).to, "/channels?done=sent");
  assert.equal(sent.at(-1)?.[0], "#ops");
  answers.slack = { ok: false, error: "not_in_channel" };
  assert.match((await page("/channels", { action: "test", id: "1" })).text, /not_in_channel/);
  delete answers.slack;

  await page("/channels", { action: "change", id: "1", envs: "", jobs: "payouts\npay, all" });
  const [, { channels }] = await api("GET", "/channels");
  assert.deepEqual([channels[0].envs, channels[0].jobs], [null, ["payouts", "pay, all"]]);
  // It is only for jobs now.
  assert.match(
    (await page("/channels")).text,
    /hears about:\s+errors \(preview\), errors \(qa\)\./,
  );
  assert.equal(
    (await page("/channels", { action: "delete", id: "1" })).to,
    "/channels?done=deleted",
  );
  assert.deepEqual((await api("GET", "/channels"))[1].channels, []);
});

test("a refused form keeps what was filled in, and changes no other form", async (t) => {
  const { store, page, api, slack } = await start(t);
  await store.write(() => (store.addProject("blog"), store.addProject("2")));
  await slack("#a", { envs: ["staging"], project: "blog" });
  const wrong = {
    action: "add",
    kind: "slack",
    name: "x",
    envs: "",
    jobs: "one\ntwo",
    project: "2",
  };
  const { text } = await page("/channels", wrong);
  assert.equal(text.match(/<option value="2" selected/g)?.length, 2);
  assert.match(text, /name="envs"[^>]*>\s*staging<\/textarea>/);
  assert.equal(text.match(/>\s*one\ntwo<\/textarea>/g)?.length, 1);

  // Its project is gone, which must not make it one for all projects.
  await page("/channels", { action: "change", id: "1", project: "" });
  await page("/channels", { action: "change", id: "1", project: "2" });
  assert.equal((await api("GET", "/channels"))[1].channels[0].project, 2, "not the one called 2");
  assert.equal((await api("PUT", "/channels", { name: "#a", project: "2" }))[1].project, 3);
  assert.equal((await api("PUT", "/channels", { name: "#a", project: "blog" }))[1].project, 2);
  await store.removeProject(2);
  assert.match((await page("/channels")).text, /<option value="2" selected>a deleted project</);
  await page("/channels", { action: "change", id: "1", envs: "qa", project: "2" });
  const [, { channels }] = await api("GET", "/channels");
  assert.deepEqual([channels[0].envs, channels[0].project], [["qa"], 2]);
  await page("/channels", { action: "change", id: "1", project: "" });
  assert.equal((await api("GET", "/channels"))[1].channels[0].project, null);
});

test("nothing is sent to a private address, unless a setting allows it", async (t) => {
  let asked = 0;
  const origin = await listen(t, (request, response) => {
    asked++;
    if (request.url === "/slow") return;
    if (request.url === "/away") response.writeHead(302, { location: "/" }).end();
    else if (request.url === "/busy") response.writeHead(429, { "retry-after": "7" }).end("{}");
    else {
      assert.match(request.headers["user-agent"] ?? "", /^Hoofbeat/);
      request.pipe(response);
    }
  });
  const ask = (address: string, isAllowed: boolean, names: string[] = [], ms = 5000) =>
    safeFetch(isAllowed, () => Promise.resolve(names))(address, {
      method: "POST",
      headers: { "x-a": "b" },
      body: '{"a":"é"}',
      redirect: "manual",
      signal: AbortSignal.timeout(ms),
    });
  const { port } = new URL(origin);
  for (const [address, names] of [
    [origin, []],
    [`http://[::1]:${port}`, []],
    [`http://2130706433:${port}`, []],
    [`http://hook.example:${port}`, ["127.0.0.1", "10.0.0.1"]],
    ["http://169.254.169.254/", []],
  ] as [string, string[]][])
    await assert.rejects(ask(address, false, names), /private address/, address);
  assert.equal(asked, 0);
  await assert.rejects(ask("http://169.254.169.254/", true), /private address/);

  const own = safeFetch(true);
  const init = { method: "POST" as const, headers: {}, body: "{}", redirect: "manual" as const };
  const found = await own(`http://localhost:${port}/`, {
    ...init,
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(found.status, 200, "a name of /etc/hosts");
  const answer = await ask(`http://hook.example:${port}/`, true, ["127.0.0.1"]);
  assert.deepEqual([answer.status, await answer.json()], [200, { a: "é" }]);
  assert.equal((await ask(`${origin}/away`, true)).status, 302);
  assert.equal((await ask(`${origin}/busy`, true)).headers.get("retry-after"), "7");
  await assert.rejects(ask(`${origin}/slow`, true, [], 100), { name: "TimeoutError" });
  await assert.rejects(ask("http://127.0.0.1:1", true), /can't be reached/);

  // A broken or strange answer neither stops Hoofbeat nor holds it up.
  const say = async (text: string) => {
    const raw = createRawServer((socket) => {
      socket.on("error", () => undefined).once("data", () => socket.end(text));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => raw.once("listening", resolve));
    t.after(() => raw.close());
    return ask(`http://127.0.0.1:${(raw.address() as AddressInfo).port}`, true, [], 300);
  };
  const start200 = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n";
  assert.equal((await say(`${start200}nonsense\r\n`)).status, 200);
  assert.equal((await say("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nabcdef")).status, 200);
  assert.equal((await say("HTTP/1.1 205 Reset\r\nContent-Length: 2\r\n\r\nok")).status, 205);
  await assert.rejects(say("HTTP/1.1 999 No\r\nContent-Length: 0\r\n\r\n"), /answered 999/);
  const other =
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
  await assert.rejects(say(other), { name: "TimeoutError" });

  // Readers see why an alert was refused, but not where it goes.
  const lost = safeFetch(false, (host) => Promise.reject(new Error(`${host} was not found`)));
  const hook = webhook("https://secret.example/x", "s", lost);
  const message = {
    id: "1",
    event: "test" as const,
    alert: 0,
    title: "",
    url: "",
    changes: [],
    jobs: [],
  };
  await assert.rejects(hook.send(message, undefined, 0), {
    message: "it can't be reached (no connection)",
  });
});
