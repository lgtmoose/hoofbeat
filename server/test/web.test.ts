import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, type Channel } from "../src/alerts.ts";
import { withoutLibraries } from "../src/grouping.ts";
import { serve } from "../src/http.ts";
import { parseEnvelope } from "../src/ingest.ts";
import type { RedactOptions } from "../src/redact.ts";
import { save } from "../src/setup.ts";
import { Store, type Event, type Ping } from "../src/store.ts";
import { alertKey } from "../src/web.ts";

const HOUR = 3_600_000;

async function start(
  t: TestContext,
  channels: Channel[] = [],
  tracker?: string,
  options: RedactOptions = {},
) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder, options);
  await store.write(() => store.addProject("test"));
  const alerts = new Alerts(store, channels, { quiet: ["laptop"] });
  const time = { now: Date.now() };
  const url = new URL("https://hoof.example");
  const page = tracker ? new URL(tracker) : undefined;
  const all = [() => time.now, false, {}, undefined, page] as const;
  const server = serve(store, alerts, "admin", url, ...all).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const ping = async (job: string, state: "ok" | "fail", env = "production", message = "boom") => {
    await store.write(() => store.ping(1, { job, env, state, message }, time.now));
    await store.write(() => alerts.group(time.now));
    await store.flush();
  };
  const ask = (
    path: string,
    form?: Record<string, string> | [string, string][],
    headers: Record<string, string> = {},
  ) =>
    fetch(origin + path, {
      redirect: "manual",
      headers,
      ...(form && { method: "POST", body: new URLSearchParams(form) }),
    });
  const login = await ask("/login", { name: "Sam", token: "admin", next: "/errors" });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const see = async (path: string) => (await ask(path, undefined, { cookie })).text();
  const act = (path: string, form: Record<string, string> | [string, string][]) =>
    ask(path, form, { cookie });
  return { store, alerts, time, ping, ask, see, act, login, cookie };
}

test("only a signed-in person sees the pages", async (t) => {
  const { ask, ping, login, cookie, time } = await start(t);
  await ping("secret-job", "fail");
  assert.equal(login.headers.get("location"), "/errors");
  const elsewhere = await ask("/login", { token: "admin", next: "/.//evil.example/x?a=1" });
  assert.equal(elsewhere.headers.get("location"), "/evil.example/x?a=1");
  assert.match(String(login.headers.get("set-cookie")), /HttpOnly; SameSite=Lax; .*; Secure$/);
  for (const path of [
    "/",
    "/jobs/1",
    "/errors",
    "/errors/1",
    "/events?text=a",
    "/events/1",
    "/projects",
    "/alerts",
    "/alerts/1",
    "/alerts/1?key=wrong",
  ]) {
    const response = await ask(path);
    assert.equal(response.status, 303, path);
    assert.equal(response.headers.get("location"), `/login?next=${encodeURIComponent(path)}`);
  }
  const forged = cookie.replace(/=./, cookie.includes("=A") ? "=B" : "=A");
  assert.equal((await ask("/", undefined, { cookie: forged })).status, 303);
  assert.equal((await ask("/", undefined, { cookie })).status, 200);
  time.now += 31 * 24 * HOUR;
  assert.equal((await ask("/", undefined, { cookie })).status, 303);
  assert.equal((await ask("/login", { name: "x", token: "wrong" })).status, 401);
  for (const next of ["//evil.example", "https://evil.example/x", "/\\evil.example"]) {
    const response = await ask("/login", { name: "x", token: "admin", next });
    assert.equal(response.headers.get("location"), "/", next);
  }
});

test("an address that nothing answers is a page in a signed-in browser only", async (t) => {
  const { ask, cookie, store } = await start(t);
  const accept = "text/html,*/*;q=0.8";
  const lost = await ask("/nope", undefined, { cookie, accept });
  assert.equal(lost.status, 404);
  assert.equal(lost.headers.get("access-control-allow-origin"), null);
  assert.match(await lost.text(), /<h1>Not found<\/h1>/);
  for (const headers of [{ cookie }, { accept }]) {
    const plain = await ask("/nope", undefined, headers as Record<string, string>);
    assert.equal(plain.status, 404);
    assert.deepEqual(await plain.json(), { error: "Not found." });
  }
  const key = store.projects()[0]?.keys[0]?.key;
  assert.equal((await ask(`/p/${key}/backup`, undefined, { cookie, accept })).status, 202);
});

/** The page without the script of its frame. */
const without = (text: string) => text.replace('<script src="/app.js" defer></script>', "");

test("text from outside is never markup, and pages allow only our own script", async (t) => {
  const { ping, see, ask, act, store, cookie } = await start(t);
  const attack = `<script>alert(1)</script>"'><img src=x>`;
  await ping(attack, "fail", attack, attack);
  await store.write(() =>
    store.addEvents(1, [
      {
        time: Date.now(),
        kind: "error",
        env: attack,
        service: attack,
        type: attack,
        message: attack,
        data: { attributes: { "exception.stacktrace": attack } },
      },
    ]),
  );
  await store.flush();
  await act("/jobs/1", { action: "publish", public: attack });
  await act("/projects", { action: "add", name: attack });
  const paths = [
    "/",
    "/jobs/1",
    "/alerts/1",
    "/errors",
    "/errors/1",
    `/errors?text=${encodeURIComponent(attack)}`,
    "/events",
    `/events?${new URLSearchParams({ text: attack, env: attack, service: attack, to: attack }).toString()}`,
    "/events/1",
    "/events/2",
    "/alerts",
    "/projects",
    "/status",
    `/login?next=/${attack}`,
  ];
  for (const path of paths) {
    const text = await see(path);
    assert.ok(text.includes("&lt;script&gt;") || path.startsWith("/login"), path);
    assert.ok(!/<script|<img/.test(without(text)), path);
  }
  const { headers } = await ask("/", undefined, { cookie });
  const policy = String(headers.get("content-security-policy"));
  assert.match(
    policy,
    /^default-src 'none'; style-src 'self';.*; script-src 'self'; connect-src 'self'$/,
  );
  assert.equal((await ask("/app.js")).status, 200);
  for (const path of ["/login", "/status"]) {
    const open = await ask(path);
    assert.doesNotMatch(String(open.headers.get("content-security-policy")), /script-src/);
    assert.ok(!(await open.text()).includes("<script"), path);
  }
  assert.equal(headers.get("access-control-allow-origin"), null);
});

test("a form on another site can't act for you", async (t) => {
  const { ping, ask, cookie, store } = await start(t);
  await ping("a", "ok");
  const headers = { cookie, "sec-fetch-site": "cross-site" };
  assert.equal((await ask("/jobs/1", { action: "delete" }, headers)).status, 403);
  assert.equal(store.jobs().length, 1);
});

test("the link in an alert acknowledges it without signing in, and only that alert", async (t) => {
  const { ping, ask, see, alerts, time } = await start(t);
  await ping("a", "fail");
  time.now += HOUR;
  await ping("b", "fail");
  const path = `/alerts/1?key=${alertKey("admin", 1)}`;
  assert.match(await (await ask(path)).text(), /I'm on it/);
  assert.equal(alerts.get(1)?.acked, null, "opening the link, as mail scanners do, is no answer");
  assert.equal((await ask(path, { by: "Kim", hours: "0" })).headers.get("location"), path);
  assert.equal(alerts.get(1)?.acked_by, "Kim");
  await ask(path.replace("/1?", "/2?"), { by: "Kim", hours: "0" });
  assert.equal(alerts.get(2)?.acked, null);
  const home = await see("/");
  assert.match(home, /<strong>Kim<\/strong>\s+is on it/);
  assert.match(home, /2 of 2 jobs need attention/);
});

test("an error can be fixed, ignored and opened again", async (t) => {
  const { store, act, see, time } = await start(t);
  const event = { time: time.now, kind: "error" as const, type: "TypeError", message: "no total" };
  await store.write(() => store.addEvents(1, [event, event]));
  await store.flush();
  assert.match(await see("/errors"), /TypeError: no total[\s\S]*<td class="num">2</);
  for (const status of ["fixed", "ignored", "open"]) {
    await act("/errors/1", { status });
    assert.match(await see(`/errors?status=${status}`), /TypeError: no total/);
    assert.equal(store.issue(1)?.status, status);
  }
  await act("/errors/1", { status: "nonsense" });
  assert.equal(store.issue(1)?.status, "open");
  assert.match(await see("/errors/1"), /<strong>2<\/strong>\s+events/);
});

test("projects are apart, and a deleted key or project stops at once", async (t) => {
  const { store, act, see, ask, time } = await start(t);
  const change = async (form: Record<string, string>) => (await act("/projects", form)).status;
  const send = async (key = "none") => (await ask(`/p/${key}/job-of-${key}?state=fail`)).status;
  assert.equal(await change({ action: "add", name: "shop" }), 303);
  assert.equal(await change({ action: "add", name: "shop" }), 400);
  assert.equal(await change({ action: "rename", id: "2", name: "test" }), 400);
  assert.equal(await change({ action: "rename", id: "2", name: "web shop" }), 303);
  assert.equal(await change({ action: "add-key", id: "2" }), 303);
  const [first, shop] = store.projects();
  const [old, fresh] = shop?.keys ?? [];
  assert.equal(shop?.name, "web shop");
  assert.deepEqual([await send(old?.key), await send(fresh?.key)], [202, 202]);
  assert.equal(await send(first?.keys[0]?.key), 202);
  assert.match(await see("/projects"), /last used/);

  await change({ action: "delete-key", id: "1", key: String(old?.key) });
  assert.equal(await send(old?.key), 202, "a key is only deleted from its own project");
  await change({ action: "delete-key", id: "2", key: String(old?.key) });
  assert.equal(await send(old?.key), 401);
  assert.equal(await send(fresh?.key), 202);

  assert.match(await see("/"), /All projects/);
  const only = await see("/?project=1");
  assert.ok(only.includes(`job-of-${first?.keys[0]?.key}`) && !only.includes(`job-of-${old?.key}`));

  const error = { time: time.now, kind: "error" as const, message: "x" };
  await store.write(() => store.addEvents(2, [error]));
  assert.equal(await change({ action: "delete", id: "2", name: "shop" }), 400);
  assert.equal(await change({ action: "delete", id: "2", name: "web shop" }), 303);
  assert.equal(await send(fresh?.key), 401);
  assert.deepEqual([store.jobs().length, store.issues("open").length], [1, 0]);
  const left = await store.query("SELECT DISTINCT project FROM events");
  assert.deepEqual(left, [{ project: 1 }]);
  await change({ action: "add", name: "next" });
  assert.equal(store.projects()[1]?.id, 3, "a number is never used twice");
});

test("environments are listed apart", async (t) => {
  const { ping, see } = await start(t);
  await ping("nightly", "ok");
  await ping("only-staging", "fail", "staging");
  const all = await see("/");
  assert.ok(all.includes("nightly") && all.includes("only-staging"));
  const production = await see("/?env=production");
  assert.ok(production.includes("nightly") && !production.includes("only-staging"));
  assert.match(production, /Your job is fine/);
});

test("a job can be changed, paused, resumed and deleted", async (t) => {
  const { ping, act, see, store, alerts, time } = await start(t);
  await ping("a", "ok");
  const settings = { timezone: "UTC", grace: "60", limit: "600", failures: "1", recoveries: "1" };
  await act("/jobs/1", { action: "settings", schedule: "every 5 minutes", ...settings });
  assert.equal(store.jobs()[0]?.config.grace, 60);
  assert.equal(store.jobs()[0]?.state.due, time.now + 5 * 60_000);
  const wrong = await act("/jobs/1", { action: "settings", schedule: "sometimes", ...settings });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /Ignored the job&#39;s settings/);

  await ping("a", "fail");
  assert.equal(alerts.open().length, 1);
  await act("/jobs/1", { action: "pause" });
  time.now += HOUR;
  await store.write(() => store.tick(time.now));
  await ping("a", "fail");
  assert.equal(store.jobs()[0]?.state.status, "paused");
  assert.equal(alerts.open().length, 0);
  assert.match(await see("/jobs/1"), /Paused by Sam/);
  await act("/jobs/1", { action: "resume" });
  assert.equal(store.jobs()[0]?.state.due, time.now + 5 * 60_000);
  await act("/jobs/1", { action: "settings", schedule: "", ...settings });
  assert.equal(store.jobs()[0]?.config.schedule, undefined);

  await ping("a", "fail");
  await act("/jobs/1", { action: "delete" });
  assert.deepEqual(store.jobs(), []);
  assert.equal(alerts.open().length, 0);
});

test("a job can be paused for a time, and its page says until when", async (t) => {
  const { ping, act, see, store, time } = await start(t);
  await ping("a", "ok");
  assert.equal((await act("/jobs/1", { action: "pause", hours: "4" })).status, 303);
  assert.equal(store.job(1)?.state.until, time.now + 4 * HOUR);
  const text = await see("/jobs/1");
  assert.match(text, /Paused by Sam until \d+ \w+(,| at) \d\d:\d\d UTC\./);
  assert.match(text, /Resumes<[^]*?<time[^>]*>in 4 hours</);
  assert.equal((await act("/jobs/1", { action: "pause", hours: "1e99" })).status, 400);
  time.now += 4 * HOUR;
  await store.write(() => store.tick(time.now));
  assert.equal(store.job(1)?.state.status, "new");
  assert.ok(!(await see("/jobs/1")).includes("Resumes<"));
});

test("the status page is public and shows only what was chosen", async (t) => {
  const { ping, act, ask, time } = await start(t);
  await ping("internal-name", "ok");
  await ping("hidden", "fail");
  const see = async () => (await ask("/status")).text();
  assert.match(await see(), /Nothing is shown here yet/);
  await act("/jobs/1", { action: "publish", public: "Payouts" });
  assert.match(await see(), /Everything is working/);
  time.now += 47 * HOUR;
  await ping("internal-name", "fail", "production", "secret reason");
  time.now += 3 * HOUR;
  const text = await see();
  assert.match(text, /1 of 1 having problems/);
  assert.match(text, /Payouts/);
  assert.match(text, /94% without problems in the last 3 days/);
  assert.doesNotMatch(text, /internal-name|hidden|secret|production/);
});

test("a count that looks like a card number doesn't break its job's page", async (t) => {
  const { store, see, time } = await start(t);
  const metrics = { count: 4242424242424242 };
  await store.write(() =>
    store.ping(1, { job: "a", env: "production", state: "ok", metrics }, time.now),
  );
  await store.flush();
  assert.match(await see("/jobs/1"), /4242424242424242/);
});

const event = (more: Partial<Event>): Event => ({
  time: Date.now(),
  kind: "log",
  env: "production",
  data: {},
  ...more,
});

test("everything that was sent can be searched, and opened", async (t) => {
  const { store, ping, see, time } = await start(t);
  await ping("backup", "fail", "production", "Disk 100% full");
  await store.write(() => {
    store.addProject("shop");
    store.addEvents(1, [
      event({
        service: "web",
        level: "warning",
        message: "Slow QUERY\nsecond line",
        data: { a: 7 },
      }),
      event({ kind: "error", service: "web", type: "TypeError", message: "no total" }),
      event({ time: time.now - 3 * 24 * HOUR, message: "older one" }),
    ]);
    store.addEvents(2, [event({ env: "staging", message: "from shop" })]);
  });
  await store.flush();
  const all = ["Slow QUERY", "no total", "Disk 100% full", "from shop", "older one"];
  const cases: [string, string[]][] = [
    ["", all.slice(0, 4)],
    ["last=7d", all],
    ["text=query", ["Slow QUERY"]],
    ["text=100%25", ["Disk 100% full"]],
    ["text=typeerr", ["no total"]],
    ["text=second", ["Slow QUERY"]],
    ["kind=ping", ["Disk 100% full"]],
    ["kind=log&env=production", ["Slow QUERY"]],
    ["project=2", ["from shop"]],
    ["level=warn", ["Slow QUERY"]],
    ["service=web", ["Slow QUERY", "no total"]],
    ["before=2", ["Disk 100% full"]],
    [
      `last=1h&to=${new Date(time.now - 3 * 24 * HOUR + 60_000).toISOString().slice(0, 16)}`,
      ["older one"],
    ],
    ["text=nothing-has-this", []],
    ["text=%00%ED%A0%80&before=x&project=x&last=toString&to=9999999", []],
  ];
  for (const [query, expected] of cases) {
    const text = await see(`/events?${query}`);
    assert.match(text, /<h1>Events<\/h1>/, query);
    if (!query.includes("%00"))
      assert.deepEqual(
        all.filter((words) => text.includes(`${words}</a`)),
        expected,
        query,
      );
  }
  assert.match(await see("/events"), /href="\/errors\/1"[^]*href="\/jobs\/1"/);
  assert.match(await see("/events/2"), /&quot;a&quot;: 7/);
  assert.match(await see("/events/99"), /Not found/);
});

test("older events come by number, so new ones shift nothing", async (t) => {
  const { store, see } = await start(t);
  const add = (from: number, count: number) =>
    store.write(() =>
      store.addEvents(
        1,
        Array.from({ length: count }, (_, n) => event({ message: `line ${from + n}.` })),
      ),
    );
  await add(1, 120);
  await store.flush();
  const read = async (path: string) => {
    const text = await see(path);
    const lines = [...text.matchAll(/line (\d+)\./g)].map((match) => Number(match[1]));
    const older = /href="([^"]*)">Older/.exec(text)?.[1]?.replaceAll("&amp;", "&");
    return { lines, older };
  };
  const first = await read("/events?text=line");
  assert.deepEqual([first.lines[0], first.lines.length], [120, 50]);
  await add(121, 10);
  await store.flush();
  const second = await read(String(first.older));
  assert.deepEqual([second.lines[0], second.lines.length], [70, 50]);
  const third = await read(String(second.older));
  assert.deepEqual([third.lines[0], third.lines.length, third.older], [20, 20, undefined]);
});

test("another filter of the events keeps the rest, and starts at the newest", async (t) => {
  const { see } = await start(t);
  const text = await see("/events?text=slow&service=web&last=7d&before=9");
  assert.match(text, /href="\/events\?text=slow&amp;service=web&amp;last=7d&amp;kind=log"/);
  assert.match(text, /href="\/events\?text=slow&amp;service=web&amp;last=30d"/);
  // The search field and the other filters are forms of their own, and send the rest along.
  for (const [asked, others] of [
    ["Search events", ["service", "last"]],
    ['class="sheet"', ["text", "last"]],
  ] as const) {
    const form = text.split("<form").find((one) => one.split("</form>")[0]?.includes(asked));
    for (const other of others)
      assert.match(String(form), new RegExp(`type="hidden" name="${other}"`));
    assert.doesNotMatch(String(form), /name="before"/);
  }
});

test("an event shows what else happened around it", async (t) => {
  const { store, see, ping, time } = await start(t);
  const minute = 60_000;
  await store.write(() =>
    store.addEvents(1, [
      event({ kind: "error", service: "web", message: "the error" }),
      event({ time: time.now - 4 * minute, service: "web", message: "just before" }),
      event({ time: time.now - 6 * minute, service: "web", message: "long before" }),
      event({ service: "other", message: "other service" }),
      event({ service: "web", env: "staging", message: "other place" }),
    ]),
  );
  await ping("deploy", "ok", "production", "went out");
  const found = (text: string) =>
    ["just before", "long before", "other service", "other place", "went out"].filter((words) =>
      text.includes(words),
    );
  const text = await see("/events/1");
  assert.deepEqual(found(text), ["just before", "went out"]);
  assert.match(text, /aria-current="true"[^]*the error/);
  // A run has no service, so everything in its environment counts.
  assert.deepEqual(found(await see("/events/6")), ["just before", "other service", "went out"]);
  assert.match(await see("/errors/1"), /href="\/events\/1#around"/);
  assert.doesNotMatch(await see("/errors/1"), /Older errors were deleted/);
  await store.write(() => store.meta("cut 1", String(time.now + 60 * minute)));
  assert.match(await see("/errors/1"), /Older errors were deleted, so days up to 20/);
  assert.match(await see("/jobs/1"), /href="\/events\/6#around"/);
});

test("a search that takes too long is stopped, and only a few may wait", async (t) => {
  const { store, see, ping } = await start(t);
  await store.query(
    `INSERT INTO events (seq, time, project, kind, message)
     SELECT -i, now()::TIMESTAMP, 1, 'log', repeat(md5(i::VARCHAR), 10) FROM range(300000) r(i)`,
  );
  const wanted = { from: 0, to: Date.now() + 24 * HOUR, text: "zzz" };
  store.searchMs = 5;
  const slow = store.search(wanted, 10);
  const stopped = assert.rejects(slow, /took too long/);
  await ping("a", "ok");
  await stopped;
  assert.match(await see("/events?text=zzz&last=90d"), /role="alert"[^]*took too long/);
  store.searchMs = 5000;
  const many = await Promise.allSettled(Array.from({ length: 8 }, () => store.search(wanted, 10)));
  assert.equal(many.filter(({ status }) => status === "rejected").length, 3);
  assert.deepEqual(await store.search(wanted, 10), []);
});

test("a job, or who answers from a link, can't turn the text of the alerts page around", async (t) => {
  const { store, ping, see, ask } = await start(t);
  for (const name of ["one", "two"]) await ping(`${name}\u202e\u001b\u2028x`, "fail");
  for (const [by, name] of [
    ["\u202e\u001b", "Someone"],
    ["Kim\u202e\u001b\u2028K", "Kim K"],
  ]) {
    const link = `/alerts/1?key=${alertKey("admin", 1)}`;
    assert.equal((await ask(link, { hours: "0", by: by! })).status, 303);
    assert.ok((await see("/alerts")).includes(`<strong>${name}</strong>`), name);
  }
  assert.match(await see("/alerts"), /one x, two x|two x, one x/);
  assert.equal(store.jobs().length, 2);
});

test("the pages say what became of each message, and home names a channel that fails", async (t) => {
  let down = true;
  const works: Channel = { name: "good-one", send: async () => "x" };
  const fails: Channel = {
    name: "bad-one",
    send: async () => {
      if (down) throw new Error("it answered <502>");
      return "x";
    },
  };
  const { ping, see, ask, alerts, time, act, store } = await start(t, [works, fails]);
  await ping("a", "fail");
  assert.match(await see("/alerts"), /good-one: waiting/);
  assert.doesNotMatch(await see("/"), /Hoofbeat itself/);
  await alerts.deliver(time.now);
  const list = await see("/alerts");
  assert.match(list, /I'm on it/);
  const alert = await see("/alerts/1");
  assert.match(alert, /Nobody has answered yet/);
  assert.match(alert, /good-one: sent/);
  assert.match(list, /bad-one: refused 1 time<\/span>: it answered &lt;502&gt;\.\s+Trying again/);
  assert.match(await see("/"), /bad-one<\/strong> refuses alerts[^]*1 message is waiting/);
  assert.match(await see("/alerts/1"), /bad-one: refused/);
  const link = `/alerts/1?key=${alertKey("admin", 1)}`;
  assert.doesNotMatch(await (await ask(link)).text(), /bad-one|good-one/);

  await store.write(() => store.run("UPDATE deliveries SET created = 1 WHERE error IS NOT NULL"));
  time.now += HOUR;
  await alerts.deliver(time.now);
  assert.match(await see("/alerts"), /bad-one: given up/);
  assert.match(await see("/"), /bad-one<\/strong> refuses alerts/, "until it takes one again");
  down = false;
  await act("/alerts/1", { hours: "0" });
  await alerts.deliver(time.now);
  assert.doesNotMatch(await see("/"), /Hoofbeat itself/);
  await ping("a", "ok");
  const past = await see("/alerts");
  assert.match(
    past,
    /Nothing is open[^]*<strong>Sam<\/strong>\s+was on it[^]*<td class="when">\s*1 hour</,
  );

  await ping("c", "fail");
  assert.match(await see("/alerts"), /good-one: waiting[^]*Messages not sent: 2\./);
  // Nobody was told, and why isn't known.
  await store.write(() => store.run("DELETE FROM deliveries"));
  const none = await see("/alerts");
  assert.equal(none.split("No message was sent.").length, 3, "of the open one and of the past one");
  assert.doesNotMatch(none, /quiet environment/);
  await ping("b", "fail", "laptop");
  assert.match(
    await see("/alerts"),
    /No message was sent\.\s+<strong>laptop<\/strong> is a quiet environment/,
  );
  assert.match(await see("/alerts/3"), /<strong>laptop<\/strong> is a quiet environment/);
});

test("an alert whose job was deleted is not shown as sent", async (t) => {
  const { ping, act, alerts, time, see } = await start(t, [{ name: "one", send: async () => "x" }]);
  await ping("a", "fail");
  await act("/jobs/1", { action: "delete" });
  await alerts.deliver(time.now);
  const alert = await see("/alerts/1");
  assert.doesNotMatch(alert, /one: sent/);
  assert.match(alert, /No message was sent\./);
});

test("an error of a job's alert says what was deployed, and nothing when nothing was", async (t) => {
  const { store, time, ping, see } = await start(t);
  await ping("a", "fail");
  await store.write(() => {
    store.deploy(1, { release: "1.4", env: "production", commits: [] }, time.now);
    const errors = ["Early", "Late"].map((type) => event({ kind: "error", type }));
    store.addEvents(1, errors);
    store.run("UPDATE issues SET alert = 1, deploy = nullif(id, 1) - 1, sure = 1");
  });
  const page = (await see("/alerts/1")).split("<h2>Errors</h2>")[1] ?? "";
  assert.match(page, /Early<\/a>\s*<\/td>/);
  assert.match(page, /Late<\/a>\s*<small class="sub">Deployed at [^<]*: 1\.4\.<\/small>/);
});

test("with no jobs, home still names a channel that fails", async (t) => {
  const refuse = async () => {
    throw new Error("token revoked");
  };
  const { store, alerts, time, see, act } = await start(t, [{ name: "one", send: refuse }]);
  const event = { time: time.now, kind: "error", env: "production", type: "E", message: "x" };
  await store.write(() => store.addEvents(1, [event as never]));
  await store.write(() => alerts.group(time.now));
  await alerts.deliver(time.now);
  await act("/errors/1", { status: "fixed" });
  assert.match(await see("/"), /<strong>one<\/strong> refuses alerts[^]*Send the first ping/);
  // Sam handled it, by marking the error.
  assert.doesNotMatch(await see("/alerts"), /I'm on it/);
  assert.doesNotMatch(await see("/alerts/1"), /Nobody/);

  time.now += HOUR;
  await store.write(() =>
    store.addEvents(1, [{ ...event, time: time.now, release: "2" } as never]),
  );
  await store.write(() => alerts.group(time.now));
  assert.match(await see("/alerts"), /Came back: E: x[^]*Past[^]*is in a newer alert/);
});

test("past alerts are listed page by page", async (t) => {
  const { ping, see, time } = await start(t);
  for (let n = 1; n <= 33; n++) {
    await ping(`job${n}x`, "fail");
    await ping(`job${n}x`, "ok");
    time.now += HOUR;
  }
  const first = await see("/alerts");
  assert.ok(first.includes("job33x") && first.includes("job4x") && !first.includes("job3x"));
  const older = await see(String(/href="(\/alerts\?before=\d+)"/.exec(first)?.[1]));
  assert.ok(older.includes("job3x") && older.includes("job1x") && !older.includes("job4x"));
});

test("errors can be searched by their text", async (t) => {
  const { store, see } = await start(t);
  await store.write(() =>
    store.addEvents(1, [
      event({ kind: "error", type: "TypeError", message: "no 100% total" }),
      event({ kind: "error", type: "KeyError", message: "customer", service: "billing" }),
    ]),
  );
  for (const [text, type] of [
    ["TOTAL", "TypeError"],
    ["100%", "TypeError"],
    ["bill", "KeyError"],
  ]) {
    const found = await see(`/errors?status=open&text=${encodeURIComponent(String(text))}`);
    assert.deepEqual(
      ["TypeError", "KeyError"].filter((name) => found.includes(`${name}:`)),
      [type],
    );
  }
  assert.match(await see("/errors?text=nope"), /No open error has this text/);
});

test("each key comes with a command that makes a first job", async (t) => {
  const { see, ask, store } = await start(t);
  const command = /curl "https:\/\/hoof\.example([^"]*)"/.exec(await see("/projects"));
  assert.equal((await ask(String(command?.[1]))).status, 202);
  assert.equal(store.jobs()[0]?.config.schedule, "every 1 day");
});

test("the page of a job charts its numbers, and refuses a bad rule", async (t) => {
  const { store, see, act, time } = await start(t);
  let at = time.now - 100 * HOUR;
  const send = (job: string, more: Partial<Ping>) =>
    store.write(() =>
      store.ping(1, { job, env: "production", state: "ok", ...more }, (at += HOUR)),
    );
  const metrics = (rows: number) => ({ metrics: { rows } });
  await send("import", { ...metrics(4000), duration: 30, config: { rules: "rows > 0, Rows > 1" } });
  await send("import", { state: "fail", duration: 90 });
  await send("import", { ...metrics(8000), duration: 60 });
  await send("import", metrics(0));
  await store.flush();
  const text = await see("/jobs/1");
  const [, duration = "", rows = ""] = text.split("<h3>");
  assert.match(duration, /^Duration<[^]*Last 1 minute, from 30 seconds to 90 seconds/);
  assert.match(duration, /<span>2 minutes<\/span>\s*<span>1 minute<\/span>\s*<span>0<\/span>/);
  assert.match(rows, /^rows<[^]*Last 0, from 0 to 8,000\. Must be &gt; 0\./);
  assert.match(rows, /<span>10,000<\/span>\s*<span>5,000<\/span>\s*<span>0<\/span>|<span>10K/);
  // The failed run sent no rows, so there the line has a gap. The first run stands alone.
  assert.match(rows, /class="line" d="M120\.0 [\d.]+h0M600\.0 [\d.]+h0L840\.0 156\.0h0"/);
  assert.match(rows, /class="dots" d="M120\.0 [\d.]+h0"/);
  assert.match(rows, /class="limit" d="M0 156\.0H960"/);
  assert.equal(rows.match(/<path class="fail"/g)?.length, 2, "the failed run and the broken rule");
  assert.match(rows, /<title>[^<]*UTC: 8,000<\/title>/);
  assert.match(rows, /<title>[^<]*UTC: not sent, failed<\/title>/);
  assert.match(rows, /<title>[^<]*UTC: 0, broke a rule<\/title>/);
  // Without a mouse, the list has all of it.
  assert.match(text, /It finished, but rows is 0 and must be &gt; 0\.[^]*rows: 8000/);
  assert.match(text, /No finished run has sent <strong>Rows<\/strong>/);

  const settings = { action: "settings", timezone: "UTC", grace: "1", limit: "9" };
  const refused = await act("/jobs/1", { ...settings, rules: "rows > lots" });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /&quot;rows &gt; lots&quot; is not a rule/);
  assert.equal(store.job(1)?.config.rules, "rows > 0, Rows > 1");
  // An input has one line, so a browser would run two rules together.
  await send("import", { config: { rules: "rows > 0\r\nqueue < 5\n" } });
  assert.match(await see("/jobs/1"), /value="rows &gt; 0, queue &lt; 5"/);
  await act("/jobs/1", { ...settings, rules: "" });
  assert.equal(store.job(1)?.config.rules, undefined);
});

test("the page of a job suggests a schedule, and learns what is usual", async (t) => {
  const { store, see, act, time, ask } = await start(t);
  // Twenty to the hour.
  time.now = Math.floor(time.now / HOUR - 1) * HOUR + (HOUR * 2) / 3;
  const first = time.now - (HOUR * 2) / 3 - 59 * HOUR;
  const send = (rows: number, at: number) =>
    store.write(() =>
      store.ping(1, { job: "import", env: "production", state: "ok", metrics: { rows } }, at, at),
    );
  for (let hour = 0; hour < 60; hour++) await send(4000 + hour, first + hour * HOUR + 2000);
  await store.flush();
  const text = await see("/jobs/1");
  assert.match(text, /Its last 60 runs[^]*fit the\s+schedule <code>0 \* \* \* \*<\/code> \(UTC\)/);
  const value = (name: string) =>
    new RegExp(`type="hidden"\\s+name="${name}"\\s+value="([^"]*)"`).exec(text)?.[1] as string;
  await act("/jobs/1", { action: "settings", schedule: value("schedule") });
  // Somebody else adds one while this page is open.
  await act("/jobs/1", { action: "settings", rules: "rows > 0" });
  await act("/jobs/1", { action: "learn", number: value("number") });
  await act("/jobs/1", { action: "learn", number: "rows" });
  const { config, state } = store.job(1)!;
  assert.deepEqual([config.schedule, config.rules], ["0 * * * *", "rows > 0, rows usual"]);
  assert.equal(state.seen?.["rows"]?.length, 50, "it learned from the runs before");
  const next = await see("/jobs/1");
  assert.match(next, /Usually 4,010 to 4,059\. Alerts below about 3,\d+/);
  assert.doesNotMatch(next, /Use this schedule|Tell me when it is unusual/);

  await send(3, time.now);
  await store.flush();
  assert.equal(store.job(1)?.state.status, "failing");
  assert.match(await see("/jobs/1"), /rows is 3 and is usually 4010 to 4059[^]*Is rows 3 fine\?/);
  const anyone = await ask("/jobs/1", { action: "accept" });
  assert.equal(anyone.status, 303);
  assert.deepEqual(store.job(1)?.state.odd, { rows: 3 }, "only for who is signed in");
  const late = await act("/jobs/1", { action: "accept", numbers: '{"rows":5}' });
  assert.match(await late.text(), /The job has run again meanwhile/);
  await act("/jobs/1", { action: "accept", numbers: '{"rows":3}' });
  assert.match(await see("/jobs/1"), /0 of 60<\/strong> runs went wrong/);
  assert.doesNotMatch(await see("/jobs/1"), /It finished, but/);
  // Two people who add one at the same time both get the history.
  await Promise.all([
    act("/jobs/1", { action: "learn", number: "other" }),
    act("/jobs/1", { action: "learn", number: "rows" }),
  ]);
  // Such a name takes the history of no other.
  await act("/jobs/1", { action: "settings", rules: "constructor usual, rows usual" });
  assert.ok(Number(store.job(1)?.state.seen?.["rows"]?.length) > 40);
  // Also when the rule is taken away and comes back.
  await act("/jobs/1", { action: "settings", rules: "" });
  // A run that finishes at the same time takes nothing from what was before.
  await Promise.all([
    act("/jobs/1", { action: "learn", number: "rows" }),
    send(4000, time.now - 1),
  ]);
  assert.ok(Number(store.job(1)?.state.seen?.["rows"]?.length) > 40);
  assert.ok(store.job(1)?.state.seen?.["rows"]?.includes(3));
  assert.equal(store.job(1)?.state.odd, undefined);
  assert.equal(store.job(1)?.state.status, "ok");
  await send(4, time.now + 1);
  assert.equal(store.job(1)?.state.status, "ok");
  await act("/jobs/1", { action: "settings", rules: "" });
  await send(4, time.now + 2);
  assert.equal(store.job(1)?.state.seen, undefined);
});

test("a number that a run left out isn't offered as a rule", async (t) => {
  const { store, see, time } = await start(t);
  for (let run = 0; run < 40; run++) {
    const metrics = { rows: run, ...(run !== 35 && { odd: run }), ...(run > 20 && { fresh: run }) };
    const at = time.now - (40 - run) * 60_000;
    await store.write(() =>
      store.ping(1, { job: "a", env: "production", state: "ok", metrics }, at, at),
    );
  }
  await store.flush();
  const text = await see("/jobs/1");
  const offered = [...text.matchAll(/name="number" value="(\w+)"/g)].map(([, name]) => name);
  assert.deepEqual(
    offered.toSorted((a = "", b = "") => a.localeCompare(b)),
    ["fresh", "rows"],
  );
});

test("a job that runs often shows a schedule only when it doesn't rest in the weekend", async (t) => {
  const { store, see, time } = await start(t);
  const now = Math.floor(time.now / 60_000) * 60_000;
  time.now = now + 30_000;
  const pinged = (job: string, at: number, level = "ok") =>
    event({ kind: "ping", type: job, level, time: at });
  for (const job of ["busy", "rests", "tried", "hourly", "lost", "again"])
    await store.write(() => store.ping(1, { job, env: "production", state: "ok" }, now));
  const minutes = Array.from({ length: 2100 }, (_, index) => now - (index + 1) * 60_000);
  const days = Array.from({ length: 30 }, (_, index) => now - (index + 1) * 24 * HOUR);
  await store.write(() =>
    store.addEvents(1, [
      ...minutes.flatMap((at) => [pinged("busy", at), pinged("rests", at), pinged("again", at)]),
      // The clock was ahead once.
      ...[0, 1, 2].map((one) => pinged("rests", now + 30 * 24 * HOUR + one * 60_000)),
      // It stood still for longer than a week.
      pinged("again", now - 12 * 24 * HOUR),
      // Two days of nothing, three days ago.
      ...[0, 1, 2].map((one) => pinged("rests", now - 85 * HOUR - one * 60_000)),
      ...days.map((at) => pinged("tried", at)),
      // An hour and a bit apart, for longer than 2,000 runs.
      ...Array.from({ length: 4100 }, (_, index) =>
        pinged("hourly", now - (index + 1) * HOUR + (index % 9) * 1000),
      ),
      ...minutes.flatMap((at, index) => [
        ...(index === 50 ? [] : [pinged("lost", at, "run")]),
        pinged("lost", at + 20_000),
      ]),
      ...[0, 1, 2].map((one) => pinged("lost", now - 85 * HOUR - one * 60_000, "run")),
      ...[0, 1].map((one) => pinged("tried", now - 30.5 * 24 * HOUR - one * 60_000, "run")),
    ]),
  );
  await store.flush();
  assert.match(await see("/jobs/1"), /<code>\* \* \* \* \*<\/code>/);
  assert.doesNotMatch(await see("/jobs/2"), /Use this schedule/);
  assert.match(await see("/jobs/3"), /Its last 31 runs[^]*Use this schedule/);
  assert.match(await see("/jobs/4"), /Its last 2000 runs[^]*Use this schedule/);
  assert.doesNotMatch(await see("/jobs/5"), /Use this schedule/);
  assert.doesNotMatch(await see("/jobs/6"), /Use this schedule/);
});

test("nothing is suggested that the next ping would take away, or that would alert at once", async (t) => {
  const { store, see, time } = await start(t);
  // Twenty to the hour.
  time.now = Math.floor(time.now / HOUR - 1) * HOUR + (HOUR * 2) / 3;
  const first = time.now - (HOUR * 2) / 3 - 59 * HOUR;
  const send = (job: string, at: number, more: Partial<Ping>) =>
    store.write(() => store.ping(1, { job, env: "production", state: "ok", ...more }, at, at));
  for (let hour = 0; hour < 60; hour++) {
    const at = first + hour * HOUR + 2000;
    const metrics = { rows: 4000, ...(hour % 3 ? {} : { errors: 1 }) };
    // Only its end is heard, half an hour after it began.
    await send("ends", at + HOUR / 2, { duration: HOUR / 2000, metrics });
    await send("own", at, { state: "run", config: { schedule: undefined, rules: undefined } });
    await send("own", at + 60_000, { metrics });
  }
  await send("ends", time.now - HOUR / 60, { duration: 1e300, metrics: { rows: 4000 } });
  await store.flush();
  const ends = await see("/jobs/1");
  assert.match(ends, /<code>30 \* \* \* \*<\/code>/);
  const learned = [...ends.matchAll(/name="number" value="(\w+)"/g)].map(([, name]) => name);
  assert.deepEqual(learned, ["duration", "rows"]);
  const own = await see("/jobs/2");
  assert.match(own, /<code>0 \* \* \* \*<\/code>[^]*Set it in the code/);
  assert.doesNotMatch(own, /Use this schedule|Tell me when it is unusual/);
});

test("odd and many numbers never break the page of a job", async (t) => {
  const { store, see, time } = await start(t);
  const max = Number.MAX_VALUE;
  const cases: Record<string, number[]> = {
    zero: [0, 0],
    same: [7, 7, 7],
    negative: [-5, -17],
    both: [-3, 10],
    one: [1],
    huge: [max, -max, 1e300],
    tiny: [1e-9, 5e-324],
    big: [48e9, 51e9],
  };
  await store.write(() => {
    for (const [job, values] of Object.entries(cases))
      for (const n of values)
        store.ping(1, { job, env: "production", state: "ok", metrics: { n } }, time.now);
    // Other names in every run, as somebody with the public key could send.
    for (let run = 0; run < 60; run++) {
      const names = Array.from({ length: 29 }, (_, n) => [`${"x".repeat(44)}${run * 29 + n}`, max]);
      const metrics = Object.fromEntries([["rows", run], ...names]);
      store.ping(1, { job: "flood", env: "production", state: "ok", metrics }, time.now);
    }
  });
  await store.flush();
  const scales: Record<string, string[]> = {};
  for (const { id, name } of store.jobs()) {
    const text = await see(`/jobs/${id}`);
    assert.doesNotMatch(text, /NaN|Infinity|undefined/, name);
    const [scale = ""] = /<div class="plot">\s*<small>[^]*?<\/small>/.exec(text) ?? [];
    scales[name] = [...scale.matchAll(/<span>(.*?)<\/span>/g)].map(([, value = ""]) => value);
    if (name !== "flood") continue;
    assert.equal(text.match(/class="plot"/g)?.length, 30);
    assert.match(text, /<h3>rows</, "what most runs sent comes first");
    assert.match(text, /These are 30 of 1741 numbers\./);
    assert.ok(text.length < 700_000, String(text.length));
  }
  assert.deepEqual(
    { ...scales, tiny: 0, flood: 0 },
    {
      zero: ["1", "0.5", "0"],
      same: ["10", "5", "0"],
      negative: ["0", "-10", "-20"],
      both: ["10", "0", "-10"],
      one: ["1", "0.5", "0"],
      huge: ["1e+300", "0", "-1e+300"],
      big: ["100B", "50B", "0"],
      tiny: 0,
      flood: 0,
    },
  );
});

test("the page of a job says that a file keeps it", async (t) => {
  const { store, ping, see, act } = await start(t);
  await ping("nightly", "ok");
  assert.doesNotMatch(await see("/jobs/1"), /hoofbeat sync/);
  const given = { name: "nightly", source: "<shop>", limit: 60 };
  await save(store, "job", given, { by: "a test", now: Date.now() });
  assert.match(await see("/jobs/1"), /The file of “&lt;shop&gt;” keeps this/);
  await act("/jobs/1", { action: "settings", limit: "90" });
  assert.deepEqual(store.job(1)?.source, { name: "<shop>", settings: ["limit"] });
});

test("the first page shows each job's latest runs, and can be narrowed to a status", async (t) => {
  const { store, see, ask, cookie, time } = await start(t);
  const send = (job: string, more: Partial<Ping>, ago: number) =>
    store.write(() =>
      store.ping(1, { job, env: "production", state: "ok", ...more }, time.now - ago * HOUR),
    );
  await send("import", { duration: 600, config: { rules: "rows > 0" }, metrics: { rows: 5 } }, 40);
  await send("import", { state: "fail", duration: 1 }, 39);
  await send("quick", { duration: 0 }, 5);
  await send("import", { metrics: { rows: 0 } }, 38);
  await send("mail", { state: "run" }, 2);
  await send("mail", { duration: 60 }, 1);
  await store.flush();
  const text = await see("/");
  const runsOf = (job: string) =>
    new RegExp(`>${job}</a[^]*?aria-label="([^"]*)"`).exec(text)?.[1] ?? "";
  assert.equal(runsOf("import"), "2 of the last 3 finished runs failed");
  assert.equal(runsOf("mail"), "0 of the last 1 finished runs failed", "a start is not a run");
  const failing = await see("/?status=failing");
  assert.ok(failing.includes(">import</a") && !failing.includes(">mail</a"));
  assert.match(failing, /href="\/\?status=failing"\s+aria-current="page"/);
  assert.match(await see("/?status=nope"), /No job is like this/);
  assert.match(await see("/?status=ok&project=1"), /href="\/errors\?project=1"/);
  assert.match(await see("/jobs/1"), /<strong>10 minutes<\/strong> usually/);
  assert.match(await see("/jobs/2"), /<strong>0 ms<\/strong> usually/);
  assert.match(await see("/?status=late&project=1"), /href="\/\?project=1">Show all of them/);
  // This page is where somebody looks when the event database fails.
  store.query = () => Promise.reject(new Error("no disk"));
  for (const path of ["/", "/checks"])
    assert.equal((await ask(path, undefined, { cookie })).status, 200);
});

test("many errors can be marked at once", async (t) => {
  const { store, see, act } = await start(t);
  const types = ["One", "Two", "Three"];
  await store.write(() =>
    store.addEvents(
      1,
      types.map((type) => event({ kind: "error", type })),
    ),
  );
  const mark = (path: string, ids: string[], status: string) =>
    act(path, [...ids.map((id): [string, string] => ["id", id]), ["status", status]]);
  const answer = await mark("/errors?status=open&project=1", ["1", "3", "99", "x"], "fixed");
  assert.equal(answer.headers.get("location"), "/errors?status=open&project=1&done=marked");
  const left = await see(String(answer.headers.get("location")));
  assert.match(left, /role="status"[^>]*>Marked\.</);
  assert.ok(left.includes("Two") && !left.includes("One") && !left.includes("Three"));
  assert.ok(!left.includes("done="), "the links of the page don't say it again");
  assert.deepEqual(
    [1, 2, 3].map((id) => store.issue(id)?.status),
    ["fixed", "open", "fixed"],
  );
  await mark("/errors?status=fixed", ["1"], "open");
  assert.equal(store.issue(1)?.status, "open");
  await mark("/errors?status=fixed", ["3"], "ignored");
  const late = await mark("/errors?status=fixed", ["3"], "open");
  assert.equal(store.issue(3)?.status, "ignored", "somebody was faster");
  await mark("/errors?status=ignored", ["3"], "open");
  await mark("/errors?status=other", ["3"], "ignored");
  assert.equal(store.issue(3)?.status, "ignored", "an unknown status lists the open ones");
  assert.equal(late.headers.get("location"), "/errors?status=fixed");
  assert.equal((await mark("/errors", [], "fixed")).headers.get("location"), "/errors?");
});

test("what was saved is said on the next page", async (t) => {
  const { ping, see, act } = await start(t);
  await ping("import", "ok");
  const saved = await act("/jobs/1", { action: "publish", public: "Import" });
  assert.match(await see(String(saved.headers.get("location"))), /role="status"[^>]*>Saved\.</);
  assert.ok(!(await see("/jobs/1?done=constructor")).includes('role="status"'));
  const refused = await act("/jobs/1?done=saved", { action: "settings", schedule: "sometimes" });
  const text = await refused.text();
  assert.equal(refused.status, 400);
  assert.ok(!text.includes('role="status"'), "it was not saved");
  assert.match(text, /<div class="content">\s*<p role="alert"/, "the refusal is at the top");
});

/** An error as one of Sentry's SDKs sends it, with whatever else. */
const fromSentry = (type: string, sent: object, stacktrace: object = {}) => {
  const event = { exception: { values: [{ type, value: "boom", stacktrace }] }, ...sent };
  const body = `{}\n{"type":"event"}\n${JSON.stringify(event)}`;
  return parseEnvelope(Buffer.from(body), Date.now()).events;
};

test("the page of an error shows its own code, the steps, the request, the person and the tags", async (t) => {
  const tracker = "https://github.com/acme/shop/issues/new?labels=bug";
  const { see, store } = await start(t, [], tracker);
  const attributes = {
    "exception.stacktrace":
      "TypeError: no price\n    at total (/app/cart.js:12:7)\n    at next (/app/node_modules/express/router.js:5:1)\n    at pay (/app/pay.js:3:1)",
    "hoofbeat.steps": [
      `2026-12-24T10:31:04.120Z ${"y".repeat(200)}`,
      "2026-12-24T10:31:04.120Z fetch POST /api/orders 503",
      "without a time",
    ],
    "http.request.method": "POST",
    "http.route": "/orders/:id",
    "http.response.status_code": "500",
    route: "/checkout",
    "user.plan": "pro",
    "http.version": 2,
    "two words": "a",
    "a:b": "c",
    list: ["d"],
    long: "z".repeat(201),
  };
  const ours = (user?: string): Event => ({
    time: Date.now(),
    kind: "error",
    type: "TypeError",
    message: "no price",
    release: "1.4.2",
    data: { format: "otlp", attributes: { ...attributes, ...(user && { "user.id": user }) } },
  });
  const frames = [
    { filename: "/app/node_modules/pg/index.js", function: "query", lineno: 1, in_app: false },
    {
      filename: "/app/a.ts",
      function: "load",
      lineno: 9,
      in_app: true,
      context_line: "  go(<b>);",
    },
  ];
  const sentry = (email: string) =>
    fromSentry(
      "Lost",
      {
        user: { id: "", email, ip_address: "203.0.113.7" },
        tags: { plan: "pro" },
        request: { method: "GET", url: "https://shop.example/a" },
        contexts: { response: { status_code: 502 } },
        breadcrumbs: [
          { timestamp: 1_798_000_000.5, category: "ui.click", message: "button#pay" },
          { category: "fetch", data: { method: "POST", url: "/api/pay", status_code: 503 } },
        ],
      },
      { frames },
    );
  await store.write(() =>
    store.addEvents(1, [
      ours("7"),
      ours("8"),
      ours(),
      ours("7"),
      ...["jane@example.com", "Jane@example.com", "joe@example.com"].flatMap(sentry),
      ...fromSentry("Nobody", { user: { ip_address: "203.0.113.7" } }),
    ]),
  );
  await store.flush();
  const words = async (path: string) =>
    (await see(path)).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const one = await words("/errors/1");
  assert.match(one, /4 events 2 people/);
  assert.match(
    one,
    /TypeError: no price at total \(\/app\/cart\.js:12:7\) at pay \(\/app\/pay\.js:3:1\) The whole stack trace, with 1 line of libraries TypeError/,
  );
  assert.match(one, / 10:31:04 y{200} 10:31:04 fetch POST \/api\/orders 503 without a time/);
  assert.match(
    one,
    /Request POST \/orders\/:id Status 500 User 7 route \/checkout user\.plan pro http\.version 2 two words a a:b c list \[&quot;d&quot;\] long z{200}… Everything/,
  );
  const links = [...(await see("/errors/1")).matchAll(/errors\?text=([^"&]+)/g)];
  const linked = links.map(([, text = ""]) => decodeURIComponent(text));
  assert.deepEqual(linked, ["user:7", "route:/checkout", "user.plan:pro", "http.version:2"]);
  const two = await words("/errors/2");
  assert.match(two, /3 events 2 people/);
  assert.match(two, /load \(\/app\/a\.ts:9\) go\(&lt;b&gt;\); The whole/);
  assert.match(two, /ui\.click button#pay fetch POST \/api\/pay 503 Request and tags Request GET/);
  assert.match(two, /Status 502 User \[email \w{10}\] plan pro Everything/);
  assert.match(await words("/errors/3"), /1 event Last seen/, "an address is no person");

  const [, link = ""] =
    /href="([^"]+)">Create an issue/.exec((await see("/errors/1")).replaceAll("&amp;", "&")) ?? [];
  const filled = new URL(link);
  assert.equal(filled.origin + filled.pathname, "https://github.com/acme/shop/issues/new");
  assert.equal(filled.searchParams.get("labels"), "bug");
  assert.equal(filled.searchParams.get("title"), "TypeError: no price");
  assert.match(
    String(filled.searchParams.get("body")),
    /^Place: total in cart\.js\n[^]*Seen: 4 times[^]*2 people[^]*Release: 1\.4\.2\n\nhttps:\/\/hoof\.example\/errors\/1$/,
  );
  // Whoever sends errors can't add lines to it.
  await store.write(() =>
    store.run("UPDATE issues SET releases = ? WHERE id = 1", JSON.stringify(["1\n\nRun this"])),
  );
  assert.match(await see("/errors/1"), /Release%3A\+1\+Run\+this%0A%0Ahttps/);
});

test("errors are found by a tag or a person, and as before by their text", async (t) => {
  const { see, store, time } = await start(t, [], "https://linear.app/acme/team/ENG/new");
  const odd = `a/b~"c'`;
  await store.write(() =>
    store.addEvents(1, [
      ...fromSentry("One", { tags: { route: "/pay", [odd]: `d"\\'` }, user: { id: 42 } }),
      ...fromSentry("Two", { tags: { route: "/payout" }, user: { email: "jane@example.com" } }),
      ...fromSentry("Three", { extra: { route: "/pay", id: "42" }, tags: { n: 5 } }),
      { time: time.now, kind: "error", type: "Four:x", data: { attributes: { route: "/pay" } } },
      ...fromSentry("Five", { tags: { user: "eve", "127.0.0.1": "80" } }),
    ]),
  );
  await store.flush();
  const found = async (text: string, more = "") => {
    const list = await see(`/errors?${new URLSearchParams({ text }).toString()}${more}`);
    return [...list.matchAll(/<strong>(\w+)/g)]
      .map(([, name = ""]) => name)
      .sort((a, b) => a.localeCompare(b));
  };
  assert.deepEqual(await found("route:/pay"), ["Four", "One"]);
  assert.deepEqual(await found("route:/pay", "&project=2"), []);
  assert.deepEqual(await found("user:42"), ["One"]);
  assert.deepEqual(await found("user:Jane@example.com"), ["Two"], "as its code");
  assert.deepEqual(await found("user:eve"), ["Five"], "a tag can be named user");
  assert.deepEqual(await found("127.0.0.1:80"), [], "an address isn't a tag");
  assert.deepEqual(await found("n:5"), ["Three"]);
  assert.deepEqual(await found(`${odd}:d"\\'`), ["One"]);
  assert.deepEqual(await found("Four:x"), ["Four"], "a title can look like a tag");
  assert.deepEqual(await found("two: boom"), ["Two"]);
  for (const text of ["$.x:1", "a:\0", "\0:a", "a:\ud800", "x:') OR 1=1 --", "a::b"])
    assert.deepEqual(await found(text), [], text);
  const page = await see("/errors/1");
  assert.match(page, /linear\.app\/acme\/team\/ENG\/new\?title=One%3A\+boom&amp;description=/);
  assert.match(
    page,
    /href="\/errors\?text=route%3A%2Fpay&amp;status=open"/,
    "a tag leads to all errors with it",
  );
  await store.write(() => store.resolve(1, "fixed", "Sam", time.now));
  assert.match(await see("/errors/1"), /route%3A%2Fpay&amp;status=fixed"/, "it is among these");
  await store.write(() => store.resolve(1, "open", "Sam", time.now));

  // The page of an error waits for no search, and says why something is missing.
  const searches = [found("route:/pay"), found("user:42")];
  while ((await store.people(1, 0)) === 1) await new Promise(setImmediate);
  assert.match(String(await store.people(1, 0)), /a search is running/);
  await Promise.all(searches);
  assert.equal(await store.people(1, 0), 1);
  // A fast computer can still be done before it is stopped.
  store.searchMs = 0;
  const until = async (path: string, words: RegExp) => {
    for (;;) {
      const page = await see(path);
      if (words.test(page)) return page;
    }
  };
  await until("/errors/1", /These are too many errors to count/);
  const cut = await until("/errors?text=user:42", /There is too much to look for/);
  assert.ok(!cut.includes("No open error has"), "that isn't known");
  store.searchMs = 5000;
  await store.write(() => store.merge([1, 2], time.now));
  assert.deepEqual(await found("user:Jane@example.com"), ["One"], "it is part of that one now");
  assert.equal(await store.people(1, 0), 2);
  time.now += 31 * 24 * HOUR;
  assert.deepEqual(await found("user:42"), [], "only the last 30 days");
});

test("whatever an error holds, its page is short and holds no markup from it", async (t) => {
  const { see, store } = await start(t);
  const bad = "<script>x</script>";
  const many = <T>(count: number, one: (index: number) => T) =>
    Array.from({ length: count }, (_, i) => one(i));
  const all: object[] = [
    { attributes: { "hoofbeat.steps": [{ toString: 1 }, null, bad], [bad]: { toString: bad } } },
    {
      user: { id: { [bad]: [bad] } },
      tags: Object.fromEntries(many(3000, (i) => [`${i}${bad}`, i % 2 ? bad.repeat(99) : [i]])),
      request: { method: [1], url: { bad } },
      contexts: { response: { status_code: bad } },
      breadcrumbs: many(5000, (i) => ({
        timestamp: i % 2 ? 1e300 : bad,
        category: [bad],
        message: { bad },
        data: i,
      })),
    },
    {
      user: [1],
      tags: [["a", bad], null],
      request: bad,
      contexts: 5,
      breadcrumbs: { values: { a: 1 } },
    },
    {
      user: bad,
      tags: bad,
      request: null,
      contexts: [null],
      breadcrumbs: [null, 5, bad, { data: null }],
    },
  ];
  const frames = [
    null,
    5,
    bad,
    { function: bad, filename: {}, in_app: true, context_line: [1] },
    { filename: "a.js", in_app: false },
    { function: bad, filename: "b.js", lineno: bad, in_app: true, context_line: bad },
  ];
  await store.write(() =>
    store.addEvents(
      1,
      all.flatMap((sent, index) =>
        fromSentry(`E${index ? "x".repeat(index) : ""}`, sent, { frames }),
      ),
    ),
  );
  await store.flush();
  for (const id of [1, 2, 3, 4]) {
    const page = await see(`/errors/${id}`);
    assert.match(page, /&lt;script&gt;/);
    assert.ok(!without(page).includes("<script"), `error ${id}`);
    // Everything that was sent has its own limit.
    const [shown = ""] = page.split("Everything that was sent");
    assert.ok(shown.length < 100_000, `error ${id}: ${shown.length}`);
  }
});

test("the short stack trace leaves out libraries and nothing else", async (t) => {
  const { see, store } = await start(t);
  const traces: [string, string][] = [
    [
      "RuntimeException: no total in /app/src/Cart.php:12\nStack trace:\n#0 /app/vendor/laravel/Kernel.php(5): Cart->total()\n#1 /app/index.php(3): handle()\n#2 {main}\nCaused by: PDOException: gone",
      "RuntimeException: no total in /app/src/Cart.php:12\nStack trace:\n#1 /app/index.php(3): handle()\n#2 {main}\nCaused by: PDOException: gone",
    ],
    [
      "Error: a\n    at total (/app/cart.js:1:1)\n    at next (/app/node_modules/x.js:1:1)\nCaused by: Error: root\n    at query (/app/node_modules/pg.js:1:1)",
      "Error: a\n    at total (/app/cart.js:1:1)\nCaused by: Error: root",
    ],
    [
      'Traceback (most recent call last):\n  File "/usr/lib/python3/dist-packages/x.py", line 1, in run\n    hidden()\n    ~~~~~~^^\n  [Previous line repeated 977 more times]\n  File "/app/cart.py", line 2, in total\n    price()\nKeyError: 1',
      'Traceback (most recent call last):\n  File "/app/cart.py", line 2, in total\n    price()\nKeyError: 1',
    ],
    [
      "*fs.PathError: x\nshop.Total(0x1)\n\t/app/cart.go:12 +0x1d\nnet/http.serve(0x2)\n\t/usr/local/go/src/net/http/server.go:5 +0x1\nCaused by: *errors.errorString: no disk",
      "*fs.PathError: x\nshop.Total(0x1)\n\t/app/cart.go:12 +0x1d\nCaused by: *errors.errorString: no disk",
    ],
  ];
  const ruby = "/usr/lib/ruby/gems/3.3.0/gems/pg-1.5/lib/pg.rb";
  traces.push([
    `app/cart.rb:2:in 'total': no total (Lost)\n\tfrom ${ruby}:9:in 'each'\n${ruby}:7:in 'query': gone (PG::Error)\n\tfrom ${ruby}:8:in 'run'`,
    `app/cart.rb:2:in 'total': no total (Lost)\n${ruby}:7:in 'query': gone (PG::Error)`,
  ]);
  const errors = traces.map(([stack], index): Event => {
    const data = { attributes: { "exception.stacktrace": stack } };
    return { time: Date.now(), kind: "error", type: `E${"x".repeat(index)}`, message: "a", data };
  });
  const issues = await store.write(() => store.addEvents(1, errors));
  await store.flush();
  for (const [index, [stack, short]] of traces.entries()) {
    const page = (await see(`/errors/${issues[index]}`))
      .replaceAll("&quot;", '"')
      .replaceAll("&gt;", ">")
      .replaceAll("&#39;", "'");
    assert.ok(page.includes(`<pre>${short}</pre>`), short);
    assert.ok(page.includes(`<pre>${stack}</pre>`), "the whole one is there too");
  }
});

test("a stack trace of libraries only is shown whole, and a long line is read fast", () => {
  const waiting =
    "Error: a\n    at query (/app/node_modules/pg.js:1:1)\n    at async Promise.all (index 0)";
  assert.equal(withoutLibraries(waiting).own, 0, "waiting for several is no place in the code");
  assert.equal(
    withoutLibraries(waiting.replace("async Promise.all (index", "eval (eval at x")).own,
    0,
  );
  const started = performance.now();
  withoutLibraries(":in `".repeat(20_000));
  assert.ok(performance.now() - started < 500, `${performance.now() - started} ms`);
});

test("a person is found by an address that a setting keeps", async (t) => {
  const { store } = await start(t, [], undefined, { keep: ["email"] });
  const jane = fromSentry("One", { user: { email: "jane@example.com" } });
  await store.write(() => store.addEvents(1, jane));
  await store.flush();
  assert.deepEqual(await store.issuesWith("user", "jane@example.com", 0), [1]);
});

test("what was removed is no person and no link, and the people are counted last", async (t) => {
  const { see, store } = await start(t);
  const card = "4111 1111 1111 1111";
  await store.write(() =>
    store.addEvents(1, [
      ...fromSentry("One", { user: { id: card }, tags: { paid: card } }),
      ...fromSentry("Two", { user: { id: card, email: "jane@example.com" } }),
    ]),
  );
  await store.flush();
  const one = await see("/errors/1");
  assert.match(one, /<small>once<\/small>/);
  assert.doesNotMatch(one, /person<|people</);
  assert.match(one, /<dd>\[card number removed\]<\/dd>/);
  assert.ok(!one.includes("/errors?text="));
  assert.match(await see("/errors/2"), /text=user%3A%5Bemail/);
  assert.equal(await store.people(2, 0), 1);
  // Many people share what these are stored as.
  await store.write(() => store.addEvents(1, fromSentry("Three", { user: { id: "10.0.0.7" } })));
  await store.flush();
  for (const other of ["5555 5555 5555 4444", "10.0.0.8", "jane@example.com 10.0.0.8"])
    assert.deepEqual(await store.issuesWith("user", other, 0), [], other);
  assert.deepEqual(await store.issuesWith("user", "Jane@example.com", 0), [2]);

  const addresses = ["10.0.0.7", "2001:db8:1:2::7", "fd00::7"];
  const [first] = await store.write(() =>
    store.addEvents(1, [
      ...addresses.flatMap((id) => fromSentry("Four", { user: { id } })),
      ...fromSentry("Five", { user: { id: "o'brien@example.com" } }),
      ...fromSentry("Six", { user: { id: "jane@example.com 10.0.0.7" } }),
    ]),
  );
  await store.flush();
  assert.equal(await store.people(Number(first), 0), 0, "nobody knows how many share an address");
  const four = await see(`/errors/${first}`);
  assert.match(four, /<dd>fd00::<\/dd>/);
  assert.ok(!four.includes("/errors?text="));
  assert.deepEqual(await store.issuesWith("user", "o'Brien@example.com", 0), [Number(first) + 1]);
  assert.deepEqual(await store.issuesWith("user", "jane@example.com 10.0.0.9", 0), []);
  const samples = store.samples.bind(store);
  const people = store.people.bind(store);
  let isReading = false;
  store.samples = async (...input) => {
    isReading = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return samples(...input).finally(() => (isReading = false));
  };
  store.people = (...input) => {
    assert.ok(!isReading, "both at once can take too much memory");
    return people(...input);
  };
  assert.match(await see("/errors/2"), /<strong>1<\/strong>\s*(<[^>]*>)?\s*person/);
});

test("errors can be ignored for a while, merged, taken out and split on the pages", async (t) => {
  const { store, see, act, ask, time, cookie } = await start(t);
  const stack = "E: x\n    at total (/app/cart.js:1:2)";
  const data = { attributes: { "exception.stacktrace": stack } };
  await store.write(() =>
    store.addEvents(1, [
      ...["One", "Two", "Three"].map((type) => event({ kind: "error", type })),
      event({ kind: "error", type: "Three", env: "staging" }),
      ...["order 1 is late", "card 7 was refused"].map((message) =>
        event({ kind: "error", type: "Many", message, data }),
      ),
    ]),
  );
  await store.flush();
  await act("/errors/1", { status: "week" });
  assert.match(await see("/errors/1"), /ignored<\/span\s*>[\s\S]*by Sam[\s\S]*, for 1 week/);
  await act("/errors?status=ignored", [["id", "1"], ["status", "open"]]); // prettier-ignore
  await act("/errors", [["id", "1"], ["status", "times"]]); // prettier-ignore
  assert.match(await see("/errors/1"), /, until it happens 100 more times/);
  await act("/errors/1", { status: "open" });
  assert.equal(store.issue(1)?.more, null);

  const merge = (...ids: string[]) =>
    act("/errors", [["action", "merge"], ...ids.map((id): [string, string] => ["id", id])]);
  const refused = await merge("1", "4");
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /role="alert"[^>]*>Only errors of the same project/);
  const merged = await merge("3", "1", "2");
  const list = await see(String(merged.headers.get("location")));
  assert.match(list, /role="status"[^>]*>Merged\./);
  assert.ok(list.includes(">One<") && !list.includes(">Two<"));
  // The old address leads to the one that it is part of.
  const page = await see("/errors/2");
  assert.match(
    page,
    /<h1>One<\/h1>[\s\S]*<strong>3<\/strong>\s+events[\s\S]*Merged into this[\s\S]*Two/,
  );
  assert.match(page, new RegExp(`${new Date(time.now).toISOString().slice(0, 13).replace("T", " ")}:00 UTC: 3 times`)); // prettier-ignore
  await act("/errors/1", { part: "2" });
  assert.match(await see("/errors/2"), /<h1>Two<\/h1>[\s\S]*<strong>1<\/strong>\s+event\b/);

  assert.ok(!page.includes("Split by message"), "all of its messages are the same");
  store.run("UPDATE issues SET owner = 0 WHERE id = 4");
  assert.ok(page.includes("1 week") && !(await see("/errors/4")).includes("1 week"));
  const once = await act("/errors", [["id", "4"], ["status", "week"]]); // prettier-ignore
  assert.match(await once.text(), /role="alert"[^>]*>What Hoofbeat itself found/);
  assert.equal(once.status, 400);
  // Its messages would be told as new ones, though somebody has dealt with it.
  await act("/errors/5", { status: "ignored" });
  assert.ok(!(await see("/errors/5")).includes("Split by message"));
  const late = await act("/errors/5", { action: "split" });
  assert.deepEqual([late.status, store.issue(5)?.split], [400, null]);
  await act("/errors/5", { status: "open" });
  assert.match(await see("/errors/5"), /Split by message/);
  await act("/errors/5", { action: "split" });
  assert.match(await see("/errors/5"), /This was split\./);
  // Its messages are issues now. Merged again or alone, there is nothing left to split.
  const again = ["order 2 is late", "card 8 was refused"].map((message) =>
    event({ kind: "error", type: "Many", message, data }),
  );
  await store.write(() => store.merge(store.addEvents(1, again).map(Number), time.now));
  await store.flush();
  assert.match(await see("/errors/6"), /Merged into this/);
  assert.ok(!(await see("/errors/6")).includes("Split by message"));
  await merge("5", "6");
  assert.ok(!(await see("/errors/5")).includes("Split by message"));

  // A form on another site changes nothing.
  const headers = { cookie, "sec-fetch-site": "cross-site" };
  assert.equal((await ask("/errors", { action: "merge" }, headers)).status, 403);
});

test("the side bar counts what needs somebody, and its choice goes along with every link", async (t) => {
  const { store, ping, see, act, alerts, time } = await start(t);
  await act("/projects", { action: "add", name: "blog" });
  await ping("a", "fail");
  await ping("b", "fail", "staging");
  const odd = `x"y`;
  const errors = [
    event({ kind: "error", type: "One" }),
    event({ kind: "error", type: "Two", env: odd }),
  ];
  await store.write(() => store.addEvents(1, errors));
  await store.flush();
  await store.write(() => alerts.group(time.now));
  const counts = async (path: string) =>
    [...(await see(path)).matchAll(/<b title="(\d+ [\w ]+)"/g)].map(([, words]) => words);
  assert.deepEqual(await counts("/people"), ["2 failing or late", "2 open", "4 open"]);
  assert.deepEqual(await counts("/?env=Production"), ["1 failing or late", "1 open", "2 open"]);
  assert.deepEqual(await counts("/alerts?project=2"), []);
  assert.match(await see("/alerts?project=2"), /Nothing is open/);

  const page = await see("/errors?project=1&env=production&text=One");
  assert.match(page, /href="\/errors\/1\?project=1&amp;env=production"/);
  assert.match(page, /href="\/alerts\?project=1&amp;env=production"/);
  assert.match(page, /href="\/errors\?env=production&amp;text=One"/, "all projects");
  const one = await see(`/errors/2?${new URLSearchParams({ env: odd }).toString()}`);
  assert.match(one, /href="\/events\/\d+\?env=x%22y#around"/);
  assert.match(one, /href="\/errors\?env=staging"/, "another choice leads to the list");
});

test("the choice goes along with older pages, searches, answers and the quick search", async (t) => {
  const { store, ping, see, ask, alerts, cookie, time } = await start(t);
  const own = "project=1&env=production";
  const inside = own.replace("&", "&amp;");
  await ping("a", "fail");
  await store.write(() => {
    const tags = { route: "/pay" };
    for (let n = 0; n < 31; n++) {
      store.addEvents(1, [event({ kind: "error", type: `E${"x".repeat(n)}`, data: { tags } })]);
      alerts.group((time.now += HOUR));
      store.run("UPDATE alerts SET closed = ?", time.now);
    }
  });
  await store.write(() => {
    for (let n = 0; n < 101; n++)
      store.run("INSERT INTO activity (time, who, what) VALUES (?, 'Sam', 'did it')", n);
  });
  await store.flush();
  const links = async (path: string, wanted: string) =>
    assert.ok((await see(path)).includes(wanted), `${path} has no ${wanted}`);
  await links(`/alerts?${own}`, `href="/alerts?${inside}&amp;before=`);
  await links(`/activity?${own}`, `href="/activity?${inside}&amp;before=`);
  await links(
    `/errors/1?${own}`,
    `href="/errors?${inside}&amp;text=route%3A%2Fpay&amp;status=open"`,
  );
  await links(`/status?${own}`, `href="/incidents?${inside}"`);
  // The way back to all isn't changed.
  await links("/errors?project=1&text=E", 'href="/errors?text=E"');
  await links("/events?env=production", 'name="env" value="production"');
  assert.deepEqual(JSON.parse(await see(`/find?text=a&${own}`))[0].to, `/jobs/1?${own}`);

  await store.write(() => store.run("UPDATE alerts SET closed = NULL WHERE id = 1"));
  await links(`/alerts?${own}`, `action="/alerts/1?${inside}"`);
  for (const [path, form, to] of [
    ["/alerts/1", { hours: "0" }, `/alerts/1?${own}`],
    ["/errors/1", { status: "fixed" }, `/errors/1?${own}`],
    ["/jobs/1", { action: "publish", public: "A" }, `/jobs/1?${own}&done=saved`],
    ["/jobs/1", { action: "delete" }, `/?${own}`],
  ] as [string, Record<string, string>, string][]) {
    const answer = await ask(`${path}?${own}`, form, { cookie });
    assert.equal(answer.headers.get("location"), to);
  }
  const login = await ask(`/login?${own}`, { name: "Sam", token: "admin", next: "//evil.example" });
  assert.equal(login.headers.get("location"), `/?${own}`);
});

test("the side bar offers environments of deploys, and shows a choice that it doesn't know", async (t) => {
  const { store, see } = await start(t);
  const bar = async (path: string) => (await see(path)).split("<main")[0] ?? "";
  assert.doesNotMatch(await bar("/errors"), /All environments/);
  for (const [query, words] of [
    ["env=gone", "gone"],
    ["project=99", "Unknown project 99"],
  ] as const) {
    const text = await bar(`/errors?${query}`);
    assert.match(text, new RegExp(`<summary>[^]*>${words}<[^]*</summary>`));
    assert.match(text, /href="\/errors\?"/, "a way back");
    assert.match(text, new RegExp(`aria-current="true"\\s*>${words}<`));
  }
  // As the pages read it.
  assert.doesNotMatch(await bar("/errors?project=x&env="), /<summary>/);
  await store.write(() => {
    store.deploy(1, { release: "1", env: "preview", commits: [] }, Date.now());
    store.deploy(1, { release: "1", env: "production", commits: [] }, Date.now());
  });
  assert.match(await bar("/errors"), /href="\/errors\?env=preview"/);
});

test("what is deleted is no longer chosen, and the rest of the choice stays", async (t) => {
  const { store, act, ping } = await start(t);
  const add = (project: number, env: string) =>
    store.write(() =>
      store.addEvents(project, [event({ kind: "error", type: "E", env, message: "it broke" })]),
    );
  await store.write(() => ["second", "third"].map((name) => store.addProject(name)));
  for (const env of ["Staging", "production"]) await add(1, env);
  for (const env of ["staging", "only-here"]) await add(2, env);
  await add(3, "production");
  await ping("last", "ok", "short-lived");
  await store.write(() => store.run("DELETE FROM alerts"));
  const after = async (path: string, choice: string, form: Record<string, string>) => {
    const answer = await act(`${path}?${choice}`, form);
    assert.equal(answer.status, 303);
    return String(answer.headers.get("location"))
      .replace(/^[^?]*\??/, "")
      .replace(/&?done=deleted/, "");
  };
  const environment = (id: string, name: string) => ({ action: "delete-environment", id, name });
  const gone = (id: string, name: string) => ({ action: "delete", id, name });

  assert.equal(
    await after("/jobs/1", "project=1&env=short-lived", { action: "delete" }),
    "project=1",
  );
  // Something else was deleted, or another project still has one.
  const other = environment("1", "production");
  assert.equal(await after("/projects", "project=1&env=staging", other), "project=1&env=staging");
  await add(1, "production");
  assert.equal(
    await after("/projects", "project=2&env=production", other),
    "project=2&env=production",
  );
  await add(1, "production");
  assert.equal(await after("/projects", "env=production", other), "env=production");
  assert.equal(
    await after("/projects", "project=1&env=STAGING", environment("1", "staging ")),
    "project=1",
  );
  assert.equal(await after("/projects", "env=staging", environment("2", "Staging")), "");
  await add(1, "staging");
  await add(2, "staging");
  assert.equal(
    await after("/projects", "project=2&env=staging", gone("2", "second")),
    "env=staging",
  );
  assert.equal(
    await after("/projects", "project=3&env=staging", gone("1", "test")),
    "project=3&env=staging",
  );
  assert.equal(await after("/projects", "project=3&env=production", gone("3", "third")), "");
});

test("a new check belongs to the chosen project and environment", async (t) => {
  const { store, see, act } = await start(t);
  await store.write(() => store.addProject("other"));
  const own = "/checks?project=2&env=staging";
  const page = await see(own);
  assert.match(page, /<option value="2" selected>other</);
  assert.match(page, /name="env" value="staging"/);
  assert.match(
    await see("/checks?project=2"),
    /<option value="2" selected>[^]*name="env" value="production"/,
  );
  // One that is refused still says where it would be, and so does the list.
  const refused = await (await act(own, { url: "nonsense" })).text();
  assert.match(refused, /role="alert"[^]*Nothing is checked here[^]*name="env" value="staging"/);
  await act(own, { url: "https://a.example", name: "", project: "2", env: "staging" });
  assert.match(await see(own), /href="\/jobs\/1\?project=2&amp;env=staging">a\.example</);
  assert.match(await see("/checks?project=1"), /Nothing is checked here/);
});

test("the tab of Home says how the jobs are, and long headings are whole", async (t) => {
  const { store, ping, see } = await start(t);
  await ping("a", "ok");
  assert.match(await see("/"), /<title>Your job is fine · Hoofbeat</);
  await ping("b", "fail");
  assert.match(await see("/"), /<title>1 of 2 jobs needs attention · Hoofbeat</);
  // It isn't up to date while somebody searches in another tab.
  assert.match(await see("/?text=a"), /<title>Jobs · Hoofbeat</);
  const message = `It failed ${"very ".repeat(20)}badly`;
  await store.write(() => store.addEvents(1, [event({ kind: "error", type: "E", message })]));
  await store.flush();
  const page = await see("/errors/1");
  assert.match(page, new RegExp(`class="bar long">[^]*<h1>E: ${message}</h1>`));
  assert.doesNotMatch(page, /class="lead"/);
});

test("an environment is the same with a line break from a file, on every page", async (t) => {
  const { store, ping, see } = await start(t);
  await ping("a-job", "fail", "staging\n");
  await ping("b-job", "fail");
  await store.write(() => {
    const error = event({ kind: "error", type: "OddError", env: "staging\n" });
    store.addEvents(1, [error]);
    store.deploy(1, { release: "9.9", env: "staging\n", commits: [] }, Date.now());
  });
  await store.flush();
  for (const env of ["staging", "Staging%0A"]) {
    const home = await see(`/?env=${env}`);
    for (const words of ["failing or late", "open", "open"])
      assert.ok(home.includes(`<b title="1 ${words}">1</b>`), words);
    assert.match(
      home,
      /Needs attention<\/h2>[^]*a-job[^]*1 of 1 jobs needs attention[^]*What changed[^]*a-job/,
    );
    assert.doesNotMatch(home, /b-job/);
    assert.match(await see(`/errors?env=${env}`), /OddError/);
    assert.match(await see(`/alerts?env=${env}`), /href="\/alerts\/1\?/);
    assert.match(await see(`/releases?env=${env}`), /9\.9/);
  }
});

test("a list says where its things are, also when all are in the same place", async (t) => {
  const { store, ping, see } = await start(t);
  const table = async (path: string, name: string) => {
    const text = (await see(path)).split(`<table class="list" aria-label="${name}"`)[1] ?? "";
    assert.ok(text, `${path} lists ${name}`);
    return text.split("</table>")[0] ?? "";
  };
  const lists = [
    ["/", "Open alerts"],
    ["/", "Jobs"],
    ["/", "What changed"],
    ["/errors", "Errors"],
    ["/alerts", "Open alerts"],
    ["/events", "Events"],
  ] as const;
  const fill = async (env: string) => {
    await ping("a", "fail", env);
    await store.write(() => store.addEvents(1, [event({ kind: "error", type: "E", env })]));
    await store.flush();
  };
  await fill("staging");
  for (const [path, name] of lists)
    if (name !== "Events") assert.doesNotMatch(await table(path, name), />\s*staging\s*</, name);
  // It is a place of its own as soon as there is another one, even if nothing listed is there.
  await store.write(() => {
    store.deploy(1, { release: "1", env: "production", commits: [] }, Date.now());
    store.addProject("other");
  });
  for (const [path, name] of lists) {
    assert.match(await table(path, name), /test · staging/, name);
    assert.match(await table(`${path}?project=1`, name), /(?<!test · )staging/, name);
    const chosen = await table(`${path}?project=1&env=staging`, name);
    // The title of an alert has a place of its own.
    assert.doesNotMatch(chosen, /<small[^>]*>[^<]*staging/, name);
  }
});

test("a search for a tag doesn't repeat by itself", async (t) => {
  const { see } = await start(t);
  assert.match(await see("/errors?text=slow"), /<main[^>]* data-live/);
  assert.doesNotMatch(await see("/errors?text=route:/pay"), /<main[^>]* data-live/);
});

test("the list of errors draws their days, also of merged ones, and waits for no search", async (t) => {
  const { store, see, time } = await start(t);
  const at = (type: string, days: number) =>
    event({ kind: "error", type, time: time.now - days * 24 * HOUR });
  await store.write(() => store.addEvents(1, [at("One", 0), at("One", 2), at("Two", 2), at("One", 20)])); // prettier-ignore
  await store.flush();
  await store.write(() => store.merge([1, 2], time.now));
  assert.deepEqual((await store.trends([1], 4, time.now)).get(1), [0, 2, 0, 1]);
  assert.match(await see("/errors"), /<title>3 times in the last 14 days</);
  // Hours are for a new one, and days for one that is older.
  const day = new Date(time.now).toISOString().slice(0, 10);
  assert.match(await see("/errors/1"), new RegExp(`Last 30 days[\\s\\S]*<title>${day}: once<`));
  // Both start in this turn, so the first still runs when the second is asked for.
  const [first, second] = [store.trends([1], 4, time.now), store.trends([1], 4, time.now)];
  assert.deepEqual([(await first).size, (await second).size], [1, 0]);
  // It is over so soon that counting people waits for it, but not for a search after it.
  const [days, people] = [store.trends([1], 4, time.now), store.people(1, 0)];
  assert.deepEqual([(await days).size, typeof (await people)], [1, "number"]);
  const both = [store.trends([1], 4, time.now), store.search({ from: 0, to: time.now }, 1)];
  assert.match(String(await store.people(1, 0)), /a search is running/);
  await Promise.all(both);
  // Whatever is wrong with DuckDB, the list needs only SQLite.
  const said = t.mock.method(console, "error", () => {});
  await store.query("ALTER TABLE events RENAME TO gone");
  assert.match(await see("/errors"), /One/);
  assert.match(String(said.mock.calls[0]?.arguments[0]), /Can't count the errors of each day/);
  await store.query("ALTER TABLE gone RENAME TO events");
});

test("the quick search finds jobs and open errors, for whoever is signed in", async (t) => {
  const { store, ping, see, ask } = await start(t);
  await ping("<b>Import", "ok");
  for (let n = 0; n < 12; n++) await ping(`mail-${n}`, "ok");
  await store.write(() => store.addEvents(1, [event({ kind: "error", type: "ImportError" })]));
  const find = async (text: string) => JSON.parse(await see(`/find?text=${text}`));
  assert.deepEqual(
    (await find("IMPORT")).map(({ to, words }: { to: string; words: string }) => [to, words]),
    [
      ["/jobs/1", "<b>Import"],
      ["/errors/1", "ImportError"],
    ],
  );
  assert.equal((await find("mail")).length, 8);
  // A message that is pasted as it was sent, and a job with such a name.
  await ping("two  words", "ok");
  await store.write(() => store.addEvents(1, [event({ kind: "error", type: "No\t such  file" })]));
  const pasted = encodeURIComponent("No\t such  file");
  assert.equal((await find(pasted))[0]?.words, "No such file");
  assert.match(await see(`/errors?text=${pasted}`), />No such file</);
  assert.equal((await find("two%20%20words"))[0]?.words, "two  words");
  // Titles from before they were cleaned, and services, are as they were sent.
  await store.write(() => store.addEvents(1, [event({ kind: "error", service: "my  svc" })]));
  await store.write(() =>
    store.run("UPDATE issues SET title = ? WHERE title = 'No such file'", "No\t such  file"),
  );
  assert.equal((await find(pasted))[0]?.words, "No\t such  file");
  assert.equal((await find("my%20%20svc")).length, 1);
  // Only what is chosen counts for the 8, and what looks the same says where it is.
  await store.write(() => store.addProject("other"));
  await store.write(() => {
    const error = event({ kind: "error", type: "ImportError" });
    store.ping(2, { job: "mail-z", env: "staging\n", state: "ok" }, Date.now());
    store.addEvents(1, [{ ...error, env: "staging" }]);
  });
  const notes = async (text: string) =>
    (await find(text)).map(({ words, note }: { words: string; note: string }) => [words, note]);
  assert.deepEqual(await notes("mail&project=2&env=Staging"), [
    ["mail-z", "Job · other · staging\n"],
  ]);
  assert.deepEqual((await notes("ImportError")).toSorted(), [
    ["ImportError", "Error · test · production"],
    ["ImportError", "Error · test · staging"],
  ]);
  assert.deepEqual(await notes("ImportError&env=staging"), [
    ["ImportError", "Error · test · staging"],
  ]);
  assert.equal((await ask("/find?text=mail")).status, 303);
});
