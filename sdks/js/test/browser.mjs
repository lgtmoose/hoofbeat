// Tries the browser build in a real Chromium: `pnpm test:browser`. `pnpm check` doesn't run this,
// as the browser is a download of its own: `pnpm exec playwright install --only-shell chromium`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (handle) =>
  new Promise((resolve) => {
    const server = createServer(handle).listen(0, () => resolve([server, server.address().port]));
  });

// First, as without a browser nothing else may stay open.
const browser = await chromium.launch();
/** What arrived at the stand-in for Hoofbeat, which is on another origin, as it usually is. */
const got = [];
/** The sessions that were counted. */
const sessions = [];
/** The addresses that the browser sent along. */
const referers = new Set();
/** How fast the pages were. */
const speeds = [];
const [hoofbeat, sendPort] = await listen((request, response) => {
  response.setHeader("access-control-allow-origin", "*");
  if (request.headers.referer) referers.add(request.headers.referer);
  response.setHeader("access-control-allow-headers", "*, authorization");
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    if (request.method === "POST" && request.url === "/v1/sessions")
      sessions.push(JSON.parse(body));
    else if (request.url.startsWith("/v1/vitals")) speeds.push(JSON.parse(body));
    else if (request.method === "POST") got.push({ headers: request.headers, body });
    response.setHeader("content-type", "application/json");
    response.end('{"partialSuccess":{}}');
  });
});
const errors = () =>
  got.map(({ body }) =>
    Object.fromEntries(
      JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords[0].attributes.map((one) => [
        one.key,
        one.value.stringValue ?? one.value.arrayValue.values.map((step) => step.stringValue),
      ]),
    ),
  );
const steps = (error) => error["hoofbeat.steps"].map((step) => step.replace(/^\S+ /, ""));

const modules = {
  react: "react/cjs/react.production.js",
  "react-dom": "react-dom/cjs/react-dom.production.js",
  scheduler: "scheduler/cjs/scheduler.production.js",
  client: "react-dom/cjs/react-dom-client.production.js",
};
const fromReact = createRequire(require.resolve("react-dom/package.json"));
const react = Object.entries(modules).map(([name, path]) => {
  const [folder, ...rest] = path.split("/");
  const root = fromReact.resolve(`${folder}/package.json`).replace("package.json", "");
  const code = readFileSync(root + rest.join("/"), "utf8");
  return `${JSON.stringify(name)}(module, exports, require) {${code}\n}`;
});
const html = `<!doctype html>
<title>Shop</title>
<button id="pay">Pay jane@example.com</button> <input name="card" value="hidden-value" />
<a href="#" data-testid="more"><b>hidden-text</b></a> <p id="root"></p>
<script type="module">
  import * as hoofbeat from "/dist/browser.js";
  hoofbeat.init({ dsn: "http://key@localhost:${sendPort}/1", env: "test", release: "1.2.3", path: window.clean });
  hoofbeat.init({ dsn: "http://key@localhost:${sendPort}/1", env: "test", release: "1.2.3", path: window.clean });
  window.hoofbeat = hoofbeat;
  window.hoofbeatDsn = "http://key@localhost:${sendPort}/1";
</script>
<script>
  function inline() {
    throw new Error("in the page");
  }
  function evaluated() {
    eval("throw new Error('in eval')");
  }
</script>`;
const [site, port] = await listen((request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  const [, folder, file] = pathname.split("/");
  if (folder === "dist") {
    response.setHeader("content-type", "text/javascript");
    return response.end(readFileSync(new URL(`../dist/esm/${file}`, import.meta.url)));
  }
  if (folder === "react.js") return response.end(`window.modules = {${react.join(",\n")}};`);
  if (folder === "picture.svg") {
    response.setHeader("content-type", "image/svg+xml");
    const circles = Array.from(
      { length: 600 },
      (_, n) => `<circle cx="${n}" cy="${(n * 7) % 400}" r="9" fill="hsl(${n} 90% 50%)"/>`,
    ).join("");
    const picture = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400">${circles}</svg>`;
    return setTimeout(() => response.end(picture), 700);
  }
  if (folder === "orders") {
    response.setHeader("content-type", "text/html");
    return response.end(slowPage);
  }
  if (folder === "fail") return response.writeHead(503).end();
  if (folder === "reset") response.setHeader("referrer-policy", "unsafe-url");
  response.setHeader("content-type", "text/html");
  response.end(html);
});

/** The real server, for what it makes of the numbers. */
const [free, serverPort] = await listen(() => {});
await new Promise((resolve) => free.close(resolve));
const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
const token = "a-long-token-for-this-test";
const real = `localhost:${serverPort}`;
const server = spawn(
  process.execPath,
  [fileURLToPath(new URL("../../../server/src/main.ts", import.meta.url))],
  {
    env: { ...process.env, PORT: serverPort, HOOFBEAT_DATA: folder, HOOFBEAT_TOKEN: token },
    stdio: ["ignore", "ignore", "inherit"],
  },
);
const ask = async (path) => {
  const headers = { authorization: `Bearer ${token}` };
  return (await fetch(`http://${real}/api/v1${path}`, { headers })).json();
};
let projects;
for (let tries = 0; !projects && tries < 100; tries++) {
  await wait(100);
  ({ projects } = await ask("/projects").catch(() => ({})));
}
const { key } = projects[0].keys[0];
/** The page shows a line at once, a large picture late, and then a text that moves both down. */
const slowPage = `<!doctype html>
<title>Order</title>
<style>body { margin: 0 } img { display: block; width: 600px; height: 400px }</style>
<div id="late"></div>
<p>Order</p>
<img src="/picture.svg" />
<button>Pay</button>
<script>
  // What the browser itself says, apart from the SDK.
  window.said = { "largest-contentful-paint": [], "layout-shift": [], event: [] };
  for (const type of Object.keys(said))
    new PerformanceObserver((list) => said[type].push(...list.getEntries()))
      .observe({ type, buffered: true, durationThreshold: 16 });
</script>
<script type="module">
  import { init } from "/dist/browser.js";
  init({ dsn: "http://${key}@${real}/1", env: "test", release: "1.2.3" });
  document.querySelector("button").addEventListener("click", () => {
    for (const end = performance.now() + 300; performance.now() < end;);
  });
</script>`;

const base = `http://localhost:${port}`;
let failed = false;

async function test(name, run) {
  got.length = sessions.length = speeds.length = 0;
  const page = await browser.newPage();
  const seen = [];
  page.on("pageerror", (error) => seen.push(String(error)));
  try {
    await page.goto(`${base}/shop?token=hidden-query`);
    await page.waitForFunction(() => window.hoofbeat);
    await run(page, seen);
    console.log(`ok   ${name}`);
  } catch (error) {
    failed = true;
    console.log(`FAIL ${name}\n${error.stack}`);
  }
  await page.close();
}

await test("an uncaught error arrives with the steps before it, and nothing typed", async (page, seen) => {
  await page.click("#pay");
  await page.fill("input", "4111 hidden-typed");
  await page.click("input");
  await page.click("a b");
  await page.evaluate(async () => {
    history.pushState({}, "", "/cart/7?coupon=hidden-query");
    await fetch("/fail/orders?q=hidden-query", { method: "post", body: "hidden-body" });
    await fetch(new Request("http://localhost:1/api?hidden-query")).catch(() => {});
    await fetch("/fine");
    const stop = new AbortController();
    const stopped = fetch("/fine", { signal: stop.signal }).catch(() => {});
    stop.abort();
    await stopped;
    hoofbeat.setUser(42);
    setTimeout(function checkout() {
      throw new TypeError("no price");
    });
  });
  await wait(300);
  const [error, ...rest] = errors();
  assert.equal(rest.length, 0, "init() twice listens once");
  assert.equal(error["exception.type"], "TypeError");
  assert.match(error["exception.stacktrace"], /at checkout/);
  assert.equal(error["user.id"], "42");
  assert.equal(error["url.path"], "/cart/7");
  assert.deepEqual(steps(error), [
    "page /shop",
    "click button#pay",
    "click input#card",
    "click a#more",
    "page /cart/7",
    "fetch POST /fail/orders 503",
    "fetch GET localhost:1/api failed",
  ]);
  assert.doesNotMatch(JSON.stringify(got), /hidden|jane/);
  assert.match(got[0].body, /1\.2\.3/);
  assert.deepEqual(seen, ["TypeError: no price"], "the page still sees it");
});

await test("the secret of a private link stays out of errors", async (page) => {
  await page.addInitScript(() => {
    window.clean = (path) => {
      if (path === "/odd/hidden-odd") throw new Error("odd");
      if (path === "/none/hidden-none") return Promise.resolve(path);
      return path.replace(/^\/(reset|fail)\/.+/, "/$1/:token");
    };
  });
  await page.goto(`${base}/reset/hidden-first`);
  await page.waitForFunction(() => window.hoofbeat);
  await page.evaluate(async () => {
    document.head.append(Object.assign(document.createElement("base"), { href: "/" }));
    await fetch("fail/hidden-fetch");
    await fetch("http://localhost:1/reset/hidden-host").catch(() => {});
    await hoofbeat.capture(new Error("named"));
    history.pushState({}, "", "/odd/hidden-odd");
    await hoofbeat.capture(new Error("odd"));
    history.pushState({}, "", "/none/hidden-none");
    await fetch("data:hidden-data").catch(() => {});
    await hoofbeat.capture(new Error("none"));
  });
  await wait(300);
  const found = errors();
  assert.deepEqual(
    found.map((error) => error["url.path"]),
    ["/reset/:token", "/(hidden)", "/(hidden)"],
  );
  assert.deepEqual(steps(found[2]), [
    "page /reset/:token",
    "fetch GET /fail/:token 503",
    "fetch GET localhost:1/reset/:token failed",
    "page /(hidden)",
    "page /(hidden)",
    "fetch GET data: failed",
  ]);
  await page.goto("about:blank");
  await wait(300);
  assert.deepEqual(new Set(speeds.map((one) => one.path)), new Set(["/shop", "/reset/:token"]));
  assert.ok(referers.size > 0);
  assert.doesNotMatch(JSON.stringify([got, speeds, ...referers]), /hidden-/);
});

await test("a promise that nothing catches arrives, also from fetch", async (page, seen) => {
  await page.evaluate(() => {
    void Promise.reject(new RangeError("too far"));
    void Promise.reject("only text");
    void fetch("http://localhost:1/gone");
  });
  await wait(300);
  const found = errors().map((error) => error["exception.message"]);
  assert.deepEqual(
    found.toSorted((a, b) => a.localeCompare(b)),
    ["Failed to fetch", "only text", "too far"],
  );
  assert.equal(seen.length, 3);
});

await test("the page's own query isn't in the stack trace", async (page) => {
  await page.evaluate(() => void setTimeout(() => inline()));
  await wait(300);
  assert.match(errors()[0]["exception.stacktrace"], /at inline \(http:\/\/[^?]+\/shop:\d+:\d+\)/);
  assert.doesNotMatch(got[0].body, /hidden/);

  got.length = 0;
  await page.evaluate(() => {
    history.replaceState({}, "", "?token=(hidden):1:2:hidden");
    const at = `${location.origin}/shop?a=(hidden):1:2:hidden`;
    for (const line of [
      `    at run (${at}:3:4)`,
      `    at ${at}:3:4`,
      `    at eval (eval at run (${at}:3:4), <anonymous>:3:4)`,
      `run@${at} line 9 > eval:3:4`,
      `run@${at} line 9 > Function line 1 > eval:3:4`,
      `run@${location.origin}/shop#hidden:3:4`,
    ])
      void Promise.reject(Object.assign(new Error("x"), { stack: `Error\n${line}\nnext line` }));
  });
  await wait(300);
  const stacks = errors().map((error) => error["exception.stacktrace"]);
  assert.equal(stacks.length, 6);
  for (const stack of stacks) assert.match(stack, /\/shop:3:4\)?\nnext line$/);
  assert.doesNotMatch(stacks.join(), /hidden/);

  // The same with what the browser itself writes.
  got.length = 0;
  await page.goto(`${base}/shop?token=(hidden):1:2:hidden`);
  await page.evaluate(() => void setTimeout(() => evaluated()));
  await wait(300);
  const [real] = errors();
  assert.match(real["exception.stacktrace"], /at eval \(eval at/);
  assert.doesNotMatch(got[0].body, /hidden/);
});

await test("an error while the page is left arrives", async (page) => {
  await page.evaluate(() =>
    addEventListener("pagehide", () => {
      throw new Error("while leaving");
    }),
  );
  await page.goto("about:blank");
  await wait(500);
  assert.deepEqual(
    errors().map((error) => error["exception.message"]),
    ["while leaving"],
  );
});

await test("a big error still arrives while the page is left", async (page) => {
  // A page that is left before it showed anything has no speed.
  await page.waitForFunction(() => performance.getEntriesByType("paint").length);
  await page.evaluate(() =>
    addEventListener("pagehide", () => {
      throw Object.assign(new Error("é".repeat(1e6)), { stack: `Error\n${"at é\n".repeat(1e6)}` });
    }),
  );
  await page.goto("about:blank");
  await wait(500);
  assert.equal(got.length, 1);
  assert.ok(Buffer.byteLength(got[0].body) < 60_000, "or it only arrives by luck");
  assert.equal(speeds.length, 1, "and so does how fast the page was");
});

await test("many big errors at once all arrive, though the browser limits their sum", async (page) => {
  await page.evaluate(() => {
    for (let index = 0; index < 15; index++)
      void Promise.reject(new Error(`number ${index} ${"x".repeat(9000)}`));
  });
  await wait(500);
  assert.equal(got.length, 15);
});

await test("an error from a frame that the page reported itself arrives once", async (page) => {
  await page.evaluate(() => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const error = new frame.contentWindow.Error("in a frame");
    void hoofbeat.capture(error);
    void Promise.reject(error);
  });
  await wait(300);
  assert.equal(got.length, 1);
});

await test("at most 20 errors a minute, and one error at most 5 times", async (page) => {
  await page.evaluate(async () => {
    const error = () => {
      throw new Error("again");
    };
    for (let index = 0; index < 50; index++) setTimeout(error);
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  await wait(300);
  assert.equal(got.length, 5);
  await page.evaluate(() => {
    for (let index = 0; index < 50; index++) void Promise.reject(new Error(`number ${index}`));
  });
  await wait(300);
  assert.equal(got.length, 20);
});

await test("errors of extensions, of other sites and of ResizeObserver are dropped", async (page) => {
  await page.evaluate(() => {
    const make = (stack) => Object.assign(new Error("x"), { stack });
    const own = `Error: see chrome-extension://abc\n    at run (${location.origin}/app.js:1:1)`;
    for (const stack of [
      "Error: x\n    at run (chrome-extension://abc/content.js:1:1)\n    at https://shop.example/a.js:1:1",
      "run@moz-extension://abc/content.js:1:1\nother@https://shop.example/a.js:1:1",
      own,
    ])
      void Promise.reject(make(stack));
    const event = (options) => dispatchEvent(new ErrorEvent("error", options));
    event({ message: "Script error." });
    event({ message: "x", filename: "safari-web-extension://abc/a.js", lineno: 1 });
    event({
      message: "ResizeObserver loop completed with undelivered notifications.",
      filename: location.href,
    });
    event({ message: "Uncaught null", filename: `${location.origin}/b.js`, lineno: 3, colno: 4 });
  });
  await wait(300);
  const found = errors().map((error) => error["exception.stacktrace"]);
  assert.equal(found.length, 2);
  // In any order.
  for (const place of [/app\.js:1:1/, /b\.js:3:4/]) assert.match(found.join("\n"), place);
});

await test("a React error boundary reports what it caught, once", async (page, seen) => {
  await page.addScriptTag({ url: "/react.js" });
  await page.evaluate(() => {
    const process = { env: {} };
    const loaded = {};
    const load = (name) => {
      if (loaded[name]) return loaded[name].exports;
      const module = (loaded[name] = { exports: {} });
      window.modules[name].call({ process }, module, module.exports, load);
      return module.exports;
    };
    const React = load("react");
    const { createRoot } = load("client");
    const Boundary = hoofbeat.errorBoundary(React);
    const Price = () => {
      throw new Error("no price");
    };
    const root = createRoot(document.querySelector("#root"));
    root.render(React.createElement(Boundary, { fallback: "Sorry" }, React.createElement(Price)));
  });
  await page.waitForFunction(() => document.querySelector("#root").textContent === "Sorry");
  await wait(300);
  const [error, ...rest] = errors();
  assert.equal(rest.length, 0);
  assert.equal(error["exception.message"], "no price");
  assert.match(error["hoofbeat.component_stack"], /at Price/);
  assert.deepEqual(seen, []);
});

await test("a page load is one session, which crashes once at most", async (page) => {
  await wait(200);
  const session = { release: "1.2.3", env: "test" };
  assert.deepEqual(sessions, [session], "init() twice counts once");
  await page.evaluate(() => {
    for (let index = 0; index < 25; index++) void hoofbeat.capture(new Error(`caught ${index}`));
    const stack = "Error: x\n    at run (chrome-extension://abc/content.js:1:1)";
    void Promise.reject(Object.assign(new Error("x"), { stack }));
    const filename = "chrome-extension://abc/inject.js";
    dispatchEvent(new ErrorEvent("error", { message: "x", error: "no config", filename }));
  });
  await wait(200);
  assert.equal(sessions.length, 1, "neither a caught error nor an extension's is a crash");
  // Also beyond the limit of errors, with other settings by now, and when the app reported it before it threw it again.
  await page.evaluate(() => {
    hoofbeat.init({ dsn: hoofbeatDsn, env: "other", release: "2" });
    const error = new Error("one");
    void hoofbeat.capture(error);
    void Promise.reject(error);
    void Promise.reject(new Error("two"));
  });
  await wait(200);
  assert.deepEqual(sessions, [session, { ...session, crashed: true }]);

  // While the server is down, each one is tried once and that is all.
  let tries = 0;
  await page.route("**/v1/sessions", (route) => (tries++, route.fulfill({ status: 503 })));
  await page.reload();
  await wait(3000);
  assert.equal(tries, 1);
  sessions.length = 0;
  await page.unroute("**/v1/sessions");
  await page.evaluate(() => void Promise.reject(new Error("three")));
  await wait(200);
  assert.deepEqual(sessions, [], "no crash without its session");

  // On a slow connection, the crash waits for it.
  await page.route("**/v1/sessions", async (route) => {
    if (route.request().method() === "POST") await wait(2500);
    await route.continue();
  });
  await page.reload();
  await page.evaluate(() => void Promise.reject(new Error("four")));
  await wait(6000);
  assert.deepEqual(sessions, [session, { ...session, crashed: true }]);
});

await test("nothing is kept on the device", async (page) => {
  await page.evaluate(() => void Promise.reject(new Error("x")));
  await wait(200);
  assert.equal(got.length, 1);
  assert.equal(got[0].headers.cookie, undefined);
  assert.deepEqual(await page.context().cookies(), []);
  const kept = await page.evaluate(() => [localStorage.length, sessionStorage.length]);
  assert.deepEqual(kept, [0, 0]);
});

await test("the real server says of a page what the browser itself says", async () => {
  const visit = async (path, options) => {
    const context = await browser.newContext(options);
    const page = await context.newPage();
    await page.goto(base + path);
    // Neither the picture nor the shift may come from an input, or they wouldn't count.
    await page.waitForFunction(() => said["largest-contentful-paint"].some(({ url }) => url));
    await page.evaluate(() => (document.querySelector("#late").style.height = "150px"));
    await page.waitForFunction(() => said["layout-shift"].length > 0);
    await wait(600);
    await page.click("button");
    await page.waitForFunction(() => said.event.some((one) => one.interactionId));
    await wait(100);
    const found = await page.evaluate(() => ({
      lcp: said["largest-contentful-paint"].at(-1).startTime,
      inp: Math.max(...said.event.filter((one) => one.interactionId).map((one) => one.duration)),
      cls: said["layout-shift"].reduce((sum, one) => sum + one.value, 0),
    }));
    await page.goto("about:blank");
    await wait(300);
    await context.close();
    return found;
  };
  const said = await visit("/orders/17?token=hidden-query");
  await visit("/orders/18/", devices["Pixel 7"]);
  const { pages } = await ask("/vitals?by=device&env=test&release=1.2.3");
  assert.deepEqual(
    pages.map(({ page, device }) => [page, device]).sort(),
    [
      ["/orders/:id", "desktop"],
      ["/orders/:id", "phone"],
    ],
    JSON.stringify(pages),
  );
  const { lcp, inp, cls } = pages.find((one) => one.device === "desktop");
  const near = (one, value) => {
    assert.equal(one.count, 1);
    assert.ok(Math.abs(one.p75 / value - 1) < 0.1, `${one.p75}, and the browser says ${value}`);
  };
  console.log(
    "     the browser:",
    JSON.stringify(said),
    "the API:",
    JSON.stringify({ lcp, inp, cls }),
  );
  assert.ok(said.lcp > 700 && said.inp > 290 && said.cls > 0.02, JSON.stringify(said));
  near(lcp, said.lcp);
  near(inp, said.inp);
  near(cls, said.cls);
  const [all] = (await ask("/vitals")).pages;
  assert.deepEqual([all.page, all.lcp.count], ["/orders/:id", 2]);
  assert.deepEqual((await ask("/endpoints")).endpoints, []);
});

await test("how fast a page was is sent once, also when it is hidden again", async (page) => {
  await page.waitForFunction(() => performance.getEntriesByType("paint").length);
  await wait(100);
  await page.evaluate(async () => {
    // Two more copies of the SDK: one that measures nothing, and one with a name for the page.
    for (const [copy, options] of [{ vitals: 0 }, { page: (path) => `${path}/:any` }].entries())
      (await import(`/dist/browser.js?${copy}`)).init({ dsn: hoofbeatDsn, ...options });
    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const state of ["hidden", "visible", "hidden"]) {
      Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    }
  });
  await page.goto("about:blank");
  await wait(300);
  assert.equal(speeds.length, 2);
  assert.deepEqual(speeds.map((one) => one.page).filter(Boolean), ["/shop/:any"]);
  speeds.sort((a) => (a.page ? 1 : -1));
  const { lcp, inp, cls, ...place } = speeds[0];
  assert.ok(lcp > 0);
  assert.equal(inp, undefined, "nobody touched it");
  assert.equal(cls, 0);
  assert.deepEqual(place, { path: "/shop", device: "desktop", env: "test", release: "1.2.3" });
});

await browser.close();
server.kill();
await new Promise((resolve) => server.once("exit", resolve));
rmSync(folder, { recursive: true });
hoofbeat.close();
site.close();
process.exit(failed ? 1 : 0);
