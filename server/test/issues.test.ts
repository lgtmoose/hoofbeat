import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, type Message } from "../src/alerts.ts";
import { describe } from "../src/grouping.ts";
import { parseEnvelope } from "../src/ingest.ts";
import { Store, type Event } from "../src/store.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const traced = (type: string, message: string, stack: string): Event => ({
  time: 1,
  kind: "error",
  type,
  message,
  data: { attributes: { "exception.stacktrace": stack } },
});
interface SentryFrame {
  filename: string;
  function: string;
  lineno: number;
  in_app?: boolean;
}
const sentry = (type: string, message: string, frames: SentryFrame[], fingerprint?: string[]) => ({
  time: 1,
  kind: "error" as const,
  type,
  message,
  data: { fingerprint, exception: { values: [{ type, stacktrace: { frames } }] } },
});

const js = (line: number, folder = "/app/node_modules/pg", build = "a81bc81b") =>
  `TypeError: x\n    at Object.parse (${folder}/lib/parse.js:${line}:3)\n` +
  `    at async total (/srv/${build}/dist/cart.${build}.js:${line}:9)\n    at handle (/srv/${build}/dist/server.js:4:1)\n` +
  `    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)`;
const python = (depth: number, line: number) =>
  `Traceback (most recent call last):\n  File "/app/main.py", line 5, in main\n    total(n)\n    ~~~~~^^^\n` +
  `  File "/app/cart.py", line ${line}, in total\n    return total(n-1)\n`.repeat(depth) +
  `  File "/usr/lib/python3.13/site-packages/lib.py", line 9, in get\nKeyError: 'x'`;
const java = (line: number) =>
  `java.lang.IndexOutOfBoundsException: Index: ${line} Size: 1\n` +
  `\tat java.base/java.util.ImmutableCollections$List12.get(ImmutableCollections.java:592)\n` +
  `\tat shop.Cart.total(Cart.java:${line})\n\tat shop.Main.main(Main.java:3)\n\t... 12 more`;
const go = (line: number, name = "Total") =>
  `goroutine ${line} [running]:\nshop.(*Cart).${name}(0xc0000${line})\n\t/src/shop/cart.go:${line} +0x1d\n` +
  `main.main()\n\t/src/main.go:3 +0xa`;
const ruby = (line: number) =>
  `<internal:kernel>:307:in 'Integer'\n/app/cart.rb:${line}:in 'Cart#total'\n\tfrom /app/main.rb:2:in '<main>'`;
const php = (line: number) =>
  `#0 /app/vendor/db/pdo.php(12): PDO->query()\n#1 /app/cart.php(${line}): Cart->total(Object(User), 'x')\n#2 {main}`;
const csharp = (line: number) =>
  `   at System.Collections.Generic.List\`1.get_Item(Int32 index)\n` +
  `   at Shop.Cart.Total(Int32 id) in /src/Cart.cs:line ${line}\n   at Shop.Main() in /src/Main.cs:line 1`;

const node = "Error: x\n    at GetAddrInfoReqWrap.onlookupall [as oncomplete] (node:dns:122:26)";
const logged = (formatted: string, template = "payment failed %s for %s") => {
  const event = { level: "error", logentry: { message: template, formatted } };
  const [found] = parseEnvelope(
    Buffer.from(`{}\n{"type":"event"}\n${JSON.stringify(event)}`),
    Date.now(),
  ).events;
  assert.equal(found?.kind, "error");
  return found;
};

test("one problem is one group, in every language", () => {
  const same: Record<string, [Event, Event]> = {
    "JavaScript, another build and library path": [
      traced("TypeError", "id 1", js(12)),
      traced("TypeError", "id 2", js(90, "/x/node_modules/.pnpm/pg", "77ab12cd")),
    ],
    "Python, deeper recursion": [
      traced("KeyError", "x", python(1, 3)),
      traced("KeyError", "y", python(40, 8)),
    ],
    Java: [traced("IOOBE", "Index: 5", java(5)), traced("IOOBE", "Index: 7", java(7))],
    Go: [traced("panic", "a", go(12)), traced("panic", "b", go(44))],
    Ruby: [traced("ArgumentError", "a", ruby(1)), traced("ArgumentError", "b", ruby(9))],
    PHP: [traced("Exception", "a", php(4)), traced("Exception", "b", php(8))],
    "C#": [traced("Range", "a", csharp(4)), traced("Range", "b", csharp(8))],
    "no stack, other numbers and names": [
      traced("Error", `User "kim" (3f2504e0-4f89-11d3-9a0c-0305e82c3301) has 3 orders`, ""),
      traced("Error", `User "sam" (9b2504e0-4f89-11d3-9a0c-0305e82c33ff) has 12 orders`, ""),
    ],
    "Sentry, a library frame on top": [
      sentry("E", "a", [
        { filename: "/app/a.js", function: "run", lineno: 1, in_app: true },
        { filename: "/lib/x.js", function: "one", lineno: 1, in_app: false },
      ]),
      sentry("E", "b", [
        { filename: "/app/a.js", function: "run", lineno: 7, in_app: true },
        { filename: "/lib/y.js", function: "two", lineno: 1, in_app: false },
      ]),
    ],
    "Sentry, a plain list of exceptions": [
      sentry("E", "a", [{ filename: "/app/a.js", function: "run", lineno: 1 }]),
      {
        ...sentry("E", "b", []),
        data: {
          exception: [
            { stacktrace: { frames: [{ filename: "/app/a.js", function: "run", lineno: 3 }] } },
          ],
        },
      },
    ],
    "an ID or a path in a library's error": [
      traced("E", "order ord_kXqPzLmN: https://x.com/u/kim failed", node),
      traced("E", "order ord_abcXYZhh: https://x.com/u/sam failed", node),
    ],
    "a logged message": [logged("payment failed 7 for kim"), logged("payment failed 8 for sam")],
    "a logged message in Russian": [
      logged("Ошибка платежа Kim", "Ошибка платежа %s"),
      logged("Ошибка платежа Sam", "Ошибка платежа %s"),
    ],
    "a logged message in Japanese": [
      logged("支払い失敗 Kim", "支払い失敗 %s"),
      logged("支払い失敗 Sam", "支払い失敗 %s"),
    ],
    "another place in Promise.all": [
      traced("E", "a", `E: a\n    at async Promise.all (index 0)\n${js(1)}`),
      traced("E", "a", `E: a\n    at async Promise.all (index 7)\n${js(1)}`),
    ],
    "a chosen fingerprint": [
      sentry("A", "a", [], ["payment-provider"]),
      sentry("B", "b", [], ["payment-provider"]),
    ],
  };
  for (const [name, [one, two]] of Object.entries(same))
    assert.equal(describe(one).hash, describe(two).hash, name);
});

test("different problems are different groups", () => {
  const next = (folder: string, name: string) =>
    `TypeError: x\n    at ${name} (/app/.next/server/app/${folder}/page.js:1:20)\n    at render (/app/node_modules/next/a.js:1:2)`;
  const events = [
    traced("TypeError", "a", js(12)),
    traced("RangeError", "a", js(12)),
    traced("TypeError", "a", js(12).replace("async total", "async refund")),
    traced("KeyError", "a", python(1, 3)),
    traced("KeyError", "a", python(1, 3).replace("in total", "in refund")),
    traced("panic", "a", go(12)),
    traced("panic", "a", go(12, "Refund")),
    traced("Exception", "a", php(4)),
    traced("Range", "a", csharp(4)),
    traced("Error", "disk full", ""),
    traced("Error", "disk missing", ""),
    traced("Error", "getaddrinfo ENOTFOUND db.internal", node),
    logged("db down", "%s"),
    logged("payment lost", "%s"),
    logged("Error: db down", "Error: %s"),
    traced("Error", "getaddrinfo ENOTFOUND api.example.com", node),
    traced("TypeError", "x", next("(shop)/cart", "CartPage")),
    traced("TypeError", "x", next("(admin)/users", "AdminPage")),
    traced("Error", "card declined", "Error: x\n    at /app/routes.js:12:5"),
    traced("Error", "no such user", "Error: x\n    at /app/routes.js:40:5"),
    traced("Error", "x failed", "Error: x\n    at Object.<anonymous> (/app/routes.js:50:5)"),
    sentry("A", "a", [], ["{{ default }}", "eu"]),
    sentry("A", "a", [], ["{{ default }}", "us"]),
  ];
  assert.equal(new Set(events.map((event) => describe(event).hash)).size, events.length);
});

test("the place is the app's own code", () => {
  const place = (stack: string) => describe(traced("E", "m", stack)).place;
  assert.equal(place(js(12)), "total in cart.js");
  assert.equal(place(python(2, 3)), "total in cart.py");
  assert.equal(place(java(5)), "shop.Cart.total in Cart.java");
  assert.equal(place(go(12)), "shop.Cart.Total in cart.go");
  assert.equal(place(ruby(1)), "Cart#total in cart.rb");
  assert.equal(place(php(4)), "Cart->total in cart.php");
  assert.equal(place(csharp(4)), "Shop.Cart.Total in Cart.cs");
});

test("a hostile stack doesn't hold up the server", () => {
  const started = performance.now();
  for (const part of ["at ", "at a (", "\n  at a", "(", ":", 'File "', "'", "a@", "0", "\n#1 a"])
    describe(traced("E", part.repeat(10_000), part.repeat(300_000)));
  const filename = "-".repeat(900_000);
  const slow = `  at f (${"0-----".repeat(70)}1.x.js:1:1)\n`.repeat(400);
  for (let index = 0; index < 20; index++) describe(traced("E", "x", slow));
  for (const data of [
    { exception: { values: [{ stacktrace: { frames: [{ filename, function: filename }] } }] } },
    { exception: [{ stacktrace: { frames: [{ lineno: { toString: 1 }, filename: {} }] } }] },
    { exception: { values: [null] } },
    { exception: { values: [{ stacktrace: { frames: [null, 3] } }] } },
    null,
    { fingerprint: [{}] },
  ])
    assert.ok(describe({ time: 1, kind: "error", data }).title);
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

async function setup(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const sent: Message[] = [];
  const channel = {
    name: "fake",
    send: async (message: Message) => {
      sent.push(message);
      return "thread";
    },
  };
  const alerts = new Alerts(store, [channel], { quiet: ["test"], remindMs: HOUR });
  t.after(async () => {
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const time = { now: Date.now() };
  /** Sends errors by name, and gives the titles of the messages that follow. */
  const step = async (names: string[], wait = 10 * MINUTE, more: Partial<Event> = {}) => {
    await store.write(() => {
      const events = names.map((name) => ({ ...traced("E", name, ""), time: time.now, ...more }));
      store.addEvents(1, events);
      alerts.group(time.now);
    });
    await alerts.deliver(time.now);
    time.now += wait;
    return sent.splice(0).map(({ title }) => title);
  };
  return { store, alerts, step, time, sent };
}

test("a new error is told once, and a burst shares messages", async (t) => {
  const { store, alerts, step } = await setup(t);
  assert.deepEqual(await step(["a", "a"], MINUTE), ["New error: E: a"]);
  assert.deepEqual(await step(["a", "b", "c"], MINUTE), []);
  assert.deepEqual(await step(["d", "a"], 4 * MINUTE), []);
  assert.deepEqual(await step([]), ["3 new errors"]);
  assert.deepEqual(await step(["a", "b"], 48 * HOUR), []);
  assert.deepEqual(await step([]), [], "no reminders");
  assert.equal(store.issues("open").find(({ title }) => title === "E: a")?.count, 5);
  assert.deepEqual(await step(["a"], HOUR, { env: "staging" }), ["New error: E: a (staging)"]);
  assert.deepEqual(await step(["a"], HOUR, { env: "test" }), []);
  assert.equal(alerts.open().length, 4);
  await store.flush();
  const [events] = await store.query("SELECT count(*)::INTEGER AS n FROM events WHERE issue = 1");
  assert.equal(events?.["n"], 5);
});

test("a fixed error comes back only in a release that didn't have it", async (t) => {
  const { store, alerts, step, time } = await setup(t);
  await step(["a"], HOUR, { release: "1.0" });
  await step(["a"], HOUR, { release: "1.1" });
  await store.write(() => store.resolve(1, "fixed", "Sam", time.now));
  assert.equal(alerts.open().length, 0);
  assert.equal(alerts.changes(1)[0]?.status, "ok");
  time.now += HOUR;
  assert.deepEqual(await step(["a"], HOUR, { release: "1.0" }), []);
  // A browser with a slow clock says that it failed before the fix.
  assert.deepEqual(await step(["a"], HOUR, { release: "1.2", time: time.now - 24 * HOUR }), []);
  assert.deepEqual(await step(["a"], HOUR, { release: "1.2" }), ["Came back: E: a"]);
  assert.match(String(store.issue(1)?.reason), /^Came back in 1\.2 after Sam marked it as fixed$/);

  await store.write(() => store.resolve(1, "ignored", "Sam", time.now));
  assert.deepEqual(await step(["a"], HOUR, { release: "2.0" }), []);
  assert.equal(store.issue(1)?.count, 6);

  assert.deepEqual(await step(["b"], HOUR), ["New error: E: b"]);
  await store.write(() => store.resolve(2, "fixed", "Sam", time.now));
  time.now += 10 * MINUTE;
  assert.deepEqual(await step(["b"], 2 * HOUR), [], "the old process may still run");
  assert.deepEqual(await step(["b"], HOUR), ["Came back: E: b"]);
});

test("old errors are forgotten, and ignored ones stay ignored", async (t) => {
  const { store, alerts, step, time } = await setup(t);
  await step(["a", "b"]);
  await store.write(() => store.resolve(2, "ignored", "Sam", time.now));
  time.now += 100 * 24 * HOUR;
  await store.prune(90, time.now);
  assert.equal(store.issue(1), undefined);
  assert.equal(store.issue(2)?.status, "ignored");
  assert.equal(alerts.open().length, 0);
  assert.deepEqual(await step(["b"]), []);
});

test("a flood of invented errors stops at one shared issue", async (t) => {
  const { store, step } = await setup(t);
  const letters = (n: number) => String(n).replace(/\d/g, (c) => "abcdefghij"[Number(c)] ?? "");
  const names = Array.from({ length: 5200 }, (_, index) => letters(index));
  assert.deepEqual(await step(names), ["1000 or more new errors"]);
  const [row] = store.rows("SELECT count(*) AS n FROM issues");
  assert.equal(row?.["n"], 5001);
  assert.equal(store.issues("open")[0]?.project, 1);
  // A day later there is room again.
  store.run("UPDATE issues SET created = created - 86400001");
  assert.deepEqual(await step(["a real one"]), ["New error: E: a real one"]);
});

test("a flood of invented environments ends in one shared environment", async (t) => {
  const { store, alerts, step } = await setup(t);
  for (let index = 0; index < 60; index++) await step(["a"], 1, { env: `env-${index}` });
  assert.equal(alerts.open().length, 51);
  assert.equal(store.issues("open").find(({ env }) => env === "other")?.count, 10);
  const ping = (env: string) =>
    store.write(() => store.ping(1, { job: "a", env, state: "ok" }, Date.now()));
  for (let index = 0; index < 50; index++) await ping(`env-${index}`);
  await assert.rejects(ping("env-50"), /50 environments/);
  await ping("env-49");
});

test("a hostile template doesn't take long", () => {
  const begin = Date.now();
  for (const character of ["{", "%", "%0"]) describe(logged("x", character.repeat(300_000)));
  assert.ok(Date.now() - begin < 1000);
});
