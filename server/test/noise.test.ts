import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { safeFetch } from "../src/checks.ts";
import { serve } from "../src/http.ts";
import { dropping, fits, parseFilters } from "../src/noise.ts";
import { Relay } from "../src/relay.ts";
import { saveRules, stampOf } from "../src/setup.ts";
import { Store, type Event } from "../src/store.ts";

const GOOGLE =
  "Mozilla/5.0 (Linux; Android 6.0.1) Chrome/140.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

test("a rule is plain text for the whole field, and * is any text", () => {
  for (const [text, pattern, is] of [
    ["x is not defined", "*is not defined", true],
    ["x is not defined", "is not defined", false],
    ["abc", "abc", true],
    ["abc", "a*c", true],
    ["abc", "*b*", true],
    ["abc", "abc*", true],
    ["abc", "a**c", true],
    ["aba", "ab*ba", false],
    ["a.c", "a.c", true],
    ["abc", "a.c", false],
    ["one\ntwo", "one*two", true],
    ["a-b-a-c", "a*b*c", true],
    ["abc", "a*x*c", false],
  ] as const)
    assert.equal(fits(text, pattern), is, `${text} ${pattern}`);

  const error: Event = {
    time: 0,
    kind: "error",
    message: "Script ERROR.",
    type: "TypeError",
    release: "1.2.3-beta",
    env: "Staging",
    data: { request: { url: "https://shop.example/admin/x" } },
  };
  for (const line of [
    "Message:  script error*",
    "type: typeerror",
    "release: *-beta",
    "env: staging",
    "address: *://shop.example/admin/*",
  ]) {
    const [rule = ""] = parseFilters([line]);
    assert.equal(dropping(error, [rule]), rule, line);
    assert.equal(dropping({ time: 0, kind: "error" }, [rule]), undefined, line);
  }
  // As our own SDK for browsers sends it.
  const steps = [
    "12:00 page /shop",
    "12:01 click button",
    "12:02 page /cart/7",
    "12:03 fetch GET /x",
  ];
  const own = { ...error, data: { attributes: { "hoofbeat.steps": steps } } };
  assert.equal(dropping(own, ["address: /cart/*"]), "address: /cart/*");
  assert.equal(dropping(own, ["address: /shop"]), undefined);

  const attributes = { "url.path": "/pay", "hoofbeat.steps": ["12:03 fetch GET /x"] };
  assert.equal(dropping({ ...error, data: { attributes } }, ["address: /pay"]), "address: /pay");

  assert.deepEqual(parseFilters(["env: a", "ENV:a"]), ["env: a"]);
  for (const bad of [
    "nonsense",
    "message:",
    "message: **",
    "url: x",
    "message *x*",
    "message: *a*\nb",
  ])
    assert.throws(() => parseFilters([bad]), /is not a rule/, bad);
  // A stored rule can be sent again, also with the space that it got.
  assert.throws(() => parseFilters([`env:${"x".repeat(196)}`]), /more than 200 characters/);
  assert.equal(parseFilters([`env:${"x".repeat(195)}`])[0]?.length, 200);
  assert.throws(() => parseFilters(Array.from({ length: 51 }, (_, n) => `env: ${n}`)), /50 rules/);
});

test("hostile text takes no longer than any other", () => {
  const text = "ab".repeat(5000);
  const rules = Array.from({ length: 50 }, (_, n) =>
    n % 2 ? `message: ${"*a*b".repeat(45)}*${n}x` : `message: *b${"ab".repeat(90)}${n}*`,
  );
  const began = performance.now();
  for (let n = 0; n < 20; n++)
    dropping({ time: 0, kind: "error", message: text, data: null }, rules);
  assert.ok(performance.now() - began < 1000);
});

test("only what an extension throws, or a crawler's browser, is dropped", () => {
  const stack = (exception: string) => ({
    time: 0,
    kind: "error" as const,
    data: { attributes: { "exception.stacktrace": exception } },
  });
  const frames = (...files: string[]) => ({
    time: 0,
    kind: "error" as const,
    data: {
      exception: { values: [{ stacktrace: { frames: files.map((filename) => ({ filename })) } }] },
    },
  });
  const [ours, theirs] = ["https://shop.example/a.js", "chrome-extension://abcdef/b.js"];
  for (const [event, is] of [
    [stack(`Error: x\n    at run (${theirs}:1:2)\n    at pay (${ours}:3:4)`), true],
    [stack(`Error: x\n    at pay (${ours}:3:4)\n    at run (${theirs}:1:2)`), false],
    [stack(`SyntaxError: x\n    at JSON.parse (<anonymous>)\n    at run (${theirs}:1:2)`), true],
    [stack("run@moz-extension://1-2/b.js:1:2"), true],
    [stack(`global code@safari-web-extension://1-2/b.js:1:2\npay@${ours}:3:4`), true],
    [stack("module code@webkit-masked-url://hidden/:1:2"), true],
    [stack(`eval code@${ours}:1:2\nrun@${theirs}:3:4`), false],
    [stack(`Error: x\n    at new Promise (<anonymous>)\n    at async ${theirs}:1:2`), true],
    [stack(`run@[native code]\nsetTimeout handler*go@${theirs}:1:2`), true],
    [stack(`Error: x\n    at t (/static/js/main.js:3:4)\n    at run (${theirs}:1:2)`), false],
    [stack(`t@/static/js/main.js:3:4\nrun@${theirs}:1:2`), false],
    [stack(`Error: x\n    at something odd\n    at run (${theirs}:1:2)`), false],
    [stack(`something odd\nrun@${theirs}:1:2`), false],
    [stack(`Error: x\n    at eval (eval at run (${theirs}:1:2), <anonymous>:1:1)`), false],
    [stack(`Error: ${theirs}\n    at pay (${ours}:3:4)`), false],
    [frames(ours, theirs), true],
    [frames(ours, theirs, "<anonymous>"), true],
    [frames(ours, "webkit-masked-url://hidden/"), true],
    [frames(theirs, "[native code]", "native", ""), true],
    [frames(theirs, "/static/js/main.js"), false],
    [frames(theirs, ours), false],
    [frames(), false],
  ] as const)
    assert.equal(dropping(event, ["extensions"]) === "extensions", is, JSON.stringify(event.data));
  // A script that a tag manager adds has no name, but a line.
  const added = [{ filename: theirs }, { filename: "<anonymous>", lineno: 12 }];
  const inline = { exception: { values: [{ stacktrace: { frames: added } }] } };
  assert.equal(dropping({ ...frames(), data: inline }, ["extensions"]), undefined);

  const seen = (platform: string) => ({
    ...frames(ours),
    data: { platform, request: { headers: { "User-Agent": GOOGLE } } },
  });
  assert.equal(dropping(seen("javascript"), ["crawlers"]), "crawlers");
  assert.equal(dropping(seen("node"), ["crawlers"]), undefined, "a server's bug stays one");
  assert.equal(dropping(frames(ours), ["crawlers"], GOOGLE), "crawlers");
  assert.equal(dropping(frames(ours), ["crawlers"], "Mozilla/5.0 Firefox/140.0"), undefined);
  assert.equal(dropping(frames(ours), ["crawlers"], "acme-slackbot/1.0"), undefined, "a server");
  assert.equal(dropping(seen("python"), ["crawlers"], GOOGLE), undefined, "it says what it is");
  assert.equal(
    dropping({ ...frames(theirs), data: "text" }, ["crawlers", "extensions"]),
    undefined,
  );
});

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(join(folder, "default"));
  await store.write(() => store.addProject("shop"));
  const copies: string[] = [];
  const sentry = createServer((request, response) => {
    request.on("data", (part) => copies.push(String(part))).on("end", () => response.end("{}"));
  }).listen(0, "127.0.0.1");
  const send = safeFetch(true);
  const url = new URL("https://hoof.example");
  const relay = new Relay(store, url, false, (_, init) =>
    send(`http://127.0.0.1:${(sentry.address() as AddressInfo).port}/`, init),
  );
  const alerts = new Alerts(store, []);
  const server = serve(
    store,
    alerts,
    "admin",
    url,
    Date.now,
    false,
    {},
    undefined,
    undefined,
    relay,
  );
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    for (const one of [server, sentry]) {
      one.closeAllConnections();
      one.close();
    }
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const key = store.projects()[0]?.keys[0]?.key as string;
  const api = async (method: string, path: string, body?: object) => {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    // oxlint-disable-next-line typescript/no-explicit-any
    return (await response.json()) as any;
  };
  const post = async (event: object, headers: Record<string, string> = {}) => {
    const body = `{}\n{"type":"event"}\n${JSON.stringify(event)}`;
    const path = `${origin}/api/1/envelope/?sentry_key=${key}`;
    assert.equal((await fetch(path, { method: "POST", headers, body })).status, 200);
  };
  const failure = (value: string, filename = "https://shop.example/a.js") => ({
    platform: "javascript",
    exception: { values: [{ type: "TypeError", value, stacktrace: { frames: [{ filename }] } }] },
  });
  return { store, alerts, copies, origin, key, api, post, failure };
}

test("a dropped error isn't stored and is counted, and its copy still goes to Sentry", async (t) => {
  const { store, copies, api, post, failure, origin, key } = await start(t);
  const pending = () => Number(store.rows("SELECT count(*) AS n FROM pending")[0]?.["n"]);
  const extension = failure("ext", "chrome-extension://a/b.js");
  await api("PUT", "/projects/1", {
    sentryDsn: "https://abc@sentry.example/1",
    drop: ["message: *boring*", "env: preview"],
  });
  await post(extension);
  await post(failure("so boring"));
  await post(failure("so boring again"));
  await post(failure("crawled"), { "user-agent": GOOGLE });
  const attributes = [{ key: "exception.type", value: { stringValue: "TypeError" } }];
  await fetch(`${origin}/v1/logs`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "user-agent": GOOGLE,
    },
    body: JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes }] }] }] }),
  });
  // Not an error, so it stays.
  await post({ message: "boring log", level: "info" });
  assert.equal(store.issues("open").length, 0);
  assert.equal(pending(), 1);
  const { filters } = (await api("GET", "/projects")).projects[0];
  assert.deepEqual(
    // oxlint-disable-next-line typescript/no-explicit-any
    filters.map((one: any) => [one.rule, one.on, one.dropped, Date.now() - one.last < 9000]),
    [
      ["extensions", true, 1, true],
      ["crawlers", true, 2, true],
      ["message: *boring*", true, 2, true],
      ["env: preview", true, 0, false],
    ],
  );
  for (let tries = 0; copies.length < 5 && tries < 300; tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(copies.length, 5);
  assert.match(copies.join(), /so boring again/);

  // What stays keeps its count, and what is turned off drops nothing.
  await api("PUT", "/projects/1", { extensions: "keep", drop: ["message: *boring*"] });
  await post(extension);
  await post({ ...failure("other"), environment: "preview" });
  assert.equal(store.issues("open").length, 2);
  assert.deepEqual(
    store.filters(1).map(({ rule, off, dropped }) => [rule, off, dropped]),
    [
      ["extensions", 1, 1],
      ["crawlers", 0, 2],
      ["message: *boring*", 0, 2],
    ],
  );
  await api("PUT", "/projects/1", { extensions: null, drop: [] });
  await post(extension);
  await post(failure("boring"));
  assert.equal(store.issues("open").length, 3);
  assert.equal(store.filters(1)[0]?.dropped, 2);
  assert.deepEqual(
    store
      .activity(20)
      .map(({ what }) => what)
      .toReversed()
      .slice(1),
    [
      'added the filter "message: *boring*" of the project shop',
      'added the filter "env: preview" of the project shop',
      'turned off the filter "extensions" of the project shop',
      'removed the filter "env: preview" of the project shop',
      'turned on the filter "extensions" of the project shop',
      'removed the filter "message: *boring*" of the project shop',
    ],
  );
  await api("DELETE", "/projects/1");
  assert.equal(store.projects().length, 0);
});

test("what Hoofbeat itself finds is never dropped", async (t) => {
  const { store, api } = await start(t);
  await api("PUT", "/projects/1", { drop: ["message: *certificate*"] });
  const data = { format: "check" };
  const message = "The certificate expires";
  const event = { time: Date.now(), kind: "error" as const, message, data };
  await store.write(() => store.addEvents(1, [event], { isOwn: true }));
  assert.equal(store.issues("open").length, 1);
  const found = await api("POST", "/projects/1/filters/test", { drop: ["message: *certificate*"] });
  assert.deepEqual(found, { looked: 0, issues: [] });
});

test("a dropped error counts neither for a split nor for one that is ignored a few times", async (t) => {
  const { store, api, post, failure } = await start(t);
  // With a function, all messages are one issue until it is split.
  const pay = (value: string) => {
    const error = failure(value);
    Object.assign(error.exception.values[0]?.stacktrace.frames[0] ?? {}, { function: "pay" });
    return post(error);
  };
  await pay("first");
  await api("PUT", "/projects/1", { drop: ["message: boring*"] });
  await api("PUT", "/issues/1", { status: "ignored", times: 2 });
  await pay("boring 1");
  await pay("boring 2");
  await pay("boring 3");
  const { status, more, count } = store.issue(1) ?? {};
  assert.deepEqual([status, more, count], ["ignored", 2, 1]);
  await pay("second");
  await pay("third");
  assert.equal(store.issue(1)?.status, "open");

  await store.write(() => store.split(1));
  await pay("boring too");
  assert.deepEqual([store.issues("open").length, store.issue(1)?.count], [1, 3]);
  await pay("fourth");
  assert.equal(store.issues("open").length, 2);
});

test("the preview names the whole of errors that were merged", async (t) => {
  const { store, api, post, failure } = await start(t);
  await post(failure("whole"));
  await post(failure("boring", "https://shop.example/b.js"));
  await post(failure("boring", "https://shop.example/c.js"));
  await store.write(() => store.merge([1, 2, 3], Date.now()));
  const { issues } = await api("POST", "/projects/1/filters/test", { drop: ["message: boring"] });
  const rule = "message: boring";
  assert.deepEqual(issues, [{ rule, issue: 1, title: "TypeError: whole", errors: 2 }]);
});

test("before rules are saved, they show which stored issues they would have dropped", async (t) => {
  const { store, api, post, failure, origin } = await start(t);
  await post(failure("boring 1"));
  await post(failure("boring 2"));
  await post({ ...failure("<b>odd</b>", "https://shop.example/b.js"), release: "1" });
  await post({ ...failure("<b>odd</b>", "https://shop.example/b.js"), release: "2" });
  const drop = ["message: boring*", "release: 2"];
  const found = await api("POST", "/projects/1/filters/test", { drop });
  assert.equal(found.looked, 4);
  assert.deepEqual(
    // oxlint-disable-next-line typescript/no-explicit-any
    found.issues.map((one: any) => [one.rule, one.title, one.errors]),
    [
      ["release: 2", "TypeError: <b>odd</b>", 1],
      ["message: boring*", "TypeError: boring 1", 2],
    ],
  );
  assert.equal(store.filters(1).length, 2, "nothing is saved");

  const signIn = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Root", token: "admin" }),
  });
  const cookie = String(signIn.headers.get("set-cookie")).split(";")[0] as string;
  const save = async (form: Record<string, string>) => {
    const body = new URLSearchParams({ action: "noise", id: "1", ...form });
    const response = await fetch(`${origin}/projects`, {
      method: "POST",
      headers: { cookie },
      body,
    });
    return response.text();
  };
  const seenIn = (page: string) => /name="seen"\s+value="([^"]+)"/.exec(page)?.[1] ?? "";
  const own = () => store.filters(1).flatMap(({ rule }) => (rule.includes(":") ? rule : []));
  const lines = drop.join("\r\n");
  const page = await save({ drop: lines });
  assert.match(page, /Not saved yet\.[^]*last\s+4 errors/);
  assert.match(page, /TypeError: &lt;b&gt;odd/);
  assert.deepEqual(own(), []);
  const refused = await save({ drop: "nonsense" });
  assert.match(refused, /is not a rule[^]*nonsense<\/textarea/);
  assert.match(refused, /Errors to drop[^]*role="alert"/, "it is said next to the rules");
  assert.match(await save({ id: "99", drop: "nonsense" }), /role="alert"[^]*is not a rule/);
  // What is saved has to be what was shown.
  assert.match(await save({ drop: "env: other", seen: seenIn(page) }), /Not saved yet/);
  await save({ drop: lines, seen: seenIn(page) });
  assert.deepEqual(own(), drop);
  const none = await save({ drop: "" });
  assert.deepEqual(own(), drop, "taking them away is shown first too");
  await save({ drop: "", seen: seenIn(none) });
  assert.deepEqual(own(), []);

  // The most rules, in the longest letters, still fit in a form.
  const most = Array.from({ length: 50 }, (_, n) => `message: ${"\u6f22".repeat(188)}${n + 10}`);
  const full = await save({ drop: most.join("\r\n") });
  const [form = ""] = /<form[^>]*>(?:(?!<form)[^])*<textarea/.exec(full) ?? [];
  const hidden = [...form.matchAll(/type="hidden"\s+name="(\w+)"\s+value="([^"]*)"/g)];
  const sent = Object.fromEntries(hidden.map(([, name = "", value = ""]) => [name, value]));
  await save({ ...sent, drop: most.join("\r\n") });
  assert.deepEqual(own(), most);
  await api("PUT", "/projects/1", { drop: [] });

  // Two admins at once: this page was opened before the other one saved.
  const mine = await save({ drop: "env: mine" });
  await api("PUT", "/projects/1", { drop: ["env: theirs"] });
  const again = await save({ drop: "env: mine", seen: seenIn(mine) });
  assert.match(again, /env: theirs[^]*Not saved yet/);
  assert.deepEqual(own(), ["env: theirs"]);
  await save({ drop: "env: mine", seen: seenIn(again) });
  assert.deepEqual(own(), ["env: mine"]);
  const both = ["env: a", "env: b"].map((rule) =>
    saveRules(store, 1, [rule], stampOf(store, 1, [rule])),
  );
  assert.deepEqual(await Promise.all(both), [true, false]);
  assert.deepEqual(own(), ["env: a"]);

  // A switch changes only itself.
  await api("PUT", "/projects/1", { extensions: "keep" });
  await save({ action: "usual", crawlers: "keep" });
  assert.deepEqual([own(), store.filters(1).map(({ off }) => off)], [["env: a"], [1, 1, 0]]);
  const forms = [...(await save({ drop: "x" })).matchAll(/<form[^]*?<\/form>/g)].map(String);
  const fields = forms.map((form) => form.match(/(?<=name=")(?:extensions|crawlers|drop)(?=")/g));
  assert.deepEqual(fields.filter(Boolean), [["extensions"], ["crawlers"], ["drop"]]);
});

test("the preview counts an issue for each rule that drops some of its errors", async (t) => {
  const { store, api, post, failure } = await start(t);
  for (const release of ["1", "2", "2"]) await post({ ...failure("same"), release });
  const drop = ["release: 1", "release: 2"];
  const { issues } = await api("POST", "/projects/1/filters/test", { drop });
  assert.equal(store.issues("open").length, 1);
  assert.deepEqual(
    // oxlint-disable-next-line typescript/no-explicit-any
    issues.map((one: any) => [one.issue, one.rule, one.errors]),
    [
      [1, "release: 2", 2],
      [1, "release: 1", 1],
    ],
  );
});
