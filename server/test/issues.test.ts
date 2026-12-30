import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, lines, type Channel, type Message } from "../src/alerts.ts";
import { describe } from "../src/grouping.ts";
import { parseEnvelope } from "../src/ingest.ts";
import { Store, type Event, type Job } from "../src/store.ts";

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

// The formats below are from real runs of Go 1.27, Python 3.13, Ruby 3.3 and PHP 8.3.
const group = (...errors: string[]) =>
  `  + Exception Group Traceback (most recent call last):\n  |   File "/app/main.py", line 9, in main\n` +
  `  |     asyncio.run(work())\n  |     ~~~~~~~~~~~^^^^^^^^\n` +
  `  |   File "/usr/local/lib/python3.13/asyncio/taskgroups.py", line 173, in _aexit\n  |     raise BaseExceptionGroup(\n` +
  `  | ExceptionGroup: unhandled errors in a TaskGroup (${errors.length} sub-exceptions)\n` +
  errors
    .map((error, index) => {
      const [name, type] = error.split(" ");
      return (
        `  ${index ? "  " : "+-"}+---------------- ${index + 1} ----------------\n    | Traceback (most recent call last):\n` +
        `    |   File "/app/jobs.py", line ${index + 7}, in ${name}\n    |     ${name}()\n    |     ~~~^^\n    | ${type}: 'x'\n`
      );
    })
    .join("") +
  `    +------------------------------------\n`;
const cause =
  `    | Traceback (most recent call last):\n    |   File "/app/db.py", line 7, in read\n    |     {}["a"]\n    | KeyError: 'a'\n    | \n` +
  `    | The above exception was the direct cause of the following exception:\n    | \n`;
/** A group with an error that was never raised, so it has no frames of its own. */
const during = (handled: string, name: string) =>
  `${handled}\nDuring handling of the above exception, another exception occurred:\n\n` +
  `  + Exception Group Traceback (most recent call last):\n  |   File "/app/main.py", line 13, in ${name}\n` +
  `  |     raise ExceptionGroup("x", [TypeError("t")])\n  | ExceptionGroup: x (1 sub-exception)\n` +
  `  +-+---------------- 1 ----------------\n    | TypeError: t\n    +------------------------------------\n`;
const phpJob = (line: number, from = "/app/vendor/lgtmoose/hoofbeat/src/Hoofbeat.php(73)") =>
  `RuntimeException: no\ndisk in /app/jobs.php:${line}\nStack trace:\n#0 ${from}: Shop\\{closure}()\n` +
  `#1 /app/jobs.php(${line}): Hoofbeat\\Hoofbeat::beat()\n#2 {main}`;
/** A PHP warning that a closure of the framework, or of the app, turns into an exception. */
const phpWarning = (method: string, isLibrary: boolean) =>
  `ErrorException: x in /app/Cart.php:4\nStack trace:\n` +
  (isLibrary
    ? `#0 /app/vendor/laravel/Handler.php(5): Handler->handleError()\n#1 /app/Cart.php(4): Handler->Handler\\{closure}()\n`
    : `#0 /app/Cart.php(4): {closure}()\n`) +
  `#2 /app/routes.php(5): ${method}()\n#3 /app/vendor/laravel/Router.php(7): {closure}()\n#4 {main}`;
const phpRoute = (line: number) =>
  `PDOException: x in /app/routes.php:${line}\nStack trace:\n#0 /app/routes.php(${line}): PDO->query()\n` +
  `#1 /app/vendor/router/run.php(9): {closure}()\n#2 /app/index.php(3): Router->run()\n#3 {main}`;
const goHandle = (type: string, message: string) =>
  traced(type, message, "main.handle(...)\n\t/app/main.go:9\nmain.main(...)\n\t/app/main.go:3\n");
const rubyHttp = (folder: string, file: string) =>
  `${folder}/lib/ruby/3.3.0/net/http.rb:1603:in \`initialize': execution expired (Net::OpenTimeout)\n` +
  `\tfrom ${folder}/lib/ruby/3.3.0/timeout.rb:186:in \`block in timeout'\n\tfrom ${folder}/lib/ruby/3.3.0/net/http.rb:1601:in \`connect'\n` +
  `\tfrom ${folder}/lib/ruby/3.3.0/net/http.rb:1580:in \`do_start'\n\tfrom /app/${file}.rb:3:in \`send_it'`;
const rubyBlock = (method: string) =>
  `/app/cart.rb:5:in \`block (2 levels) in ${method}': no (RuntimeError)\n\tfrom /app/cart.rb:5:in \`each'`;

test("Go, Python, Ruby and PHP: different problems stay apart", () => {
  const apart: Record<string, Event[]> = {
    "Go, errors.New in one helper": [
      goHandle("*errors.errorString", "no disk"),
      goHandle("*errors.errorString", "card refused"),
    ],
    "Go, an app in a folder named after Go": ["/golang/src", "/home/user/Go/src"].flatMap(
      (folder) =>
        ["pay", "mail"].map((name) =>
          traced(
            folder,
            "x",
            `main.${name}()\n\t${folder}/shop/cart.go:3 +0x1\nmain.main()\n\t/app/main.go:3`,
          ),
        ),
    ),
    "Go, with -trimpath": [
      traced("panic", "x", "main.a()\n\tshop/main.go:3 +0x1d"),
      traced("panic", "x", "main.b()\n\tshop/main.go:3 +0x1d"),
    ],
    "Python, other errors in a group": [
      traced("ExceptionGroup", "x", group("pay ValueError")),
      traced("ExceptionGroup", "x", group("mail ValueError")),
      traced("ExceptionGroup", "x", group("mail KeyError")),
    ],
    "Python, errors with one cause in a group": [
      traced(
        "ExceptionGroup",
        "x",
        group("pay ValueError").replace("    | Traceback", `${cause}$&`),
      ),
      traced(
        "ExceptionGroup",
        "x",
        group("pay TypeError").replace("    | Traceback", `${cause}$&`),
      ),
    ],
    "Python, groups raised while one group is handled": [
      traced("ExceptionGroup", "x", during(group("sync KeyError"), "report")),
      traced("ExceptionGroup", "x", during(group("sync KeyError"), "retry")),
    ],
    "Ruby, blocks in two methods": [
      traced("RuntimeError", "no", rubyBlock("total")),
      traced("RuntimeError", "no", rubyBlock("refund")),
    ],
    "Ruby, blocks outside a method, as in a Rakefile": [
      traced("RuntimeError", "no disk", rubyBlock("<top (required)>")),
      traced("RuntimeError", "card refused", rubyBlock("<top (required)>")),
    ],
    "Ruby, a library called from two places": [
      traced("Net::OpenTimeout", "x", rubyHttp("/usr/local", "pay")),
      traced("Net::OpenTimeout", "x", rubyHttp("/usr/local", "mail")),
    ],
    "PHP, two jobs in one file": [
      traced("RuntimeException", "no disk", phpJob(5)),
      traced("RuntimeException", "card refused", phpJob(9)),
    ],
    "PHP, two routes in one file": [
      traced("PDOException", "no table", phpRoute(5)),
      traced("PDOException", "server has gone away", phpRoute(9)),
    ],
    "PHP, a warning in two closures": [
      traced("ErrorException", "no key a", phpWarning("{closure}", false)),
      traced("ErrorException", "no key b", phpWarning("{closure}", false)),
    ],
    "PHP, two closures from Sentry's SDK": ["no disk", "card refused"].map((message) =>
      sentry("E", message, [{ filename: "/app/jobs.php", function: "App\\{closure}", lineno: 5 }]),
    ),
    "Go, other errors joined": [
      goHandle("*errors.joinError", "no disk\ncard refused"),
      goHandle("*errors.joinError", "no disk\ntoo late"),
    ],
    "PHP, methods as jobs": ["no disk", "card refused"].map((message) =>
      traced("E", message, phpJob(5).replaceAll("Shop\\{closure}", "Cart->total")),
    ),
  };
  for (const [name, events] of Object.entries(apart))
    assert.equal(new Set(events.map((event) => describe(event).hash)).size, events.length, name);
});

test("Go, Python, Ruby and PHP: one problem stays together", () => {
  const goLibrary = (file: string) =>
    traced(
      "*net.OpError",
      "x",
      `net/http.(*conn).serve(0x1)\n\t${file}:2161 +0x6dc\nmain.handle(...)\n\t/app/main.go:9`,
    );
  const together: Record<string, Event[]> = {
    "Go, errors.New with another number": [
      goHandle("*errors.errorString", "order 12 failed"),
      goHandle("*errors.errorString", "order 7 failed"),
    ],
    "Go, more errors joined": [
      goHandle("*errors.joinError", "order 1 failed\nno disk"),
      goHandle("*errors.joinError", "no disk\norder 2 failed\norder 3 failed"),
    ],
    "Go, a name written with %q": [
      goHandle("*errors.errorString", 'user "kim" not found'),
      goHandle("*errors.errorString", 'user "sam o\'neil" not found'),
    ],
    "PHP, a warning in a method, with a closure of the framework": [
      traced("ErrorException", "no key kim", phpWarning("Cart->total", true)),
      traced("ErrorException", "no key sam", phpWarning("Cart->total", true)),
    ],
    "PHP, a warning in a method, with a closure of the app": [
      traced("ErrorException", "no key kim", phpWarning("Cart->total", false)),
      traced("ErrorException", "no key sam", phpWarning("Cart->total", false)),
    ],
    "Go, fmt.Errorf with a name": [
      goHandle("*fmt.wrapError", "load user kim: no disk"),
      goHandle("*fmt.wrapError", "load user sam: no disk"),
    ],
    "Python, a group raised while others are handled": [
      traced("ExceptionGroup", "x", during(group("sync KeyError"), "report")),
      traced("ExceptionGroup", "x", during(group("poll OSError"), "report")),
    ],
    "Go, a type that says something": [
      goHandle("*errors.PaymentError", "no disk"),
      goHandle("*errors.PaymentError", "card refused"),
    ],
    "Go, installed elsewhere": [
      "/usr/local/go/src/net/http/server.go",
      "/usr/local/go1.27.5/src/net/http/server.go",
      "/usr/lib/go-1.22/src/net/http/server.go",
      "/opt/hostedtoolcache/go/1.27.5/x64/src/net/http/server.go",
      "C:/Program Files/Go/src/net/http/server.go",
      "net/http/server.go",
      "/gopath/pkg/mod/github.com/x/router@v1.2.3/router.go",
      "github.com/x/router@v1.2.3/router.go",
    ].map(goLibrary),
    "Go, one app built in three ways": [
      "/app/cart/cart.go",
      "C:/my app/cart.go",
      "shop/cart.go",
    ].map((file) =>
      traced("panic", "x", `shop/cart.(*Cart[...]).Total(0x6f, 0x3)\n\t${file}:4 +0xd9`),
    ),
    "Python, more errors in a group": [
      traced("ExceptionGroup", "x", group("pay ValueError")),
      traced("ExceptionGroup", "y", group("pay ValueError", "pay ValueError")),
      traced("ExceptionGroup", "z", group("mail KeyError", "pay ValueError")),
    ],
    "Ruby, installed elsewhere": [
      "/usr/local",
      "/usr",
      "/opt/rbenv/versions/3.3.6",
      "/home/app/.rvm/rubies/ruby-3.3.6",
      "/home/app/.asdf/installs/ruby/3.3.6",
    ].map((folder) => traced("Net::OpenTimeout", "x", rubyHttp(folder, "pay"))),
    "PHP, a closure that moved": [
      traced("RuntimeException", "no disk 1", phpJob(5)),
      traced("RuntimeException", "no disk 2", phpJob(9)),
    ],
  };
  for (const [name, events] of Object.entries(together))
    assert.equal(new Set(events.map((event) => describe(event).hash)).size, 1, name);
});

test("a stack trace or a fingerprint that isn't text is no reason to fail", async (t) => {
  const { store } = await setup(t);
  const hostile = JSON.parse('{"toString":null}') as object;
  const event = { ...traced("E", "m", ""), time: Date.now() };
  await store.write(() =>
    store.addEvents(1, [
      { ...event, data: { attributes: { "exception.stacktrace": hostile } } },
      { ...event, data: { fingerprint: [hostile] } },
    ]),
  );
  assert.equal(store.issues("open").length, 2);
});

test("Go, Python, Ruby and PHP: the place", () => {
  const place = (stack: string) => describe(traced("E", "m", stack)).place;
  const generic = (file: string) => place(`main.(*Cart[...]).Total(0x6f, 0x3)\n\t${file}:4 +0xd9`);
  assert.equal(generic("/app/cart.go"), "main.Cart.Total in cart.go");
  assert.equal(generic("shop/cart/cart.go"), "main.Cart.Total in cart.go");
  assert.equal(generic("C:/app/cart.go"), "main.Cart.Total in cart.go");
  assert.equal(place(group("pay ValueError")), "pay in jobs.py");
  assert.equal(place(rubyBlock("total")), "block in total in cart.rb");
  assert.equal(place(rubyBlock("<main>")), "cart.rb");
  assert.equal(place(rubyHttp("/usr/local", "pay")), "send_it in pay.rb");
  assert.equal(place(phpJob(5)), "jobs.php");
  assert.equal(place(phpRoute(5)), "routes.php");
});

test("an update of the server doesn't make new issues of old ones", () => {
  const firefox = "total@https://shop.example/cart.js:12:7\n@https://shop.example/a.js:1:1";
  const rubyClass = "/app/a.rb:8:in `block in <class:Cart>': dyn (E)\n\tfrom /app/a.rb:3:in `show'";
  const chained = `${python(1, 3)}\n\nThe above exception was the direct cause of the following exception:\n\n${python(2, 9)}`;
  const events = [
    traced("TypeError", "a", js(12)),
    traced("Error", "x", node),
    traced("Error", "card declined", "Error: x\n    at /app/routes.js:12:5"),
    traced("Error", "x", "Error: x\n    at Object.<anonymous> (/srv/internal/net/http.js:50:5)"),
    // An error of a build has lines that look like Go's.
    traced("Error", "x", "Error: x\n  shop/a.go:3:5: undefined: y\n    at run (/app/a.js:1:2)"),
    traced("TypeError", "x", firefox),
    traced("Error", "disk full", ""),
    logged("payment failed 7 for kim"),
    sentry("E", "a", [{ filename: "/app/a.js", function: "run", lineno: 1 }]),
    sentry("A", "a", [], ["{{ default }}", "eu"]),
    traced("KeyError", "a", python(1, 3)),
    traced("RuntimeError", "a", chained),
    traced("RuntimeError", "a", `${group("pay ValueError")}\n\n${python(1, 3)}`),
    traced("IOOBE", "a", java(5)),
    traced("Range", "a", csharp(4)),
    traced("panic", "a", go(12)),
    traced("*fs.PathError", "a", "shop/cart.Sum[...](...)\n\t/src/internal/cart/cart.go:4 +0x1"),
    traced("panic", "a", `main._Cfunc_run()\n\t_cgo_gotypes.go:46 +0x3a\n${go(12)}`),
    traced("*fmt.wrapError", "load user kim: no disk", go(12)),
    traced("ArgumentError", "a", ruby(1)),
    traced("RuntimeError", "a", rubyClass),
    traced("Exception", "a", php(4)),
    traced("Exception", "a", `Exception: a in /app/db.php:3\nStack trace:\n${php(4)}`),
    traced("Exception", "a", "Exception: a in /app/top.php:3\nStack trace:\n#0 {main}"),
  ];
  const hashes = events.map((event) => describe(event).hash.slice(0, 8));
  // If this fails, everyone gets a message for each error that they already know.
  assert.deepEqual(
    hashes.join(" "),
    "04e10397 d3a78a05 95b7d99b dc423d80 34cc6535 c622d12c f4f0232e 8eddf6b3 488dd270 4a17d8ae " +
      "3bb5710b 48088388 41bb7302 ea6238c9 042e161d a4faba63 63e92187 a4faba63 89882f72 100082db " +
      "008f23b0 f182fd8c f182fd8c b75fa2d4",
  );
});

test("a hostile stack doesn't hold up the server", () => {
  const started = performance.now();
  for (const part of ["at ", "at a (", "\n  at a", "(", ":", 'File "', "'", "a@", "0", "\n#1 a"])
    describe(traced("E", part.repeat(10_000), part.repeat(300_000)));
  for (const part of [" ", " | ", " +", "+-", " in ", "/go/1", "block (2 levels) in "]) {
    describe(traced("E", "x", `${part.repeat(100_000)}\n+${"-".repeat(40)}`));
    describe(traced("E", "x", `x${part.repeat(100_000)} in /a.php:1\nStack trace:\n#0 ${part}`));
    describe(traced("E", "x", `\t${part.repeat(80)}/src/a.go:1\n`.repeat(400)));
  }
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
  // What a check found goes to who hears about its environment.
  const own = { time: Date.now(), kind: "error" as const, env: "live", message: "expires" };
  await store.write(() => store.addEvents(1, [own], { isOwn: true }));
  assert.equal(store.issues("open").find(({ env }) => env === "live")?.count, 1);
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

test("a new error that makes a job fail is in the message about the job", async (t) => {
  const { store, alerts, sent, last, tell } = await shared(t);
  const report = (...events: Event[]) => store.write(() => store.addEvents(1, events));
  // They are sent together, so the error can be first. The name is kept as the job has it.
  const job = `password=hunter2 for kim@shop.example ${"x".repeat(200)}`;
  await report(event("boom", "1", job));
  await tell();
  assert.deepEqual(sent, [], "it waits for the run");
  await fail(store, job.slice(0, 200), "1");
  await tell();
  assert.equal(sent.length, 1);
  assert.match(last(), /^password.*\nTypeError: boom: New at boom in cart\.js$/s);
  assert.equal(alerts.errors(1)[0]?.issue, store.issues("open")[0]?.id);
  // It was told, wherever it happens next.
  await report(event("boom"), event("boom", "1", "other"));
  await tell(10 * MINUTE);
  assert.equal(sent.length, 1);

  // Only the second run makes the job fail.
  const twice = { failures: 2 };
  await fail(store, "a", "1", twice);
  await report(event("again", "1", "a"));
  await tell();
  await report(event("again", "2", "a"));
  await fail(store, "a", "2", twice);
  await tell();
  assert.deepEqual(sent.splice(1), ["2 jobs need attention"]);
  assert.match(last(), /^a: .*\nTypeError: again: /s);
  assert.doesNotMatch(last(), /boom/, "that was told before");
  await tell(10 * MINUTE);
  assert.equal(sent.length, 1);
});

test("an error has its own alert when no message about a job names it", async (t) => {
  const { store, sent, tell } = await shared(t);
  const cases: [string, () => Promise<unknown>][] = [
    ["the run never ends", () => Promise.resolve()],
    ["another job failed", () => fail(store, "other", "1")],
    ["one failure is allowed", () => fail(store, "b", "1", { failures: 3 })],
    ["another environment", () => fail(store, "c", "1", {}, "staging")],
    ["the message was sent before", () => fail(store, "d", "1").then(() => tell())],
  ];
  for (const [index, [name, end]] of cases.entries()) {
    const job = "xabcd"[index] ?? "";
    await end();
    await store.write(() => store.addEvents(1, [event(`case ${job}`, "1", job)]));
    await tell(index * 10 * MINUTE + 10_000);
    const own = sent.splice(0).filter((title) => title.startsWith("New error"));
    assert.deepEqual(own, [`New error: TypeError: case ${job}`], name);
  }
});

test("an error that breaks a job isn't hidden by an answer, and is a change of its time", async (t) => {
  const { store, alerts, sent, tell } = await shared(t);
  await store.write(() => store.addEvents(1, [event("back", "1", "a")]));
  await fail(store, "b", "1");
  await tell();
  await store.write(() => store.resolve(1, "fixed", "Kim", Date.now() - 2 * HOUR));
  // It comes back with a job that joins an older alert.
  await store.write(() => store.run("UPDATE issues SET created = 1, first = 1"));
  await store.write(() => store.run("UPDATE alerts SET opened = opened - ?", MINUTE));
  const before = Date.now();
  await store.write(() => store.addEvents(1, [event("back", "2", "a")]));
  await fail(store, "a", "2");
  await tell();
  assert.deepEqual(sent, ["b is failing", "2 jobs need attention"]);
  assert.equal(alerts.errors(1).length, 1);
  assert.equal(store.movedIssues(before - 1, 10).length, 1);

  // A job that is late already, and somebody knows.
  const late = { job: "c", env: "production", state: "ok" as const, config: { grace: 1 } };
  const config = { ...late.config, schedule: "every 1 minute" };
  await store.write(() => store.ping(1, { ...late, config }, Date.now() - HOUR));
  await store.write(() => store.tick(Date.now()));
  await tell();
  await store.write(() => alerts.acknowledge(1, "Kim", undefined, Date.now()));
  await store.write(() => store.addEvents(1, [event("hidden", "1", "c")]));
  await fail(store, "c", "1");
  await tell(10_000);
  assert.equal(sent.at(-1), "New error: TypeError: hidden");
});

test("many jobs that fail together leave their errors to a message of their own", async (t) => {
  const { store, sent, tell } = await shared(t);
  for (const job of ["a", "b", "c", "d", "e", "f"]) {
    await store.write(() => store.addEvents(1, [event(`bug ${job}`, "1", job)]));
    await fail(store, job, "1");
  }
  await tell();
  await tell(10_000);
  assert.deepEqual(sent, ["6 jobs need attention", "6 new errors"]);
});

test("an error isn't lost when the message about its job is dropped", async (t) => {
  const { store, alerts, sent, last, tell } = await shared(t);
  await store.write(() => store.addEvents(1, [event("gone", "1", "c")]));
  await fail(store, "c", "1");
  await tell(0, false);
  await store.write(() => store.remove(store.find(1, "c", "production") as Job, Date.now()));
  await tell(MINUTE);
  await tell(2 * MINUTE);
  assert.deepEqual(sent, ["New error: TypeError: gone"]);

  // One that was sent isn't told again, nor with the next change, which may get the same number.
  await store.write(() => store.addEvents(1, [event("sent", "1", "d")]));
  await fail(store, "d", "1");
  await tell(3 * MINUTE);
  await store.write(() => store.remove(store.find(1, "d", "production") as Job, Date.now()));
  await fail(store, "e", "1");
  await tell(10 * MINUTE);
  assert.deepEqual(sent.splice(1), ["d is failing", "e is failing"]);
  assert.doesNotMatch(last(), /sent/);

  // Somebody has answered, and saw the error on the alert's page.
  await store.write(() => store.addEvents(1, [event("seen", "1", "f")]));
  await fail(store, "f", "1");
  await tell(20 * MINUTE, false);
  const alert = store.issues("open").find(({ title }) => title.includes("seen"))?.alert ?? 0;
  await store.write(() => alerts.acknowledge(alert, "Kim", undefined, Date.now()));
  await store.write(() => store.remove(store.find(1, "f", "production") as Job, Date.now()));
  await tell(30 * MINUTE);
  assert.ok(!sent.includes("New error: TypeError: seen"));
});

test("an error isn't lost when one channel drops its message and another gives up", async (t) => {
  const { store } = await shared(t);
  const sent: string[] = [];
  let isUp = false;
  const refuse = () => Promise.reject(new Error("no"));
  const send = ({ title }: Message) => (isUp ? Promise.resolve(void sent.push(title)) : refuse());
  const alerts = new Alerts(store, [
    { name: "chat", send: refuse },
    { name: "calls", send, reserve: () => "x" },
  ]);
  const tell = async (later: number) => {
    await store.write(() => alerts.group(Date.now() + later));
    await alerts.deliver(Date.now() + later);
  };
  await store.write(() => store.addEvents(1, [event("lost", "1", "a")]));
  await fail(store, "a", "1");
  await tell(0);
  await store.write(() => store.ping(1, { job: "a", env: "production", state: "ok" }, Date.now()));
  isUp = true;
  await tell(HOUR);
  assert.equal(store.issues("open")[0]?.told, 1, "the chat may still get it");
  await store.write(() => store.run("UPDATE deliveries SET created = 1"));
  await tell(2 * HOUR);
  await tell(3 * HOUR);
  assert.ok(sent.includes("New error: TypeError: lost"), sent.join());

  // The chat is removed from the settings while its message waits.
  isUp = false;
  await store.write(() => store.addEvents(1, [event("left", "1", "b")]));
  await fail(store, "b", "1");
  await tell(4 * HOUR);
  await store.write(() => store.ping(1, { job: "b", env: "production", state: "ok" }, Date.now()));
  alerts.channels.shift();
  isUp = true;
  await tell(5 * HOUR);
  await tell(6 * HOUR);
  assert.ok(sent.includes("New error: TypeError: left"), sent.join());
});

test("an error that only a channel for some jobs told of isn't lost for the others", async (t) => {
  const { store } = await shared(t);
  const sent: string[] = [];
  let isUp = false;
  const refuse = () => Promise.reject(new Error("no"));
  const alerts = new Alerts(store, [
    { name: "own", send: () => Promise.resolve(undefined) },
    {
      name: "all",
      send: ({ title }) => (isUp ? Promise.resolve(void sent.push(title)) : refuse()),
    },
  ]);
  const tell = async (later: number) => {
    await store.write(() => alerts.group(Date.now() + later));
    await alerts.deliver(Date.now() + later);
  };
  const limited = `INSERT INTO channels (name, kind, settings, changed, jobs)
    VALUES ('own', 'slack', '{}', 0, '["a", "b"]')`;
  await store.write(() => store.run(limited));

  // The other channel gives up.
  await store.write(() => store.addEvents(1, [event("lost", "1", "a")]));
  await fail(store, "a", "1");
  await tell(0);
  await store.write(() => store.run("UPDATE deliveries SET created = 1"));
  await tell(HOUR);
  isUp = true;
  await tell(2 * HOUR);
  assert.ok(sent.includes("New error: TypeError: lost"), sent.join());

  // The job is deleted while its message waits.
  isUp = false;
  await store.write(() => store.addEvents(1, [event("left", "1", "b")]));
  await fail(store, "b", "1");
  await tell(3 * HOUR);
  // What the other channel is later makes no difference.
  await store.write(() => store.run("DELETE FROM channels"));
  await store.write(() => store.remove(store.find(1, "b", "production") as Job, Date.now()));
  isUp = true;
  await tell(4 * HOUR);
  await tell(5 * HOUR);
  assert.ok(sent.includes("New error: TypeError: left"), sent.join());

  // Nobody heard of it, and only then there is a channel for all jobs.
  const [all] = alerts.channels.splice(1);
  await store.write(() => store.run(limited.replace('"b"', '"c"')));
  await store.write(() => store.addEvents(1, [event("late", "1", "c")]));
  await fail(store, "c", "1");
  await store.write(() => alerts.group(Date.now() + 6 * HOUR));
  alerts.channels.push(all as Channel);
  await store.write(() => store.remove(store.find(1, "c", "production") as Job, Date.now()));
  await tell(7 * HOUR);
  assert.ok(sent.includes("New error: TypeError: late"), sent.join());
});

test("a merged error isn't lost when the message about its job is", async (t) => {
  for (const isDeleted of [false, true]) {
    const { store, alerts, sent, tell } = await shared(t);
    await store.write(() => store.addEvents(1, [event("known", "1")]));
    await tell();
    await store.write(() => {
      store.resolve(1, "fixed", "Kim", Date.now());
      store.resolve(1, "open", "Kim", Date.now());
      store.addEvents(1, [event("lost", "1", "a")]);
    });
    await fail(store, "a", "1");
    await tell(HOUR, false);
    // The job works again before anybody can be told.
    const ok = { job: "a", env: "production", state: "ok" as const };
    await store.write(() => store.ping(1, ok, Date.now()));
    await tell(HOUR, false);
    assert.deepEqual([store.issue(2)?.told, alerts.open().length], [1, 0]);
    await store.write(() => store.merge([1, 2], Date.now()));
    if (isDeleted)
      await store.write(() => store.remove(store.find(1, "a", "production") as Job, Date.now()));
    // Something that calls people doesn't for what is over.
    else for (const channel of alerts.channels) channel.reserve = () => "x";
    await tell(2 * HOUR);
    await tell(3 * HOUR);
    const told = sent.filter((title) => title.startsWith("New error"));
    assert.deepEqual(told, Array(2).fill("New error: TypeError: known"), String(isDeleted));
  }
});

const event = (message: string, run?: string, job?: string): Event => ({
  time: Date.now(),
  kind: "error",
  type: "TypeError",
  message,
  data: {
    attributes: {
      "exception.stacktrace": `TypeError: x\n    at ${message.replace(" ", "")} (/srv/cart.js:1:1)`,
      ...(run && { "hoofbeat.job": job, "hoofbeat.run": run }),
    },
  },
});

const fail = (store: Store, job: string, run: string, config = {}, env = "production") =>
  store.write(() => store.ping(1, { job, env, run, state: "fail", config }, Date.now()));

/** A store, and the titles of what was sent. `tell` sends what is due so many milliseconds later. */
async function shared(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  t.after(async () => {
    await store.close();
    rmSync(folder, { recursive: true });
  });
  await store.write(() => store.addProject("test"));
  const sent: string[] = [];
  let text = "";
  const send = ({ title, changes }: Message) => {
    text = lines(changes);
    return Promise.resolve(void sent.push(title));
  };
  const alerts = new Alerts(store, [{ name: "test", send }]);
  const tell = async (later = 0, isUp = true) => {
    const now = Date.now() + later;
    await store.write(() => alerts.group(now));
    if (isUp) await alerts.deliver(now);
  };
  return { store, alerts, sent, last: () => text, tell };
}

test("an ignored error opens again after its time, or after so many more", async (t) => {
  const { store, alerts, step, time } = await setup(t);
  const DAY = 24 * HOUR;
  const ignore = (id: number, how: { ms?: number; times?: number }) =>
    store.write(() => store.resolve(id, "ignored", "Sam", time.now++, how));
  await step(["a"], HOUR);
  await ignore(1, { ms: 7 * DAY });
  assert.equal(alerts.open().length, 0);
  time.now += 6 * DAY;
  assert.deepEqual(await step(["a"], 2 * DAY), []);
  assert.equal(store.issue(1)?.status, "ignored", "nothing happens until it happens again");
  assert.deepEqual(await step(["a", "a"], HOUR), ["Came back: E: a"]);
  assert.equal(store.issue(1)?.reason, "Happened again after 1 week of being ignored");
  assert.deepEqual(await step(["a"], HOUR), []);

  // A flood in one request is told once, and starts no new count.
  await ignore(1, { times: 100 });
  assert.deepEqual(await step(Array.from({ length: 99 }, () => "a")), []);
  assert.equal(store.issue(1)?.more, 1);
  // What a queue held back since before that doesn't count.
  assert.deepEqual(await step(["a", "a"], MINUTE, { time: time.now - DAY }), []);
  assert.equal(store.issue(1)?.more, 1);
  assert.deepEqual(await step(Array.from({ length: 500 }, () => "a")), ["Came back: E: a"]);
  const { reason, count, more, until } = store.issue(1) ?? {};
  assert.deepEqual([reason, count, more, until], ["Happened 100 more times", 606, null, null]);
  // Ignored for good, or marked as something else, it forgets the count.
  await ignore(1, { times: 1 });
  await ignore(1, {});
  assert.deepEqual(await step(["a"]), []);
  await ignore(1, { times: 1 });
  assert.deepEqual(await step(["a"]), ["Came back: E: a"]);
  assert.equal(store.issue(1)?.reason, "Happened once more");
});

test("merged errors are one, and each can be taken out again", async (t) => {
  const { store, alerts, step, time } = await setup(t);
  const merge = (...ids: number[]) => store.write(() => store.merge(ids, time.now));
  const counts = () =>
    store
      .rows("SELECT count, part, status FROM issues ORDER BY id")
      .map((row) => Object.values(row));
  await step(["a", "a"], HOUR, { release: "1.0" });
  await step(["b", "b", "b"], HOUR, { release: "1.1" });
  await step(["c"], HOUR, { release: "1.1" });
  assert.equal(alerts.open().length, 3);
  // A chain: c into b, and then b into a.
  await merge(3, 2);
  assert.deepEqual(store.issues("open").map(({ id, count }) => [id, count]), [[2, 4], [1, 2]]); // prettier-ignore
  assert.deepEqual(alerts.open().map(({ id }) => id), [2, 1]); // prettier-ignore
  await merge(3, 1);
  assert.deepEqual(counts(), [
    [6, null, "open"],
    [3, 1, "merged"],
    [1, 1, "merged"],
  ]);
  assert.deepEqual([alerts.open().length, store.countIssues({}), store.issue(3)?.id], [1, 1, 1]);
  assert.deepEqual(await step(["b", "c"], HOUR, { release: "1.1" }), [], "nobody is told twice");
  assert.deepEqual(store.movedIssues(0, 10).map(({ id }) => id), [1]); // prettier-ignore
  await store.flush();
  assert.equal((await store.samples(1, 10)).length, 8);

  // Marked under any of its numbers, it comes back as one, in a release that none of them had.
  await store.write(() => store.resolve(2, "fixed", "Sam", time.now));
  assert.equal(alerts.open().length, 0);
  time.now += HOUR;
  assert.deepEqual(await step(["a", "b", "c"], HOUR, { release: "1.1" }), []);
  assert.deepEqual(await step(["c", "b"], HOUR, { release: "1.2" }), ["Came back: E: a"]);
  assert.equal(store.issue(1)?.count, 13);

  await store.write(() => {
    store.takeOut(1, 2);
    store.takeOut(1, 2);
    store.takeOut(3, 3);
  });
  assert.deepEqual(counts(), [
    [7, null, "open"],
    [6, null, "open"],
    [4, 1, "merged"],
  ]);
  assert.deepEqual(await step(["b"], HOUR), []);
  assert.equal(store.issue(2)?.count, 7);
  await store.write(() => store.resolve(2, "fixed", "Sam", time.now));
  time.now += HOUR;
  assert.deepEqual(await step(["b"], HOUR, { release: "1.2" }), [], "it was there before the fix");
});

test("merged errors go on in an alert that people were told of", async (t) => {
  const { store, alerts, step, time } = await setup(t);
  const merge = (...ids: number[]) => store.write(() => store.merge(ids, time.now));
  const mark = (id: number, status: "fixed" | "ignored" | "open") =>
    store.write(() => store.resolve(id, status, "Sam", time.now));
  await step(["a"], HOUR);
  await step(["b"], HOUR);
  for (const status of ["fixed", "ignored"] as const) {
    await mark(1, status);
    await assert.rejects(merge(1, 2), /Only open errors/);
  }
  // Opened by hand, it has no open alert of its own.
  await mark(1, "open");
  await merge(1, 2);
  assert.deepEqual(
    alerts.open().map(({ id, jobs }) => [id, jobs.map(({ job, issue }) => [job, issue])]),
    [[2, [["E: a", 1]]]],
  );
  assert.deepEqual(await step(["a", "b"], 2 * HOUR), []);
  // Taken out, it is in the same alert, which is over when both are marked.
  await store.write(() => store.takeOut(1, 2));
  assert.deepEqual(alerts.open()[0]?.jobs.map(({ issue }) => issue), [1, 2]); // prettier-ignore
  await mark(1, "ignored");
  assert.equal(alerts.open().length, 1);
  await mark(2, "ignored");
  assert.equal(alerts.open().length, 0);

  // Two that wait for the same message, and one of them was told of.
  await step(["d"], MINUTE);
  await step(["e", "f"], MINUTE);
  await merge(3, 4);
  time.now += HOUR;
  assert.deepEqual(await step([], HOUR), ["New error: E: f"]);

  // Those that share an alert are one line of it.
  await step(["g", "h", "i"], HOUR);
  await merge(6, 7);
  assert.deepEqual(alerts.open()[0]?.jobs.map(({ issue }) => issue), [6, 8]); // prettier-ignore
});

test("a merge doesn't hide an error that nobody was told of", async (t) => {
  const { store, step, time } = await setup(t);
  const merge = () => store.write(() => store.merge([1, 2], time.now));
  await step(["a"], MINUTE);
  // Opened by hand, it was told, but its alert is over.
  for (const status of ["fixed", "open"] as const)
    await store.write(() => store.resolve(1, status, "Sam", time.now));
  assert.deepEqual(await step(["b"], MINUTE), [], "it waits for more");
  await merge();
  await store.write(() => store.takeOut(1, 2));
  assert.deepEqual([store.issue(1)?.told, store.issue(2)?.told], [0, 0]);
  await merge();
  time.now += HOUR;
  assert.deepEqual(await step([], HOUR), ["New error: E: a"]);
  assert.deepEqual(await step(["a", "b"], HOUR), []);
});

test("what Hoofbeat itself found before an upgrade is known as its own again", async (t) => {
  const { store, time } = await setup(t);
  const find = () =>
    store.write(() =>
      store.addEvents(1, [{ ...traced("E", "own", ""), time: time.now }], { isOwn: true }),
    );
  await find();
  store.run("UPDATE issues SET owner = NULL");
  await find();
  assert.equal(store.issue(1)?.owner, 0);
  store.run("UPDATE issues SET owner = 7");
  await find();
  assert.equal(store.issue(1)?.owner, 7, "that of a check stays");
});

test("errors in the alert of a job can be merged when that is over", async (t) => {
  const { store, alerts, step, time } = await setup(t);
  const merge = (...ids: number[]) => store.write(() => store.merge(ids, time.now));
  const ping = async (job: string, state: "ok" | "fail") => {
    await store.write(() => store.ping(1, { job, env: "production", state }, time.now));
    await store.write(() => alerts.group(time.now));
  };
  await step(["whole"], HOUR);
  // Two jobs in one alert, each with an error of its own.
  for (const [job, name] of [
    ["import", "b"],
    ["export", "c"],
  ] as const) {
    await store.write(() => {
      store.addEvents(1, [{ ...traced("E", name, ""), time: time.now }]);
      store.run("UPDATE issues SET job = ? WHERE told = 0", job);
    });
    await ping(job, "fail");
    time.now += MINUTE;
  }
  const { alert, cause } = store.issue(2) ?? {};
  assert.equal(store.issue(3)?.alert, alert);
  await assert.rejects(merge(1, 2), /^Error: "E: b" is part of the alert of a job\. Merge it when/);
  await ping("import", "ok");
  await ping("export", "ok");
  time.now += 6 * MINUTE;
  await store.write(() => alerts.group(time.now));
  assert.ok(alerts.get(Number(alert))?.closed);

  await merge(1, 2, 3);
  assert.equal(alerts.open().length, 1, "it goes on in its own alert");
  const seen = (...range: number[]) =>
    alerts.errors(Number(alert), ...range).map(({ job, status, issue }) => [job, status, issue]);
  assert.deepEqual(seen(), [["E: b", "failing", 1]]);
  // A message about the second job, which still waits, names the error of that one.
  assert.deepEqual(seen(Number(cause) + 1), [["E: c", "failing", 1]]);
  await store.write(() => store.resolve(1, "fixed", "Sam", time.now));
  assert.deepEqual(seen(), [["E: b", "ok", 1]]);
});

test("a merged error is as open as the whole in an alert that goes on", async (t) => {
  const { store, alerts, step, time } = await setup(t);
  await step(["a"], MINUTE);
  await step(["b", "c"], 10 * MINUTE);
  await step([]);
  const seen = () => alerts.changes(2).map(({ job, status }) => [job, status]);
  await store.write(() => store.merge([1, 2], time.now));
  assert.deepEqual(seen(), [["E: b", "failing"], ["E: c", "failing"]]); // prettier-ignore
  // It is over without it.
  await store.write(() => store.resolve(3, "fixed", "Sam", time.now));
  assert.ok(alerts.get(2)?.closed);
  assert.deepEqual(seen(), [["E: b", "ok"], ["E: c", "ok"]]); // prettier-ignore
});

test("a merge keeps the latest releases of each", async (t) => {
  const { store, step, time } = await setup(t);
  await step(["a", "b"]);
  const names = (name: string) => JSON.stringify(Array.from({ length: 90 }, (_, n) => name + n));
  store.run("UPDATE issues SET releases = iif(id = 1, ?, ?)", names("a"), names("b"));
  await store.write(() => store.merge([1, 2], time.now));
  const releases = JSON.parse(store.issue(1)?.releases ?? "") as string[];
  assert.deepEqual([releases.length, releases[0]], [100, "b40"]);
  assert.deepEqual(releases.slice(-2), ["b89", "a89"]);
  await store.write(() => store.resolve(1, "fixed", "Sam", time.now));
  time.now += HOUR;
  assert.deepEqual(await step(["a"], HOUR, { release: "a89" }), []);
});

test("what is taken out again is never silent", async (t) => {
  const { store, alerts, step, time } = await setup(t);
  await step(["a"], MINUTE, { release: "1" });
  await step(["b"], MINUTE, { release: "1" });
  // Nobody was told of b yet. Taken out, it is in the alert of a.
  await store.write(() => {
    store.merge([1, 2], time.now);
    store.takeOut(1, 2);
  });
  const about = () => alerts.open().map(({ jobs }) => jobs.map(({ job }) => job));
  assert.deepEqual(about(), [["E: a", "E: b"]]);
  // Marked as fixed together, each comes back by itself.
  await store.write(() => {
    store.merge([1, 2], time.now);
    store.resolve(1, "fixed", "Sam", time.now);
    store.takeOut(1, 2);
  });
  assert.deepEqual([store.issue(2)?.status, store.issue(2)?.changed_by], ["fixed", "Sam"]);
  assert.match(String(store.issue(2)?.reason), /^New/);
  time.now += HOUR;
  assert.deepEqual(await step(["b"], HOUR, { release: "1" }), []);
  assert.deepEqual(await step(["b"], HOUR, { release: "2" }), ["Came back: E: b"]);
  assert.deepEqual(about(), [["E: b"]]);
});

test("only errors of one place can be merged, and not what Hoofbeat found", async (t) => {
  const { store, step, time } = await setup(t);
  await store.write(() => store.addProject("other"));
  await step(["a", "b"]);
  await step(["a"], 1, { env: "staging" });
  await step(["a"], 1, { env: "Production" });
  await store.write(() => {
    store.addEvents(2, [{ ...traced("E", "a", ""), time: time.now }]);
    store.run("UPDATE issues SET owner = 9 WHERE id = 2");
  });
  const merge = (...ids: number[]) => store.write(() => store.merge(ids, time.now));
  await assert.rejects(merge(1, 3), /same project and environment/);
  await assert.rejects(merge(1, 4), /same project and environment/, "alerts tell them apart");
  await assert.rejects(merge(1, 5), /same project and environment/);
  await assert.rejects(merge(1, 2), /Hoofbeat itself/);
  // It is told once, so it would never open again.
  const own = { time: time.now, kind: "error" as const, message: "expires" };
  await store.write(() => store.addEvents(1, [own], { isOwn: true }));
  await assert.rejects(merge(1, 6), /Hoofbeat itself/);
  for (const how of [{ ms: HOUR }, { times: 1 }])
    await assert.rejects(
      store.write(() => store.resolve(6, "ignored", "Sam", time.now, how)),
      /only be ignored for good/,
    );
  await store.write(() => store.resolve(6, "ignored", "Sam", time.now));
  await assert.rejects(merge(1, 1, 99, Number.NaN), /two or more/);
  await step(["c"]);
  assert.equal(store.countIssues({}), 6);
  await merge(7, 1);
  assert.equal(store.countIssues({}), 5);
  await assert.rejects(merge(7, 1), /two or more/);
  await store.removeProject(1);
  assert.deepEqual(store.rows("SELECT id FROM issues"), [{ __proto__: null, id: 5 }]);
});

test("a merged error lives as long as the one that it is part of", async (t) => {
  const { store, step, time } = await setup(t);
  await step(["a", "b", "c", "d", "e", "e2"]);
  await store.write(() => {
    store.merge([1, 2], time.now);
    store.merge([3, 4], time.now);
    store.split(5);
  });
  time.now += 80 * 24 * HOUR;
  await step(["a"]);
  time.now += 20 * 24 * HOUR;
  await store.prune(90, time.now);
  assert.deepEqual(
    store.rows("SELECT id FROM issues ORDER BY id").map(({ id }) => id),
    [1, 2, 5],
  );
  assert.deepEqual(await step(["b"]), []);
  assert.equal(store.issue(1)?.count, 4);
  assert.deepEqual(store.rows("PRAGMA foreign_key_check"), []);
});

test("merged and ignored errors still count for the most of a day", async (t) => {
  const { store, step, time } = await setup(t);
  const letters = (n: number) => String(n).replace(/\d/g, (c) => "abcdefghij"[Number(c)] ?? "");
  await step(Array.from({ length: 4999 }, (_, index) => letters(index)));
  await store.write(() => store.merge([1, 2, 3], time.now));
  await step(["one more", "too many", "far too many"]);
  const [row] = store.rows("SELECT count(*) AS n FROM issues");
  assert.equal(row?.["n"], 5001);
  await step([letters(1), letters(2)]);
  assert.equal(store.issue(1)?.count, 5);
});

test("an error that was split is grouped by its message too", async (t) => {
  const { store, step, time } = await setup(t);
  const send = (...messages: string[]) =>
    store.write(() =>
      store.addEvents(
        1,
        messages.map((message) => ({ ...traced("E", message, js(1)), time: time.now })),
      ),
    );
  assert.deepEqual(await send("order 1 is late", "card 7 was refused"), [1, 1]);
  for (const status of ["fixed", "ignored"] as const) {
    await store.write(() => store.resolve(1, status, "Sam", time.now));
    await assert.rejects(
      store.write(() => store.split(1)),
      /Only open errors can be split/,
    );
  }
  await store.write(() => store.resolve(1, "open", "Sam", time.now));
  await store.write(() => store.split(1));
  assert.deepEqual(
    await send("order 2 is late", "card 8 was refused", "order 3 is late"),
    [2, 3, 2],
  );
  assert.deepEqual([store.issue(1)?.count, store.issue(2)?.count], [2, 2]);
  assert.deepEqual(await step([]), ["3 new errors"]);
  // What was split can be merged again.
  await store.write(() => store.merge([1, 2], time.now));
  assert.deepEqual(await send("order 4 is late"), [2]);
  assert.equal(store.issue(1)?.count, 5);
});

test("an error in the shared environment is split too", async (t) => {
  const { store, step, time } = await setup(t);
  for (let index = 0; index < 50; index++) await step(["a"], 1, { env: `env-${index}` });
  const send = (message: string) =>
    store.write(() =>
      store.addEvents(1, [{ ...traced("E", message, js(1)), env: "one-more", time: time.now }]),
    );
  const [first = 0] = await send("order 1 is late");
  assert.equal(store.issue(first)?.env, "other");
  await store.write(() => store.split(first));
  const [late] = await send("order 2 is late");
  const [card] = await send("card 7 was refused");
  assert.equal(new Set([first, late, card]).size, 3);
  assert.deepEqual(await send("order 3 is late"), [late]);
});

test("a release from before a split doesn't bring its messages back", async (t) => {
  const { store, step, time } = await setup(t);
  const send = (message: string, release: string) =>
    step([], HOUR).then(() =>
      store.write(() =>
        store.addEvents(1, [{ ...traced("E", message, js(1)), time: time.now, release }]),
      ),
    );
  await send("order 1 is late", "1.0");
  await send("card 7 was refused", "1.1");
  await store.write(() => store.split(1));
  assert.deepEqual(await send("order 2 is late", "1.2"), [2]);
  assert.equal(store.issue(2)?.releases, '["1.0","1.1","1.2"]');
  await store.write(() => store.resolve(2, "fixed", "Sam", time.now));
  await send("order 3 is late", "1.0");
  assert.equal(store.issue(2)?.status, "fixed");
  await send("order 4 is late", "1.3");
  assert.equal(store.issue(2)?.status, "open");
});

test("a split goes by the message of an exception, and else by what was logged", () => {
  const hash = (value: string | undefined, formatted = "job import failed") => {
    const frames = [{ filename: "/app/a.py", function: "run", lineno: 1 }];
    const event = {
      logentry: { message: "job %s failed", formatted },
      ...(value && { exception: { values: [{ type: "E", value, stacktrace: { frames } }] } }),
    };
    const body = Buffer.from(
      `{}\n{"type":"event"}\n${JSON.stringify({ level: "error", ...event })}`,
    );
    const [found] = parseEnvelope(body, Date.now()).events;
    assert.ok(found);
    return [describe(found).hash, describe(found, true).hash];
  };
  const [[whole, late], [other, refused]] = [hash("order 1 is late"), hash("card refused")];
  assert.equal(whole, other);
  assert.notEqual(late, refused);
  assert.equal(late, hash("order 2 is late", "job export failed")[1]);
  assert.deepEqual(hash(undefined), hash(undefined, "job export failed"));
});

test("a split doesn't count how many errors Go joined", () => {
  const hash = (message: string) =>
    describe(traced("*errors.joinError", message, go(1)), true).hash;
  assert.equal(hash("no disk\norder 1 failed"), hash("order 2 failed\norder 3 failed\nno disk"));
  assert.notEqual(hash("no disk"), hash("too late"));
});
