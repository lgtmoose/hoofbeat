import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import { createServer as createSecure } from "node:https";
import {
  createServer as createRaw,
  Socket,
  type AddressInfo,
  type Server as RawServer,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { gzipSync } from "node:zlib";
import { Alerts, type Message } from "../src/alerts.ts";
import {
  attempt,
  Checker,
  isAllowed,
  lookUp,
  type CheckOptions,
  type Secrets,
  type Site,
} from "../src/checks.ts";
import { problems } from "../src/health.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import { check, save, SHAPES, SITE } from "../src/setup.ts";
import { Store } from "../src/store.ts";

const DAY = 86_400_000;
const LOCAL: CheckOptions = { allowPrivate: true, lookup: async () => ["127.0.0.1"] };
const site = (url: string, more: Partial<Site> = {}): Site => ({
  url,
  timeout: 5,
  certificateDays: 14,
  ...more,
});

async function listen(t: TestContext, server: Server | RawServer) {
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    if ("closeAllConnections" in server) server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}
const web = async (t: TestContext, answer: RequestListener) =>
  `http://127.0.0.1:${await listen(t, createServer(answer))}`;

async function until(done: () => unknown) {
  for (let tries = 0; !done(); tries++) {
    if (tries > 2000) assert.fail("This never happened.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const hex = (text: string) => Buffer.from(text, "hex");

/** A self-signed certificate for `host`, valid from `from` to `to`. */
function certificate(host: string, from: number, to: number) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = der(0x30, hex("06082a8648ce3d040302"));
  const time = (at: number) =>
    der(0x17, Buffer.from(new Date(at).toISOString().replace(/^..|\.\d+|[-:T]/g, "")));
  const name = der(
    0x30,
    der(0x31, der(0x30, hex("0603550403"), der(0x0c, Buffer.from(`${host} ${to}`)))),
  );
  const names = der(0x04, der(0x30, der(0x82, Buffer.from(host))));
  const body = der(
    0x30,
    hex("a003020102"),
    der(0x02, hex("01")),
    algorithm,
    name,
    der(0x30, time(from), time(to)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, der(0x30, der(0x30, hex("0603551d11"), names))),
  );
  const key = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const signature = sign("sha256", body, createPrivateKey(key));
  const cert = der(0x30, body, algorithm, der(0x03, hex("00"), signature)).toString("base64");
  return { key, cert: `-----BEGIN CERTIFICATE-----\n${cert}\n-----END CERTIFICATE-----\n` };
}
const trust = (cert: string) => setDefaultCACertificates([...getCACertificates("default"), cert]);

async function start(t: TestContext, options: CheckOptions = LOCAL) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const sent: Message[] = [];
  const channel = { name: "test", send: async (message: Message) => void sent.push(message) };
  const alerts = new Alerts(store, [channel]);
  let stop = () => true;
  t.after(async () => {
    stop();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const checker = new Checker(store, options);
  stop = () => (checker.isStopped = true);
  const add = (name: string, one: Site, config = {}, secrets?: Secrets) =>
    store.write(() =>
      store.addCheck(
        1,
        {
          job: name,
          env: "production",
          state: "ok",
          config: { schedule: "every 30 seconds", ...config },
        },
        one,
        Date.now(),
        secrets,
      ),
    );
  /** Runs a check now, whenever it is due, and waits for its result. */
  const run = async (id: number) => {
    await store.write(() =>
      store.run("UPDATE jobs SET state = json_set(state, '$.due', 0) WHERE id = ?", id),
    );
    checker.run(Date.now());
    await until(() => store.job(id)?.state.due !== 0);
    await store.write(() => alerts.group(Date.now()));
    await alerts.deliver(Date.now());
    await store.flush();
    return store.job(id)?.state;
  };
  return { store, alerts, checker, add, run, sent };
}

test("each way to fail has a reason in plain words", async (t) => {
  const url = await web(t, (request, response) => {
    const { pathname } = new URL(request.url ?? "", "http://x");
    if (pathname === "/503") return response.writeHead(503).end("Out of order");
    if (pathname === "/json") return response.writeHead(500).end('{"password":"hunter22","a":1}');
    if (pathname === "/image") return response.writeHead(500).end(Buffer.alloc(100));
    if (pathname === "/cut") {
      response.writeHead(200, { "content-length": 100 }).write("half");
      return setTimeout(() => response.destroy(), 20);
    }
    if (pathname === "/bad-gzip")
      return response.writeHead(200, { "content-encoding": "gzip" }).end("not gzip");
    if (pathname.startsWith("/empty-"))
      return response.writeHead(Number(pathname.slice(7)), { "content-encoding": "gzip" }).end();
    if (pathname.startsWith("/headers-"))
      return response.writeHead(200, { long: "x".repeat(Number(pathname.slice(9)) * 1024) }).end();
    if (pathname === "/never") return undefined;
    if (pathname === "/half") return response.writeHead(200).write("half");
    if (pathname === "/half-503") return response.writeHead(503).write("half");
    if (pathname === "/slow") return setTimeout(() => response.end("ok"), 250);
    if (pathname === "/204") return response.writeHead(204).end();
    return response.end("Welcome");
  });
  // It reads first: closing with unread data can throw the answer away.
  const nonsense = createRaw((socket) =>
    socket.on("error", () => undefined).once("data", () => socket.end("SSH-2.0\r\n\r\n")),
  );
  const raw = await listen(t, nonsense);
  // A port that was just closed can be another test's by now. Nothing gets this one by chance.
  const gone = 1;
  const cases: [string, Partial<Site>, string | undefined][] = [
    ["/", {}, undefined],
    ["/204", {}, undefined],
    ["/503", { status: 503 }, undefined],
    ["/empty-200", {}, undefined],
    ["/empty-204", {}, undefined],
    ["/empty-304", { status: 304 }, undefined],
    ["/empty-200", { contains: "Welcome" }, "The page doesn't contain 'Welcome'"],
    ["/503", {}, "Answered 503, expected 200 to 299"],
    ["/503", { status: 200 }, "Answered 503, expected 200"],
    ["/", { status: 201 }, "Answered 200, expected 201"],
    ["/", { contains: "Welcome" }, undefined],
    ["/", { contains: "Sign in" }, "The page doesn't contain 'Sign in'"],
    ["/slow", { slowest: 2 }, undefined],
    ["/never", { timeout: 0.2 }, "No answer in 0 seconds"],
    ["/half", { timeout: 0.2 }, "The answer did not finish in 0 seconds"],
    ["/half-503", { timeout: 0.2 }, "Answered 503, expected 200 to 299"],
    ["/headers-100", {}, undefined],
    ["/headers-300", {}, "The answer has more than 256 KB of headers"],
    ["/cut", {}, "The connection was closed before the answer was complete"],
    ["/bad-gzip", {}, "The answer could not be unpacked"],
    [`http://127.0.0.1:${gone}/`, {}, "The connection was refused"],
    [`http://127.0.0.1:${raw}/`, {}, "The answer is not valid HTTP"],
    [`https://127.0.0.1:${raw}/`, {}, "No secure connection could be made"],
  ];
  for (const [path, more, expected] of cases) {
    const { problem } = await attempt(site(new URL(path, url).href, more), LOCAL);
    // A time under a second is only for this test.
    assert.equal(problem?.replace(/ 0(\.\d+)? seconds/, " 0 seconds"), expected, path);
  }
  const slow = await attempt(site(`${url}/slow`, { slowest: 0.1 }), LOCAL);
  assert.match(String(slow.problem), /^Answered in 0\.\d s, slower than 0\.1 s$/);
  assert.ok(slow.seconds >= 0.2 && slow.seconds < 2);

  const output = async (path: string) => (await attempt(site(url + path), LOCAL)).output;
  assert.equal(await output("/503"), "Out of order");
  assert.deepEqual(await output("/json"), { password: "hunter22", a: 1 });
  assert.equal(await output("/image"), undefined);
});

test("redirects are followed, up to five", async (t) => {
  const url = await web(t, (request, response) => {
    const left = Number(request.url?.slice(1));
    if (request.url === "/loop") response.writeHead(302, { location: "/loop" }).end();
    else if (request.url === "/ftp") response.writeHead(302, { location: "ftp://x/" }).end();
    else if (request.url === "/utf-8" || request.url === "/latin-1") {
      const encoding = request.url === "/utf-8" ? "utf8" : "latin1";
      const location = Buffer.from("/caf\u00e9", encoding).toString("latin1");
      response.writeHead(302, { location }).end();
    } else if (request.url === "/caf%C3%A9") response.end("caf\u00e9");
    else if (left) response.writeHead(302, { location: `/${left - 1}` }).end();
    else response.end("here");
  });
  const problem = async (path: string, more: Partial<Site> = {}) =>
    (await attempt(site(url + path, more), LOCAL)).problem;
  assert.equal(await problem("/5", { contains: "here" }), undefined);
  assert.equal(await problem("/6"), "Redirected more than 5 times");
  assert.equal(await problem("/loop"), "Redirected more than 5 times");
  assert.equal(await problem("/ftp"), "Redirected to something that is not a web address");
  for (const path of ["/utf-8", "/latin-1"])
    assert.equal(await problem(path, { contains: "caf\u00e9" }), undefined, path);
  // Somebody who expects the redirect itself gets it.
  assert.equal(await problem("/loop", { status: 302 }), undefined);
});

test("only public addresses are allowed", () => {
  const list = (text: string) => text.split(/\s+/);
  for (const address of list("8.8.8.8 172.15.0.1 172.32.0.1 100.128.0.1 2606:4700::1111"))
    assert.ok(isAllowed(address, false), address);
  const own = "10.1.2.3 127.0.0.1 172.16.0.1 192.168.1.1 100.64.0.1 ::1 fc00::1 fd12::1";
  for (const address of list(own)) {
    assert.ok(!isAllowed(address, false), address);
    assert.ok(isAllowed(address, true), address);
  }
  const never = `fd20:ce::254 fd00:c1::a9fe:a9fe fd00:42::42 fd00:a9fe:a9fe::1 fd00:100::100:200
    169.254.169.254 169.254.170.2 168.63.129.16 100.100.100.200 fd00:ec2::254 fe80::1
    fe80::1%eth0 0.0.0.0 :: 224.0.0.1 240.0.0.1 255.255.255.255 ff02::1 192.0.0.1 198.18.0.1
    ::ffff:169.254.169.254 ::ffff:a9fe:a9fe 64:ff9b::a9fe:a9fe 64:ff9b:1::a9fe:a9fe
    2002:a9fe:a9fe:: 2001:0:1::1 ::a9fe:a9fe 2001:db8::1 localhost`;
  for (const address of list(never))
    for (const allowPrivate of [false, true])
      assert.ok(!isAllowed(address, allowPrivate), `${address} ${allowPrivate}`);
  assert.ok(!isAllowed("::ffff:127.0.0.1", false));
});

test("a check can't reach a private address, however it is written or found", async (t) => {
  let asked = 0;
  const url = await web(t, (_, response) => {
    asked++;
    response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end();
  });
  const { port } = new URL(url);
  const inside: CheckOptions = { lookup: async () => ["127.0.0.1", "::1", "10.0.0.1"] };
  for (const host of ["127.0.0.1", "2130706433", "0x7f.1", "[::ffff:127.0.0.1]", "shop.example"]) {
    const { problem } = await attempt(site(`http://${host}:${port}/`), inside);
    assert.match(String(problem), /is a private address, which is not checked$/, host);
  }
  assert.equal(asked, 0);
  // Neither can the site send it there, even when private addresses are allowed.
  const redirected = await attempt(site(url), LOCAL);
  assert.match(String(redirected.problem), /^This is a private address/);
  assert.equal(asked, 1);

  // It connects to the address that it checked, whatever the name says a moment later.
  const answers = [["127.0.0.1"], ["169.254.169.254"]];
  const names: string[] = [];
  const lookup = async (host: string) => {
    names.push(host);
    return answers.shift() ?? [];
  };
  const here = await web(t, (request, response) => {
    assert.equal(request.headers.host, `shop.example:${new URL(here).port}`);
    if (request.url === "/again") response.end("the first address");
    else response.writeHead(302, { location: "/again" }).end();
  });
  const changing = site(`http://shop.example:${new URL(here).port}/`);
  const { problem } = await attempt(changing, { allowPrivate: true, lookup });
  // The redirect looks the name up again, and that answer is checked too.
  assert.match(String(problem), /^shop\.example is a private address/);
  assert.deepEqual(names, ["shop.example", "shop.example"]);
});

test("a huge, endless or packed answer is read only up to a limit", async (t) => {
  let written = 0;
  const bomb = gzipSync(Buffer.alloc(200 * 1024 * 1024));
  const url = await web(t, (request, response) => {
    if (request.url === "/bomb")
      return response.writeHead(200, { "content-encoding": "gzip" }).end(bomb);
    if (request.url === "/gzip")
      return response.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync("Welcome"));
    const more = () => {
      if (response.destroyed) return;
      written += 65_536;
      response.write("x".repeat(65_536), () => setImmediate(more));
    };
    return more();
  });
  const before = process.memoryUsage().rss;
  const seen = await attempt(site(`${url}/bomb`, { contains: "x" }), LOCAL);
  assert.equal(seen.problem, "The page doesn't contain 'x'");
  assert.ok(process.memoryUsage().rss - before < 100 * 1024 * 1024);
  assert.equal((await attempt(site(`${url}/endless`), LOCAL)).problem, undefined);
  assert.ok(written < 20 * 1024 * 1024, `${written} bytes`);
  const packed = await attempt(site(`${url}/gzip`, { contains: "Welcome" }), LOCAL);
  assert.equal(packed.problem, undefined);
});

test("a certificate that is wrong is a failure, with the reason", async (t) => {
  const now = Date.now();
  const ask = async (cert: ReturnType<typeof certificate>, trusted = true) => {
    if (trusted) trust(cert.cert);
    const port = await listen(
      t,
      createSecure(cert, (_, response) => response.end("ok")),
    );
    return attempt(site(`https://shop.example:${port}/`), LOCAL);
  };
  const good = await ask(certificate("shop.example", now - DAY, now + 90 * DAY));
  assert.equal(good.problem, undefined);
  assert.equal(Math.round(((good.certificates[0]?.expires ?? 0) - now) / DAY), 90);
  const expired = await ask(certificate("shop.example", now - 9 * DAY, now - 2.5 * DAY));
  assert.equal(expired.problem, "The certificate expired 2 days ago");
  const early = await ask(certificate("shop.example", now + DAY, now + 9 * DAY));
  assert.equal(early.problem, "The certificate is not valid yet");
  const other = await ask(certificate("other.example", now - DAY, now + 90 * DAY));
  assert.equal(other.problem, "The certificate is not for shop.example");
  const own = await ask(certificate("shop.example", now - DAY, now + 90 * DAY), false);
  assert.equal(own.problem, "The certificate is self-signed");
});

test("a certificate that expires soon is told once, and the site still works", async (t) => {
  const now = Date.now();
  const old = certificate("shop.example", now - DAY, now + 9.5 * DAY);
  const renewed = certificate("shop.example", now - DAY, now + 90 * DAY);
  trust(old.cert);
  trust(renewed.cert);
  const server = createSecure(old, (_, response) => response.end("ok"));
  const url = `https://shop.example:${await listen(t, server)}/`;
  const { store, add, run, sent } = await start(t);
  const id = await add("shop", site(url));
  const silent = await add("silent", site(url, { certificateDays: 0 }));
  await run(silent);
  assert.equal(sent.length, 0);
  assert.equal((await run(id))?.status, "ok");
  await run(id);
  const date = new Date(now + 9.5 * DAY).toISOString().slice(0, 10);
  assert.deepEqual(
    sent.map(({ title }) => title),
    [`New error: The certificate of ${new URL(url).host} expires in 9 days, on ${date}`],
  );
  const job = store.job(id);
  assert.equal(store.rows("SELECT owner FROM issues")[0]?.["owner"], id);
  assert.ok(job);
  assert.deepEqual(store.outages(job, Date.now()), []);
  // Once it is replaced, nobody has to clean up.
  server.setSecureContext(renewed);
  await run(id);
  assert.equal(store.issue(1)?.status, "fixed");
  assert.equal(store.issue(1)?.changed_by, "Hoofbeat");
  // Some servers of a site may still have the old one. That isn't told again at once.
  server.setSecureContext(old);
  await run(id);
  await run(id);
  assert.equal(sent.length, 1);
  // An hour after the fix, it is a new problem.
  await store.write(() => store.run("UPDATE issues SET changed = changed - 3700000"));
  await run(id);
  assert.equal(store.issue(1)?.status, "open");
});

test("a certificate's issue is open for as long as its check knows that it expires", async (t) => {
  const now = Date.now();
  const old = certificate("old.example", now - DAY, now + 5.5 * DAY);
  const good = certificate("good.example", now - DAY, now + 90 * DAY);
  trust(old.cert);
  trust(good.cert);
  const ports: number[] = [];
  let isDown = false;
  const second = createSecure(old, (_, response) => response.end("ok"));
  second.prependListener("connection", (socket) => isDown && socket.destroy());
  ports.push(await listen(t, second));
  let isAlone = false;
  const first = createSecure(good, (_, response) => {
    if (isAlone) response.end("ok");
    else response.writeHead(302, { location: `https://old.example:${ports[0]}/` }).end();
  });
  const url = `https://good.example:${await listen(t, first)}/`;
  const { store, add, run } = await start(t);
  const open = () => store.issues("open").length;
  const id = await add("shop", site(url));
  await run(id);
  assert.equal(open(), 1);
  // The first server is fine, and the one with the old certificate is down.
  isDown = true;
  assert.equal((await run(id))?.status, "failing");
  assert.equal(open(), 1);
  isDown = false;
  // The check works, but it says nothing about the old certificate.
  isAlone = true;
  assert.equal((await run(id))?.status, "ok");
  assert.equal(open(), 1);
  isAlone = false;

  // Old issues are deleted, but this one is still a problem.
  await store.write(() => store.run("UPDATE issues SET last = 1"));
  await store.prune(90, now);
  assert.equal(open(), 0);
  await run(id);
  assert.equal(open(), 1);
  // Somebody knows about it.
  const known = store.issues("open")[0]?.id as number;
  await store.write(() => store.resolve(known, "ignored", "Sam", now));
  await run(id);
  assert.equal(open(), 0);

  const server = serve(store, new Alerts(store, []), "admin", new URL("http://localhost"));
  const origin = `http://127.0.0.1:${await listen(t, server)}`;
  const post = (path: string, form: Record<string, string>, cookie = "") =>
    fetch(origin + path, {
      method: "POST",
      redirect: "manual",
      headers: { cookie },
      body: new URLSearchParams(form),
    });
  const login = await post("/login", { name: "Sam", token: "admin" });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const other = await add("changed", site(url));
  await run(other);
  assert.equal(open(), 1);
  const form = { url, schedule: "every 1 hour" };
  await post(`/checks/${other}`, form, cookie);
  assert.equal(open(), 1);
  // With another schedule too, it runs at once.
  assert.ok(Number(store.job(other)?.state.due) <= Date.now());
  await post(`/checks/${other}`, { ...form, url: "https://new.example/" }, cookie);
  assert.equal(open(), 0);
  const last = await add("deleted", site(url));
  await run(last);
  assert.equal(open(), 1);
  await post(`/jobs/${last}`, { action: "delete" }, cookie);
  assert.equal(open(), 0);
  assert.equal(store.rows("SELECT 1 FROM warnings WHERE job = ?", last).length, 0);
});

test("two checks never share an issue, also when their numbers look like a card's", async (t) => {
  const now = Date.now();
  const old = certificate("shop.example", now - DAY, now + 5.5 * DAY);
  trust(old.cert);
  const server = createSecure(old, (_, response) => response.end("ok"));
  const url = `https://shop.example:${await listen(t, server)}/`;
  const tools = await mcpServer(t, false);
  const { store, add, run, sent } = await start(t);
  const secrets = { headers: { Authorization: tools.state.key } };
  await add("first", site("http://shop.example/"));
  // The number of each check and the time when it was made pass as a card number together.
  const checks: [id: number, created: number, one: Site][] = [
    [2, 1_790_000_000_001, site(url)],
    [3, 1_790_000_000_009, site(url)],
    [4, 1_790_000_000_007, site(tools.url, { kind: "mcp" })],
    [5, 1_790_000_000_004, site(tools.url, { kind: "mcp" })],
  ];
  for (const [id, created, one] of checks) {
    const ping = { job: `check ${id}`, env: "production", state: "ok" as const };
    assert.equal(await store.write(() => store.addCheck(1, ping, one, created, secrets)), id);
    assert.equal(store.redact(`${id} ${created} x`), "[card number removed] x");
  }
  await store.write(() =>
    store.run("INSERT INTO domains VALUES ('shop.example', ?, ?)", now, now + 5.5 * DAY),
  );
  tools.state.tools = [{ name: "find", inputSchema: {} }];
  for (const id of [2, 3, 4, 5]) assert.equal((await run(id))?.status, "ok");
  tools.state.tools = [];
  for (const id of [4, 5]) await run(id);
  const open = () =>
    store.issues("open").map(({ title }) => title.split(" ").slice(0, 3).join(" "));
  const expected = ["The MCP server", "The certificate of", "The domain name"];
  assert.deepEqual(
    open().toSorted(),
    expected.flatMap((one) => [one, one]),
  );
  assert.deepEqual(
    [2, 3].map((id) => store.warnings(id).length),
    [2, 2],
  );

  // Issues from before an upgrade have another hash. They stay, and nobody is told again.
  const before = sent.length;
  await store.write(() => store.run("UPDATE issues SET hash = 'old ' || id"));
  for (const id of [2, 3, 4, 5]) await run(id);
  assert.equal(open().length, 6);
  assert.equal(sent.length, before);
  await store.write(() => store.closeWarnings(2, now));
  assert.equal(open().length, 4);
});

test("a check knows after a pause what it knew before", async (t) => {
  const { url, state } = await mcpServer(t, false);
  const { store, add, run, sent } = await start(t);
  const { post } = await browser(t, store);
  const secrets = { headers: { Authorization: state.key } };
  state.tools = [{ name: "find", inputSchema: {} }];
  const id = await add("tools", site(url, { kind: "mcp", slowest: 9 }), {}, secrets);
  await run(id);
  const before = store.job(id);
  await post(`/jobs/${id}`, { action: "pause" });
  assert.equal(store.job(id)?.state.due, null);
  state.tools = [];
  await post(`/jobs/${id}`, { action: "resume" });
  const after = store.job(id);
  assert.ok(Number(after?.state.due) <= Date.now());
  assert.equal(after?.state.lastGood, before?.state.lastGood);
  assert.deepEqual([after?.site, store.secrets(id)], [before?.site, secrets]);
  assert.equal((await run(id))?.status, "ok");
  assert.match(String(sent[0]?.title), /no longer has 'find'/);
});

test("two ports of a host have certificates of their own", async (t) => {
  const now = Date.now();
  const old = certificate("shop.example", now - DAY, now + 5.5 * DAY);
  const good = certificate("shop.example", now - DAY, now + 90 * DAY);
  trust(old.cert);
  trust(good.cert);
  const last = await listen(
    t,
    createSecure(good, (_, response) => response.end("ok")),
  );
  const first = createSecure(old, (_, response) =>
    response.writeHead(302, { location: `https://shop.example:${last}/` }).end(),
  );
  const { store, add, run } = await start(t);
  const id = await add("shop", site(`https://shop.example:${await listen(t, first)}/`));
  await run(id);
  await run(id);
  assert.deepEqual(
    store.issues("open").map(({ count }) => count),
    [1],
  );
});

test("a certificate is told even when an app has sent too many errors", async (t) => {
  const now = Date.now();
  const old = certificate("shop.example", now - DAY, now + 5.5 * DAY);
  const good = certificate("shop.example", now - DAY, now + 90 * DAY);
  trust(old.cert);
  trust(good.cert);
  const server = createSecure(old, (_, response) => response.end("ok"));
  const { store, add, run } = await start(t);
  await store.write(() =>
    store.run(
      `INSERT INTO issues (project, env, hash, title, place, reason, first, last, releases, created)
       SELECT 1, 'production', value, 'Error', '', 'New', ?1, ?1, '[]', ?1
       FROM (WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n LIMIT 5000)
         SELECT value FROM n)`,
      now,
    ),
  );
  await store.write(() => store.addEvents(1, [{ time: now, kind: "error", type: "Flood" }]));
  const flood = store.issues("open", {}, 6000).find(({ title }) => title.startsWith("More than"));
  assert.ok(flood);
  const id = await add("shop", site(`https://shop.example:${await listen(t, server)}/`));
  await run(id);
  const [warning] = store.warnings(id);
  assert.match(String(store.issue(warning?.issue ?? 0)?.title), /^The certificate of/);
  server.setSecureContext(good);
  await run(id);
  assert.equal(store.issue(warning?.issue ?? 0)?.status, "fixed");
  assert.equal(store.issue(flood.id)?.status, "open");
  assert.equal(store.issue(flood.id)?.count, 1);
});

test("a clock that was ahead stops no check", async (t) => {
  const { store, add } = await start(t);
  const now = Date.now();
  const id = await add("shop", site("http://shop.example/"));
  const ahead = now + 3 * 365 * DAY;
  const config = { schedule: "every 1 hour" };
  await store.write(() => {
    store.tick(now);
    store.ping(1, { job: "nightly", env: "production", state: "ok", config }, now);
    store.tick(ahead);
    store.ping(1, { job: "shop", env: "production", state: "ok", isCheck: true }, ahead);
  });
  assert.equal(store.dueChecks(now + DAY).jobs.length, 0);
  const nightly = () => store.jobs().find(({ name }) => name === "nightly")?.state.due;
  const due = nightly();
  await store.write(() => store.tick(now + 1000));
  assert.equal(store.dueChecks(now + 1000).jobs[0]?.id, id);
  assert.equal(nightly(), due, "a job that pings by itself keeps its time");
});

test(
  "a name server that never answers about IPv6 doesn't hold up a check",
  { timeout: 5000 },
  async () => {
    const fails = (code: string) => async () =>
      Promise.reject(Object.assign(new Error(), { code }));
    const never = () => new Promise<never>(() => undefined);
    const four = async () => ["192.0.2.1"];
    const ask = (resolve4: () => Promise<string[]>, resolve6: () => Promise<string[]>) =>
      lookUp("shop.example", { resolve4, resolve6 } as unknown as Resolver);
    const started = performance.now();
    assert.deepEqual(await ask(four, never), ["192.0.2.1"]);
    assert.ok(performance.now() - started < 1500);
    const six = () =>
      new Promise<string[]>((resolve) => setTimeout(() => resolve(["2001:db8::1"]), 50));
    assert.deepEqual(await ask(four, six), ["192.0.2.1", "2001:db8::1"]);
    // IPv4 may be the slower one, by more than the time that IPv6 gets.
    const slowly = () =>
      new Promise<string[]>((resolve) => setTimeout(() => resolve(["192.0.2.1"]), 500));
    const quick = async () => ["2001:db8::1"];
    assert.deepEqual(await ask(slowly, quick), ["2001:db8::1", "192.0.2.1"]);
    // One "no" is not an answer yet.
    assert.deepEqual(await ask(fails("ENODATA"), six), ["2001:db8::1"]);
    await assert.rejects(ask(fails("ENODATA"), fails("ENOTFOUND")), /was not found/);
    await assert.rejects(ask(fails("ESERVFAIL"), fails("ENODATA")), /Looking up .* failed/);
  },
);

test("a slow address isn't given up for one that can't be reached", async (t) => {
  let given: { autoSelectFamilyAttemptTimeout: number; lookup: Function } | undefined;
  const real = Reflect.get(Socket.prototype, "connect") as () => Socket;
  t.mock.method(Socket.prototype, "connect", function (this: Socket, ...sent: any[]) {
    given = [sent].flat(2).find(Boolean);
    return Reflect.apply(real, this, sent);
  });
  const url = new URL(await web(t, (_, response) => response.end("ok")));
  const both = async () => ["127.0.0.1", "::1"];
  const slow = site(`http://shop.example:${url.port}/`, { timeout: 9 });
  assert.equal((await attempt(slow, { allowPrivate: true, lookup: both })).problem, undefined);
  assert.equal(given?.autoSelectFamilyAttemptTimeout, 3000);

  // With many addresses, some are left out, so that each gets a second at least.
  const many = async () => ["::1", "fc00::1", "fc00::2", "127.0.0.1", "127.0.0.2", "127.0.0.3"];
  const short = site(`http://shop.example:${url.port}/`, { timeout: 2 });
  assert.equal((await attempt(short, { allowPrivate: true, lookup: many })).problem, undefined);
  assert.equal(given?.autoSelectFamilyAttemptTimeout, 1000);
  let tried: string[] = [];
  given?.lookup("shop.example", {}, (_: null, all: { address: string }[]) => {
    tried = all.map(({ address }) => address);
  });
  assert.deepEqual(tried, ["127.0.0.1", "127.0.0.2", "::1", "fc00::1"]);
});

test("a failure is tried again before it counts, and then alerts like any job", async (t) => {
  let failures = 1;
  let asked = 0;
  const url = await web(t, (_, response) => {
    asked++;
    if (failures-- > 0) response.writeHead(503).end("password=hunter22 and more");
    else response.end("fine");
  });
  const { store, run, add, sent } = await start(t);
  const id = await add("shop", site(url));
  assert.equal((await run(id))?.status, "ok");
  assert.equal(asked, 2);
  failures = 2;
  const state = await run(id);
  assert.equal(state?.status, "failing");
  assert.match(String(state?.reason), /^Answered 503, expected 200 to 299\. Last good run: .+\.$/);
  await run(id);
  assert.deepEqual(
    sent.map(({ event, title }) => [event, title]),
    [
      ["opened", "shop is failing"],
      ["recovered", "shop recovered"],
    ],
  );
  const job = store.job(id);
  assert.ok(job);
  const runs = await store.runs(job, 10);
  assert.deepEqual(
    runs.map(({ level }) => level),
    ["ok", "fail", "ok"],
  );
  const [reason, output] = String(runs[1]?.message).split("\n");
  assert.equal(reason, "Answered 503, expected 200 to 299");
  assert.match(String(output), /^password=\[secret removed\].* and more$/);
  assert.ok(runs.every(({ seconds }) => seconds !== null && seconds < 5));
});

test("a check never overlaps itself, and a result that nobody waits for is dropped", async (t) => {
  let asked = 0;
  const waiting: (() => void)[] = [];
  const url = await web(t, (_, response) => {
    asked++;
    waiting.push(() => response.end("ok"));
  });
  const { store, checker, add } = await start(t);
  const ids = [await add("deleted", site(url)), await add("paused", site(url))];
  ids.push(await add("changed", site(url)));
  for (let second = 0; second < 10; second++) checker.run(Date.now() + second * 60_000);
  await until(() => asked === 3);
  const [gone, paused, changed] = ids.map((id) => store.job(id));
  assert.ok(gone && paused && changed);
  await store.write(() => {
    store.remove(gone, Date.now());
    const state = { ...paused.state, status: "paused" as const, due: null };
    store.update(paused, paused.config, state, Date.now());
    store.setSite(changed.id, site(url, { contains: "never there" }));
  });
  for (const finish of waiting.splice(0)) finish();
  // The changed one is still due, so it runs again with what it should ask now.
  await until(() => {
    checker.run(Date.now());
    for (const finish of waiting.splice(0)) finish();
    return store.job(changed.id)?.state.status === "failing";
  });
  assert.equal(store.job(paused.id)?.state.status, "paused");
  assert.equal(store.jobs().length, 2);
  await store.flush();
  assert.equal((await store.runs(gone, 10)).length + (await store.runs(paused, 10)).length, 0);
});

test("after an outage, checks start a few at a time and none is called late", async (t) => {
  let asked = 0;
  const url = await web(t, (_, response) => {
    asked++;
    response.end("ok");
  });
  const { store, alerts, checker, add } = await start(t);
  for (let index = 0; index < 60; index++) await add(`site ${index}`, site(url));
  const later = Date.now() + 3 * 3_600_000;
  await store.write(() => {
    store.tick(Date.now());
    store.tick(later);
    store.tick(later + 20 * 60_000);
  });
  assert.ok(store.jobs().every(({ state }) => state.status === "new"));
  // Hoofbeat's own health says it instead.
  assert.deepEqual((await problems(store, alerts)).found, []);
  await store.write(() => store.run("UPDATE jobs SET state = json_set(state, '$.due', 0)"));
  assert.deepEqual((await problems(store, alerts)).found, ["Website checks are behind."]);
  for (let second = 1; second <= 20; second++) {
    checker.run(Date.now());
    await until(() => asked === second * 3);
    await until(() => store.jobs().filter(({ state }) => state.due).length === second * 3);
  }
});

test("hanging sites don't hold up the others", async (t) => {
  let hanging = 0;
  const url = await web(t, (request, response) => {
    if (request.url === "/hangs") hanging++;
    else response.end("ok");
  });
  const { store, checker, add } = await start(t);
  const due = () =>
    store.write(() => store.run("UPDATE jobs SET state = json_set(state, '$.due', 0)"));
  const ids: number[] = [];
  for (let index = 0; index < 40; index++)
    ids.push(await add(`hangs ${index}`, site(`${url}/hangs`, { timeout: 1 })));
  // More than SLOW seconds, so they are known to be slow.
  await store.write(() => store.run("UPDATE jobs SET site = json_set(site, '$.timeout', 3.1)"));
  await due();
  await until(() => {
    checker.run(Date.now());
    return hanging === 40;
  });
  await until(() => ids.every((id) => store.job(id)?.state.status === "failing"));
  hanging = 0;
  const good = await add("good", site(url));
  await due();
  for (let second = 0; second < 30; second++) checker.run(Date.now());
  await until(() => store.job(good)?.state.status === "ok");
  await until(() => hanging === 25);
});

test("nobody can send a result for a check, or take its name", async (t) => {
  const { store, add } = await start(t);
  const id = await add("shop", site("http://shop.example/"));
  const url = new URL("http://localhost");
  const server = serve(store, new Alerts(store, []), "admin", url);
  const origin = `http://127.0.0.1:${await listen(t, server)}`;
  const key = store.projects()[0]?.keys[0]?.key;
  const response = await fetch(`${origin}/p/${key}/shop?state=ok&schedule=every+1+week&isCheck=1`);
  assert.equal(response.status, 400);
  assert.match(await response.text(), /A website check has this name/);
  // In an envelope, it costs neither the error nor the other job.
  const checkIn = (name: string) =>
    `{"type":"check_in"}\n${JSON.stringify({ monitor_slug: name, status: "ok" })}`;
  const envelope = await fetch(`${origin}/api/1/envelope/?sentry_key=${key}`, {
    method: "POST",
    body: ["{}", checkIn("shop"), checkIn("export"), '{"type":"event"}\n{"message":"a"}'].join(
      "\n",
    ),
  });
  const why = "A website check has this name. Give the job another one.";
  assert.deepEqual(
    [envelope.status, await envelope.json()],
    [200, { warnings: [why], ignored: ["check_in"] }],
  );
  assert.deepEqual(
    store.issues("open").map(({ title }) => title),
    ["a"],
  );
  assert.equal(store.jobs().find(({ name }) => name === "export")?.state.status, "ok");
  assert.equal(store.job(id)?.state.status, "new");
  assert.equal(store.job(id)?.config.schedule, "every 30 seconds");
  await assert.rejects(add("shop", site("http://other.example/")), /already has a job/);
});

test("a person adds, changes, pauses and deletes a check", async (t) => {
  const { store } = await start(t);
  const server = serve(store, new Alerts(store, []), "admin", new URL("http://localhost"));
  const origin = `http://127.0.0.1:${await listen(t, server)}`;
  const post = (path: string, form: Record<string, string>, cookie = "") =>
    fetch(origin + path, {
      method: "POST",
      redirect: "manual",
      headers: { cookie },
      body: new URLSearchParams(form),
    });
  const login = await post("/login", { name: "Sam", token: "admin" });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const see = async (path: string) => (await fetch(origin + path, { headers: { cookie } })).text();
  const form = {
    name: "Shop",
    env: "production",
    url: "https://shop.example/",
    schedule: "every 30 seconds",
  };
  assert.match(String((await post("/checks", form)).headers.get("location")), /^\/login/);
  assert.equal(store.jobs().length, 0);

  const wrong: [Record<string, string>, RegExp][] = [
    [{ url: "ftp://shop.example" }, /must start with https/],
    [{ url: "https://sam:secret@shop.example" }, /can&#39;t hold a user name or password/],
    [{ schedule: "every 5 seconds" }, /the shortest schedule is every 30 seconds/],
    [{ timeout: "500" }, /The timeout must be a number from 1 to 30/],
    [{ status: "abc" }, /The expected status must be a number/],
    [{ name: " " }, /needs a name/],
  ];
  for (const [more, expected] of wrong) {
    const response = await post("/checks", { ...form, contains: '"><b>', ...more }, cookie);
    const text = await response.text();
    assert.equal(response.status, 400);
    assert.match(text, expected);
    // What was filled in is still there, and is never markup.
    assert.match(text, /value="&quot;&gt;&lt;b&gt;"/);
  }
  const added = await post("/checks", { ...form, contains: "Sign in", slowest: "1.5" }, cookie);
  assert.equal(added.headers.get("location"), "/jobs/1");
  assert.match(
    await (await post("/checks", form, cookie)).text(),
    /already has a job with this name/,
  );
  assert.deepEqual(store.job(1)?.site, {
    url: "https://shop.example/",
    timeout: 10,
    certificateDays: 14,
    slowest: 1.5,
    contains: "Sign in",
  });
  assert.match(await see("/checks"), /href="\/jobs\/1">Shop/);
  assert.match(await see("/jobs/1"), /href="\/checks\/1"[^]*https:\/\/shop\.example\//);
  assert.match(await see("/checks/1"), /value="Sign in"/);

  await post("/jobs/1", { action: "settings", schedule: "", failures: "2" }, cookie);
  assert.equal(store.job(1)?.config.schedule, "every 30 seconds");
  await post(
    "/jobs/1",
    { action: "settings", schedule: "every 30 seconds", failures: "3" },
    cookie,
  );
  assert.equal(store.job(1)?.config.failures, 3);
  await post("/jobs/1", { action: "pause" }, cookie);
  await post(
    "/checks/1",
    { ...form, url: "https://new.example", schedule: "every 1 hour" },
    cookie,
  );
  assert.equal(store.job(1)?.site?.url, "https://new.example/");
  assert.equal(store.job(1)?.site?.contains, undefined);
  assert.equal(store.job(1)?.config.schedule, "every 1 hour");
  assert.equal(store.job(1)?.state.status, "paused");
  assert.deepEqual(store.dueChecks(Date.now() + DAY), { jobs: [], total: 0 });
  await post("/jobs/1", { action: "resume" }, cookie);
  // At once: a pause often hides a change that broke the site.
  assert.equal(store.dueChecks(Date.now()).jobs.length, 1);

  await store.write(() => store.ping(1, { job: "nightly", env: "production", state: "ok" }, 1));
  assert.match(await see("/checks/2"), /Not found/);
  await post("/jobs/1", { action: "delete" }, cookie);
  assert.equal(store.job(1), undefined);
});

type Answer = (...given: Parameters<RequestListener>) => Promise<unknown>;
const slowly =
  (answer: Answer): RequestListener =>
  (request, response) =>
    void answer(request, response);
const read = async (request: IncomingMessage) => {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
};

/** A person who is signed in. */
async function browser(t: TestContext, store: Store) {
  const server = serve(store, new Alerts(store, []), "admin", new URL("http://localhost"));
  const origin = `http://127.0.0.1:${await listen(t, server)}`;
  const post = (path: string, form: Record<string, string>, cookie = "") =>
    fetch(origin + path, {
      method: "POST",
      redirect: "manual",
      headers: { cookie },
      body: new URLSearchParams(form),
    });
  const login = await post("/login", { name: "Sam", token: "admin" });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  return {
    /** With the token of an admin, or of an agent. */
    call: async (method: string, path: string, body: object) => {
      const token = path === "/mcp" ? agentToken("admin", "setup") : "admin";
      const headers = {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      return (await fetch(origin + path, { method, headers, body: JSON.stringify(body) })).text();
    },
    post: (path: string, form: Record<string, string>) => post(path, form, cookie),
    see: async (path: string) =>
      (await fetch(origin + path, { headers: { cookie, authorization: "Bearer admin" } })).text(),
  };
}

test("the fields of each kind are checked, and what is saved is kept", async (t) => {
  const { store } = await start(t);
  const put = async (input: object) => {
    const given = check(SHAPES.check, ["name"], { ...input } as Record<string, unknown>);
    const { job } = await save(store, "check", given, { by: "Sam", now: Date.now() });
    return { site: job.site, secrets: store.secrets(job.id) };
  };
  let made = 0;
  const add = (input: object) => put({ name: `check ${made++}`, ...input });
  const usual = { timeout: 10, certificateDays: 14 };
  const addresses: [string, string, string | undefined][] = [
    ["tcp", "DB.example.com:5432", "tcp://db.example.com:5432"],
    ["tcp", "tcp://[::1]:80", "tcp://[::1]:80"],
    ["tcp", "0x7f.1:80", "tcp://127.0.0.1:80"],
    ["tcp", "db.example.com", undefined],
    ["tcp", "db.example.com:70000", undefined],
    ["tcp", "https://db.example.com:80", undefined],
    ["tcp", "sam@db.example.com:80", undefined],
    ["dns", "Example.com", "dns://example.com"],
    ["dns", "dns://_dmarc.example.com", "dns://_dmarc.example.com"],
    ["dns", "10.0.0.1", undefined],
    ["dns", "example.com:53", undefined],
    ["dns", "https://example.com", undefined],
    ["mcp", "tcp://example.com", undefined],
  ];
  for (const [kind, url, expected] of addresses)
    if (expected) assert.equal((await add({ kind, url })).site?.url, expected);
    else await assert.rejects(add({ kind, url }), /^Error: The address must/, url);

  const url = "https://a.example/x";
  const name = "shop";
  const first = await put({
    name,
    url,
    headers: { "X-Key": "abc" },
    method: "POST",
    body: "a\r\nb",
    jsonPath: "a.b",
    jsonValue: "5",
    headerName: "etag",
    headerIs: "exists",
  });
  assert.deepEqual(first, {
    site: {
      url,
      ...usual,
      headers: ["X-Key"],
      method: "POST",
      body: true,
      jsonPath: "a.b",
      jsonIs: "equals",
      jsonValue: "5",
      headerName: "etag",
      headerIs: "exists",
    },
    secrets: { headers: { "X-Key": "abc" }, body: "a\nb" },
  });
  // What is left out stays, also the secrets. But not on a server that somebody else chose.
  assert.deepEqual(await put({ name, url, timeout: 10 }), first);
  for (const other of ["https://b.example/x", "http://a.example/x", "https://a.example:8443/x"])
    for (const more of [{}, { headers: null }, { body: null }])
      await assert.rejects(put({ name, url: other, ...more }), /another server/);
  const moved = await put({ name, url: "https://b.example/", headers: null, body: null });
  assert.deepEqual(moved.secrets, {});
  // Another kind has no use for most of it.
  const plain = await put({ name, url: "b.example:443", kind: "tcp" });
  assert.deepEqual(plain.site, { url: "tcp://b.example:443", kind: "tcp", ...usual });

  const wrong: [object, RegExp][] = [
    ...["Host", "content-length", "Transfer-Encoding", "CONNECTION", "Upgrade", "Expect"].map(
      (header): [object, RegExp] => [{ headers: { [header]: "1" } }, /can't be set/],
    ),
    [{ headers: { "X-Key": "a\r\nHost: b" } }, /can't be sent/],
    [{ headers: { "X-Key": "a\nb" } }, /can't be sent/],
    [{ headers: { "X-Key: a\r\nHost": "b" } }, /needs a name and a value/],
    [{ headers: { "X-Key": "\u20ac" } }, /can't be sent/],
    [{ headers: { "a secret": "" } }, /^Error: Each header needs a name and a value/],
    [{ headers: { "X-Key": "1", "x-key": "2" } }, /there twice/],
    [{ headers: { "X-Key": "(saved)" } }, /no saved value/],
    [{ headers: { "X-Key": 5 } }, /must be an object that holds only text/],
    [{ headers: ["X-Key"] }, /must be an object that holds only text/],
    [{ headers: "X-Key: 5" }, /must be an object that holds only text/],
    [{ method: "TRACE" }, /method must be one of/],
    [{ body: "a" }, /GET request has no body/],
    [{ method: "HEAD", contains: "a" }, /HEAD has no content/],
    [{ jsonPath: "a" }, /needs a value/],
    [{ jsonValue: "a" }, /is missing/],
    [{ jsonPath: "a", jsonIs: "matches", jsonValue: "a" }, /must be one of/],
    [{ kind: "dns", url: "a.example", recordValue: "b.example" }, /must be an IP address/],
    [{ kind: "ping" }, /kind must be one of/],
  ];
  for (const [more, expected] of wrong) await assert.rejects(add({ url, ...more }), expected);
});

test("a check sends its method, headers and body, but not to another site", async (t) => {
  const got: string[] = [];
  const note = slowly(async (request, response) => {
    const { method = "", url = "", headers } = request;
    const body = await read(request);
    got.push(
      `${method} ${url} ${String(headers["x-key"])} ${String(headers["content-type"])} ${body}`,
    );
    const status = Number(/^\/(3\d\d)/.exec(url)?.[1]);
    const location = url.endsWith("-other") ? `${other}/end` : "/end";
    if (status) response.writeHead(status, { location }).end();
    else response.end("ok");
  });
  const other: string = await web(t, note);
  const url = await web(t, note);
  const secrets = { headers: { "X-Key": "k1", "Content-Type": "text/plain" }, body: "b1" };
  const ask = async (method: string, path: string) => {
    got.length = 0;
    const given = ["GET", "HEAD"].includes(method) ? { headers: secrets.headers } : secrets;
    const { problem } = await attempt(
      site(url + path, { method, headers: ["X-Key"] }),
      LOCAL,
      given,
    );
    return [...got, problem];
  };
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
    assert.deepEqual(await ask(method, "/"), [`${method} / k1 text/plain b1`, undefined]);
  assert.deepEqual(await ask("HEAD", "/"), ["HEAD / k1 text/plain ", undefined]);
  assert.deepEqual((await ask("GET", "/302"))[1], "GET /end k1 text/plain ");
  assert.deepEqual((await ask("GET", "/302-other"))[1], "GET /end undefined undefined ");
  assert.deepEqual((await ask("POST", "/303"))[1], "GET /end k1 undefined ");
  assert.deepEqual((await ask("POST", "/302-other"))[1], "GET /end undefined undefined ");
  assert.deepEqual((await ask("PUT", "/307"))[1], "PUT /end k1 text/plain b1");
  for (const path of ["/307-other", "/308-other"])
    assert.deepEqual((await ask("POST", path)).slice(1), [
      "Redirected to another site, where a POST is not sent on",
    ]);
});

test("a body keeps its last new line, which some APIs need", async (t) => {
  const got: string[] = [];
  const url = await web(
    t,
    slowly(async (request, response) => {
      got.push(await read(request));
      response.end("ok");
    }),
  );
  const { store, run } = await start(t);
  const { call } = await browser(t, store);
  const body = ' {"index":{}}\n{"a":1}\n';
  const given = { name: " bulk ", url, method: "POST", body };
  await call("PUT", "/api/v1/checks", given);
  assert.equal(store.job(1)?.name, "bulk");
  assert.equal((await run(1))?.status, "ok");
  assert.deepEqual(got, [body]);
  const params = { name: "set_check", arguments: { ...given, name: "agent", by: "Bot" } };
  await call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  assert.equal(store.secrets(2).body, body);
});

test("only a method that changes nothing is tried again once it was sent", async (t) => {
  let asked = 0;
  const url = await web(t, (_, response) => {
    asked++;
    response.writeHead(500).end();
  });
  const { add, run } = await start(t);
  for (const [method, times] of [
    ["GET", 2],
    ["OPTIONS", 2],
    ["POST", 1],
    ["DELETE", 1],
  ] as const) {
    asked = 0;
    assert.equal((await run(await add(method, site(url, { method }))))?.status, "failing");
    assert.equal(asked, times, method);
  }
  // Nothing was sent when the first connection failed, so that can't do anything twice.
  let looked = 0;
  const lookup = async () => (looked++ ? ["127.0.0.1"] : Promise.reject(new Error("lost")));
  const other = await start(t, { allowPrivate: true, lookup });
  asked = 0;
  await other.run(
    await other.add("POST", site(url.replace("127.0.0.1", "a.example"), { method: "POST" })),
  );
  assert.deepEqual([looked, asked], [2, 1]);
});

test("a rule looks at one value of a JSON answer, or at a header", async (t) => {
  const answer = { state: "up", n: 200, ok: true, no: null, tags: ["a", "b"], items: [{ id: 7 }] };
  const url = await web(t, (request, response) => {
    if (request.url === "/deep") return response.end("[".repeat(400_000));
    if (request.url === "/html") return response.end("<p>");
    return response.writeHead(200, { "x-cache": "HIT from b" }).end(JSON.stringify(answer));
  });
  const cases: [string, Site["jsonIs"], string | undefined, string | undefined][] = [
    ["state", "equals", "up", undefined],
    ["state", "equals", "down", "is not 'down'"],
    ["n", "equals", "200", undefined],
    ["ok", "equals", "true", undefined],
    ["no", "exists", undefined, undefined],
    ["no", "equals", "null", undefined],
    ["gone", "exists", undefined, "is missing"],
    ["gone", "equals", "undefined", "is missing"],
    ["constructor", "exists", undefined, "is missing"],
    ["items[0].id", "equals", "7", undefined],
    ["items.0.id", "equals", "7", undefined],
    ["items[1].id", "exists", undefined, "is missing"],
    ["items", "equals", "[object Object]", "is not '[object Object]'"],
    ["tags", "contains", "b", undefined],
    ["tags", "contains", "c", "doesn't contain 'c'"],
    ["state", "contains", "u", undefined],
  ];
  for (const [jsonPath, jsonIs, jsonValue, wrong] of cases) {
    const rule = { jsonPath, jsonIs, ...(jsonValue && { jsonValue }) } as Partial<Site>;
    const { problem } = await attempt(site(url, rule), LOCAL);
    assert.equal(problem, wrong && `The JSON value '${jsonPath}' ${wrong}`, jsonPath);
  }
  const problem = async (path: string, more: Partial<Site>) =>
    (await attempt(site(url + path, more), LOCAL)).problem;
  const exists = { jsonPath: "a", jsonIs: "exists" } as const;
  assert.equal(await problem("/html", exists), "The answer is not JSON");
  assert.match(String(await problem("/deep", exists)), /not JSON|nested too deeply/);
  const header = { headerName: "X-Cache", headerIs: "contains" } as const;
  assert.equal(await problem("/", { ...header, headerValue: "HIT" }), undefined);
  // What a header holds may be a secret, so it isn't repeated.
  assert.equal(
    await problem("/", { ...header, headerValue: "MISS" }),
    "The header 'X-Cache' doesn't contain 'MISS'",
  );
  assert.equal(
    await problem("/", { headerName: "etag", headerIs: "exists" }),
    "The header 'etag' is missing",
  );
});

test("the values of headers and the body are never shown again", async (t) => {
  // A server that repeats everything, as some do in their errors.
  const got: string[] = [];
  const url = await web(
    t,
    slowly(async (request, response) => {
      const body = await read(request);
      const all = `${request.headers.authorization} ${String(request.headers["x-key"])} ${body}`;
      got.push(all);
      response.writeHead(500, { "x-echo": "1" }).end(JSON.stringify({ you: "sent", all }));
    }),
  );
  const { store, run, sent } = await start(t);
  const { post, see, call } = await browser(t, store);
  const secret = /zebra|walrus|ostrich/;
  const logged: string[] = [];
  t.mock.method(console, "error", (...all: unknown[]) => void logged.push(all.join(" ")));
  const form = {
    name: "",
    url: `${url}/api`,
    method: "POST",
    headers: "Authorization: Bearer zebra-1\r\nX-Key: walrus-2",
    body: '{"q":\r\n"ostrich-3"}',
  };
  const added = await post("/checks", form);
  assert.equal(added.headers.get("location"), "/jobs/1");
  // Without a name, it has the one of its host.
  assert.equal(store.job(1)?.name, new URL(url).host);
  await run(1);
  assert.deepEqual(got, ['Bearer zebra-1 walrus-2 {"q":\n"ostrich-3"}']);
  const change = await see("/checks/1");
  assert.match(change, /Authorization: \(saved\)\nX-Key: \(saved\)<\/textarea/);
  const everything = async () => {
    const pages = ["/", "/checks", "/checks/1", "/jobs/1", "/events", "/errors", "/alerts"];
    pages.push("/api/v1/jobs", "/api/v1/events?kind=ping", "/api/v1/changes", "/api/v1/alerts");
    return [
      ...(await Promise.all(pages.map(see))),
      JSON.stringify([sent, store.jobs()]),
      ...logged,
    ];
  };
  for (const text of await everything()) assert.doesNotMatch(text, secret);
  assert.match(String(store.job(1)?.state.reason), /^Answered 500/);

  // The API and agents see and change them no better.
  const change1 = { name: new URL(url).host, headers: { "X-Key": "walrus-9" }, body: "ostrich-9" };
  const answer = await call("PUT", "/api/v1/checks", change1);
  assert.deepEqual(JSON.parse(answer).site.headers, ["X-Key"]);
  const again = await call("PUT", "/api/v1/checks", {
    ...form,
    name: "b",
    headers: { "X-Key": "zebra\n5" },
  });
  assert.match(again, /can't be sent/);
  const agent = {
    ...change1,
    headers: { Authorization: "zebra-9", "X-Key": "(saved)" },
    by: "Bot",
  };
  const params = { name: "set_check", arguments: agent };
  const told = await call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  assert.match(told, /Authorization/);
  const read1 = { name: "get_job", arguments: { id: 1 } };
  const seen = await call("POST", "/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: read1,
  });
  // The names of headers stay as they are, although one of them stands for a secret.
  for (const text of [told, seen]) {
    const { result } = JSON.parse(text) as { result: { content: [{ text: string }] } };
    const { check: shown } = JSON.parse(result.content[0].text) as { check: Site };
    assert.deepEqual([shown.headers, shown.body], [["Authorization", "X-Key"], true]);
  }
  await run(1);
  assert.equal(got.at(-1), "zebra-9 walrus-9 ostrich-9");
  await store.flush();
  const logs = await see("/api/v1/events?kind=log");
  assert.match(logs, /Bot changed the check/);
  // A name of a header that isn't one may be a secret too, and this kind doesn't look at it.
  const odd = { name: "tcp", kind: "tcp", url: "a.example:1", headers: { "Bearer zebra": "1" } };
  await call("PUT", "/api/v1/checks", odd);
  await store.flush();
  for (const text of [
    ...(await everything()),
    await see("/api/v1/events?kind=log"),
    answer,
    again,
    told,
    seen,
    logs,
  ])
    assert.doesNotMatch(text, secret);
  await post("/checks/1", form);

  // One is kept, one is replaced, and the body goes.
  const next = { ...form, headers: "Authorization: (saved)\r\nX-Key: walrus-4", body: "" };
  assert.equal((await post("/checks/1", next)).status, 303);
  await run(1);
  assert.equal(got.at(-1), "Bearer zebra-1 walrus-4 ");
  // The address of a server that would show them is refused.
  const moved = await post("/checks/1", { ...next, url: "https://evil.example/" });
  assert.equal(moved.status, 400);
  assert.match(await moved.text(), /on another server now/);
  assert.equal(store.job(1)?.site?.url, `${url}/api`);
  for (const text of await everything()) assert.doesNotMatch(text, secret);
  await post("/jobs/1", { action: "delete" });
  assert.deepEqual(store.rows("SELECT * FROM check_state WHERE job = 1"), []);
});

test("a TCP check connects, and never to a private address", async (t) => {
  let connected = 0;
  const port = await listen(
    t,
    createRaw((socket) => {
      connected++;
      socket.on("error", () => undefined);
    }),
  );
  const tcp = (url: string, options: CheckOptions) =>
    attempt(site(url, { kind: "tcp" }), options).then(({ problem }) => problem);
  assert.equal(await tcp(`tcp://db.example:${port}`, LOCAL), undefined);
  await until(() => connected === 1);
  const inside = { lookup: async () => ["127.0.0.1", "::1"] };
  for (const host of ["db.example", "127.0.0.1", "[::1]", "[::ffff:127.0.0.1]"])
    assert.match(String(await tcp(`tcp://${host}:${port}`, inside)), /is a private address/);
  for (const host of ["169.254.169.254", "[fd00:ec2::254]"])
    assert.match(String(await tcp(`tcp://${host}:80`, LOCAL)), /is a private address/);
  assert.equal(connected, 1);
  const closed = createRaw();
  const gone = await listen(t, closed);
  closed.close();
  assert.equal(await tcp(`tcp://db.example:${gone}`, LOCAL), "The connection was refused");
});

/** A name server that knows a few records, on a port of its own. */
async function nameServer(t: TestContext) {
  const name = (text: string) =>
    Buffer.concat([
      ...text.split(".").map((part) => Buffer.from([part.length, ...Buffer.from(part)])),
      Buffer.from([0]),
    ]);
  const text = (...parts: string[]) =>
    Buffer.concat(parts.map((part) => Buffer.from([part.length, ...Buffer.from(part)])));
  const records: Record<string, [type: number, data: Buffer][]> = {
    "a.example": [
      [1, Buffer.from([8, 8, 8, 8])],
      [28, hex("26064700000000000000000000001111")],
      [15, Buffer.concat([hex("000a"), name("mail.a.example")])],
      [16, text("v=spf1 ", "-all")],
      [2, name("ns1.a.example")],
    ],
    "www.example": [[5, name("a.example")]],
    "inside.example": [[1, Buffer.from([10, 0, 0, 1])]],
    "also.example": [[1, Buffer.from([10, 0, 0, 2])]],
    "keys.example": [[1, Buffer.from([169, 254, 169, 254])]],
  };
  const server = createSocket("udp4");
  server.on("message", (question, from) => {
    const end = question.indexOf(0, 12);
    const parts: string[] = [];
    for (let at = 12; at < end; at += 1 + (question[at] ?? 0))
      parts.push(question.subarray(at + 1, at + 1 + (question[at] ?? 0)).toString());
    if (parts[0] === "never") return;
    const known = records[parts.join(".")];
    const found = known?.filter(([type]) => type === question.readUInt16BE(end + 1)) ?? [];
    const head = Buffer.from([0x81, known ? 0x80 : 0x83, 0, 1, 0, found.length, 0, 0, 0, 0]);
    const answers = found.map(([type, data]) =>
      Buffer.concat([hex("c00c"), Buffer.from([0, type, 0, 1, 0, 0, 0, 9, 0, data.length]), data]),
    );
    const all = [question.subarray(0, 2), head, question.subarray(12, end + 5), ...answers];
    server.send(Buffer.concat(all), from.port, from.address);
  });
  await new Promise<void>((resolve) => server.bind(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  resolver.setServers([`127.0.0.1:${server.address().port}`]);
  return resolver;
}

test("a DNS check asks for a record, and says nothing about private addresses", async (t) => {
  const resolver = await nameServer(t);
  const cases: [string, string, string | undefined, string | undefined][] = [
    ["a.example", "A", undefined, undefined],
    ["a.example", "A", "8.8.8.8", undefined],
    ["a.example", "A", "8.8.4.4", "No A record of a.example has the expected value"],
    ["a.example", "AAAA", "2606:4700:0::1111", undefined],
    ["a.example", "MX", "mail.a.example", undefined],
    ["a.example", "MX", "10 Mail.a.example.", undefined],
    ["a.example", "MX", "20 mail.a.example", "No MX record of a.example has the expected value"],
    ["a.example", "TXT", "v=spf1 -all", undefined],
    ["a.example", "NS", "ns1.a.example.", undefined],
    ["a.example", "CNAME", undefined, "a.example has no CNAME record"],
    ["www.example", "CNAME", "a.example", undefined],
    ["gone.example", "A", undefined, "The name gone.example was not found"],
    [
      "inside.example",
      "A",
      "10.0.0.1",
      "inside.example is a private address, which is not checked",
    ],
  ];
  const ask = (name: string, more: Partial<Site>, options: CheckOptions = {}) =>
    attempt(site(`dns://${name}`, { kind: "dns", ...more }), { resolver, ...options });
  for (const [name, record, recordValue, expected] of cases) {
    const { problem } = await ask(name, { record, ...(recordValue && { recordValue }) });
    assert.equal(problem, expected, `${name} ${record}`);
  }
  const allowed = { allowPrivate: true };
  assert.equal((await ask("inside.example", { record: "A" }, allowed)).problem, undefined);
  const keys = await ask("keys.example", { record: "A" }, allowed);
  assert.match(String(keys.problem), /is a private address/);
  const late = await ask("never.example", { record: "A", timeout: 0.2 });
  assert.match(String(late.problem), /^No answer in/);
});

interface Tool {
  name: string;
  inputSchema: object;
}
/** An MCP server with sessions, whose answers are JSON or a stream that stays open. */
async function mcpServer(t: TestContext, isStream: boolean) {
  const state = { tools: [] as Tool[], log: [] as string[], key: "Bearer zebra-1", wrong: "" };
  const more = { capabilities: { tools: {} } as object, redirect: 0 };
  const url = await web(
    t,
    slowly(async (request, response) => {
      const { authorization, accept } = request.headers;
      const header = (name: string) => String(request.headers[name] ?? "-");
      const session = header("mcp-session-id");
      if (more.redirect && request.url === "/mcp")
        return response.writeHead(more.redirect, { location: "/mcp/" }).end();
      if (request.method === "DELETE") {
        state.log.push(`DELETE ${session}`);
        return response.writeHead(204).end();
      }
      const { id, method, params } = JSON.parse(await read(request)) as Record<string, any>;
      state.log.push(`${String(method)} ${session} ${header("mcp-protocol-version")}`);
      if (authorization !== state.key) return response.writeHead(401).end(`not ${authorization}`);
      assert.match(String(accept), /application\/json.*text\/event-stream/);
      if (state.wrong === "html") return response.end("<p>Welcome");
      if (id === undefined) return response.writeHead(202).end();
      const from = Number(params.cursor ?? 0);
      const results: Record<string, object> = {
        initialize: {
          protocolVersion: "2025-06-18",
          capabilities: more.capabilities,
          serverInfo: {},
        },
        "tools/list": {
          tools: state.tools.slice(from, from + 2),
          ...(state.tools.length > from + 2 && { nextCursor: String(from + 2) }),
        },
      };
      const reply =
        state.wrong === method
          ? { jsonrpc: "2.0", id, error: { code: -32_603, message: `no, ${authorization}` } }
          : { jsonrpc: "2.0", id, result: results[method as string] };
      const headers = { ...(method === "initialize" && { "mcp-session-id": "s1" }) };
      if (!isStream)
        return response
          .writeHead(200, { ...headers, "content-type": "application/json" })
          .end(JSON.stringify(reply));
      response.writeHead(200, { ...headers, "content-type": "text/event-stream" });
      response.write(
        'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/x"}\r\n\r\n',
      );
      const bytes = Buffer.from(`: hi\nid: 1\ndata: ${JSON.stringify(reply)}\n\n`);
      // In the middle of a letter, and the stream stays open.
      const cut = bytes.indexOf(0xc3) + 1 || 20;
      response.write(bytes.subarray(0, cut));
      return setTimeout(() => response.write(bytes.subarray(cut)), 20);
    }),
  );
  return { url: `${url.replace("127.0.0.1", "tools.example")}/mcp`, state, more };
}

test("an MCP check lists the tools, and tells once when one is gone or changed", async (t) => {
  for (const isStream of [false, true]) {
    const { url, state } = await mcpServer(t, isStream);
    const input = (type: string) => ({ type: "object", properties: { a: { type } } });
    const tool = (name: string, type = "string") => ({ name, inputSchema: input(type) });
    state.tools = [tool("caf\u00e9"), tool("find"), tool("book")];
    const { store, add, run, sent } = await start(t);
    const secrets = { headers: { Authorization: "Bearer zebra-1" } };
    const more: Partial<Site> = { kind: "mcp", headers: ["Authorization"] };
    const id = await add("agent tools", site(url, more), {}, secrets);
    assert.equal((await run(id))?.status, "ok");
    assert.deepEqual(state.log, [
      "initialize - -",
      "notifications/initialized s1 2025-06-18",
      "tools/list s1 2025-06-18",
      "tools/list s1 2025-06-18",
      "DELETE s1",
    ]);
    // Another order, of the tools or of their fields, is no change. Neither is a new tool.
    const { type, properties } = input("string");
    state.tools = [tool("new"), tool("book"), { name: "find", inputSchema: { properties, type } }];
    state.tools.push(tool("caf\u00e9"));
    await run(id);
    assert.equal(sent.length, 0);
    state.tools = [tool("book", "number"), tool("find"), tool("new")];
    assert.equal((await run(id))?.status, "ok");
    await run(id);
    const host = new URL(url).host;
    assert.deepEqual(
      sent.map(({ title }) => title),
      [
        `New error: The MCP server ${host} no longer has 'caf\u00e9' and changed the input of 'book'`,
      ],
    );
    assert.equal(store.issues("open")[0]?.count, 1);

    // A server that fails says nothing about its tools.
    for (const [wrong, expected] of [
      ["html", /^The answer to initialize is not from an MCP server/],
      ["initialize", /^The MCP server refused initialize/],
      ["tools/list", /^The MCP server refused tools\/list/],
    ] as const) {
      state.wrong = wrong;
      const broken = await run(id);
      assert.equal(broken?.status, "failing");
      assert.match(String(broken?.reason), expected);
    }
    state.wrong = "";
    state.key = "another";
    assert.match(String((await run(id))?.reason), /^Answered 401, expected 200 to 299/);
    const job = store.job(id);
    assert.ok(job);
    assert.doesNotMatch(JSON.stringify([await store.runs(job, 50), sent]), /zebra/);
    assert.equal(store.issues("open").length, 1);
  }
  const { url } = await mcpServer(t, false);
  const inside = await attempt(site(url, { kind: "mcp" }), { lookup: async () => ["127.0.0.1"] });
  assert.match(String(inside.problem), /is a private address/);
});

test("an MCP server without tools is healthy, and tells when it had some", async (t) => {
  const { url, state, more } = await mcpServer(t, false);
  state.key = "k1";
  // Such a server refuses to list them.
  state.wrong = "tools/list";
  more.capabilities = { resources: {} };
  const { add, run, sent } = await start(t);
  const secrets = { headers: { Authorization: "k1" } };
  const id = await add("docs", site(url, { kind: "mcp" }), {}, secrets);
  assert.equal((await run(id))?.status, "ok");
  assert.deepEqual(state.log, [
    "initialize - -",
    "notifications/initialized s1 2025-06-18",
    "DELETE s1",
  ]);
  state.wrong = "";
  state.tools = [{ name: "find", inputSchema: {} }];
  more.capabilities = { tools: {} };
  await run(id);
  assert.equal(sent.length, 0);
  more.capabilities = {};
  assert.equal((await run(id))?.status, "ok");
  assert.match(String(sent[0]?.title), /no longer has 'find'/);
});

test("the session of an MCP server that redirects is ended where it began", async (t) => {
  const { url, state, more } = await mcpServer(t, false);
  const secrets = { headers: { Authorization: "Bearer zebra-1" } };
  const ask = (address: string) =>
    attempt(site(address, { kind: "mcp", headers: ["Authorization"] }), LOCAL, secrets);
  for (const status of [307, 308]) {
    more.redirect = status;
    state.log.length = 0;
    assert.equal((await ask(url)).problem, undefined);
    assert.equal(state.log.at(-1), "DELETE s1", String(status));
  }

  // After a 302 it is a GET, which goes to other sites, but never with the headers.
  const got: string[] = [];
  const result = { protocolVersion: "2025-06-18", capabilities: {} };
  const other = await web(t, ({ method, headers }, response) => {
    got.push(`${method} ${headers.authorization}`);
    response.writeHead(200, { "mcp-session-id": "s2" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  });
  const moved = await web(t, (_, response) => {
    response.writeHead(302, { location: `${other}/` }).end();
  });
  await ask(moved);
  assert.deepEqual(got, ["GET undefined", "GET undefined"]);
});

test("agents can't reach a private address with any kind of check, or break one that asks it", async (t) => {
  const got: string[] = [];
  const page = await web(
    t,
    slowly(async (request, response) => {
      got.push(`${request.method} ${await read(request)}`);
      response.end("ok");
    }),
  );
  let connected = 0;
  const port = await listen(
    t,
    createRaw((socket) => {
      connected++;
      socket.on("error", () => undefined);
    }),
  );
  const tools = await mcpServer(t, false);
  tools.state.key = "k1";
  const resolver = await nameServer(t);
  const { store, run } = await start(t, { ...LOCAL, resolver });
  const now = Date.now();
  const headers = { authorization: "k1", "x-more": "1" };
  const usual = [
    { headers: { ...headers, authorization: "k2" } },
    { headers: { authorization: "(saved)" } },
    { headers: null },
    { certificateDays: 0 },
    { domainDays: 0 },
  ];
  interface Case {
    given: Record<string, unknown>;
    /** Another address of the same server. */
    other: string;
    changes: object[];
    asked: () => number;
  }
  const cases: Case[] = [
    {
      given: { kind: "http", url: page, method: "POST", body: "b1", headers },
      other: `${page}/?a=1`,
      changes: [
        ...usual,
        { body: "b2" },
        { body: null },
        { method: "PUT" },
        { status: 204 },
        { contains: "x" },
        { jsonPath: "a", jsonIs: "exists" },
        { jsonPath: "a", jsonValue: "x" },
        { headerName: "etag", headerIs: "exists" },
        { headerName: "etag", headerValue: "x" },
        { kind: "mcp" },
      ],
      asked: () => got.length,
    },
    {
      given: { kind: "tcp", url: `db.example:${port}` },
      other: `other.example:${port}`,
      changes: [],
      asked: () => connected,
    },
    {
      given: { kind: "dns", url: "inside.example" },
      other: "also.example",
      changes: [{ record: "TXT" }, { recordValue: "10.0.0.1" }],
      asked: () => 0,
    },
    {
      given: { kind: "mcp", url: tools.url, headers },
      other: `${tools.url}?a=1`,
      changes: usual,
      asked: () => tools.state.log.length,
    },
  ];
  // Each setting is tried, also one that is added later.
  const tried = new Set(cases.flatMap(({ changes }) => changes.flatMap(Object.keys)));
  for (const name of ["url", "timeout", "slowest"]) tried.add(name);
  // Those of events ask no address. See watch.test.ts.
  for (const name of ["minutes", "expect", "least", "most"]) tried.add(name);
  assert.deepEqual([...tried].toSorted(), Object.keys(SITE).toSorted());

  const { call } = await browser(t, store);
  for (const { given, other, changes, asked } of cases) {
    const name = String(given["kind"]);
    const change = async (input: object, who: object = {}) => {
      const all = check(SHAPES.check, ["name"], { name, ...input } as Record<string, unknown>);
      return (await save(store, "check", all, { by: "Sam", now, ...who })).job;
    };
    const agent = { isAgent: true, allowPrivate: true };
    const { id } = await change(given, agent);
    const refused = async (what: string) => {
      const before = asked();
      assert.match(String((await run(id))?.reason), /is a private address/, `${name}, ${what}`);
      assert.equal(asked(), before, `${name}, ${what}`);
    };
    await refused("made by an agent");
    await change({ timeout: 9 }, agent);
    await refused("changed by an agent");
    await change(given);
    await refused("with the same address from a person");
    await change({ ...given, url: other, timeout: null });
    assert.equal((await run(id))?.status, "ok", `${name}, with another address from a person`);

    const saved = () => [store.job(id)?.site, store.secrets(id)];
    const before = saved();
    await change({ ...given, url: other, schedule: "every 1 hour", failures: 3 }, agent);
    assert.equal(store.job(id)?.config.failures, 3);
    for (const one of [...changes, { timeout: 9 }, { slowest: 9 }, { url: given["url"] }])
      await assert.rejects(change(one, agent), /Only a person can change/, JSON.stringify(one));
    assert.deepEqual(saved(), before);
    assert.equal((await run(id))?.status, "ok", name);

    // What an agent sees of it.
    const params = { name: "get_job", arguments: { id } };
    const seen = await call("POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params,
    });
    const { result } = JSON.parse(seen) as { result: { content: [{ text: string }] } };
    const { check: shown } = JSON.parse(result.content[0].text) as { check: Site };
    const [site] = before as [Site];
    assert.deepEqual(shown, { ...site, url: site.url.replace("a=1", "a=[value removed]") });
    for (const url of [`${String(given["url"])}?a=[value removed]`, "[secret removed]:1"])
      await assert.rejects(change({ url }, agent), /shown without its secret/);

    // Where private addresses are refused, an agent can also choose the address.
    await change({ url: given["url"], failures: null }, { isAgent: true });
    await refused("moved by an agent");
  }
  assert.ok(got.includes("POST b1") && connected);

  // Agents see IP addresses whole, so these can be sent back.
  const known: Site[] = [
    site("tcp://203.0.113.7:5432", { kind: "tcp" }),
    site("dns://a.example", { kind: "dns", record: "AAAA", recordValue: "2606:4700::1111" }),
  ];
  for (const one of known) assert.deepEqual(store.redact(one), one);
  for (const name of ["recordValue", "body"])
    await assert.rejects(
      save(
        store,
        "check",
        { name: "dns", [name]: "[secret removed]" },
        { by: "Bot", now, isAgent: true },
      ),
      new RegExp(`This ${name} was shown without its secret`),
    );
});

test(
  "a stream of events that never ends is read only up to a limit",
  { timeout: 20_000 },
  async (t) => {
    let written = 0;
    const url = await web(t, (_, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const more = () => {
        if (response.destroyed) return;
        written += 65_536;
        response.write("data: x\n".repeat(8192), () => setImmediate(more));
      };
      more();
    });
    const { problem } = await attempt(site(url, { kind: "mcp" }), LOCAL);
    assert.equal(problem, "The answer to initialize is not from an MCP server");
    assert.ok(written < 20 * 1024 * 1024, `${written} bytes`);
  },
);

test("a domain name that expires soon is told once, and is looked up once a day", async (t) => {
  const now = Date.now();
  const cert = certificate("shop.example.co.test", now - DAY, now + 90 * DAY);
  const own = certificate("registry.example", now - DAY, now + 90 * DAY);
  trust(cert.cert);
  trust(own.cert);
  const asked: string[] = [];
  let expires = now + 9.5 * DAY;
  let isDown = false;
  const registry = createSecure(own, (request, response) => {
    asked.push(request.url ?? "");
    if (request.url === "/list")
      return response.end(
        JSON.stringify({ services: [[["test"], [`https://registry.example:${port}/rdap/`]]] }),
      );
    if (isDown) return response.writeHead(500).end();
    // The registry's own part has no date.
    if (request.url === "/rdap/domain/co.test") return response.end('{"events":[]}');
    if (request.url !== "/rdap/domain/example.co.test") return response.writeHead(404).end();
    const eventDate = new Date(expires).toISOString();
    return response.end(JSON.stringify({ events: [{ eventAction: "expiration", eventDate }] }));
  });
  const port: number = await listen(t, registry);
  const web = createSecure(cert, (_, response) => response.end("ok"));
  const url = `https://shop.example.co.test:${await listen(t, web)}/`;
  const registries = `https://registry.example:${port}/list`;
  const { store, checker, add, run, sent } = await start(t, { ...LOCAL, registries });
  t.after(() => (checker.isStopped = true));
  const id = await add("shop", site(url));
  await add("silent", site(url.replace("shop", "silent"), { domainDays: 0 }));
  await add("no list", site("https://shop.example/"));
  checker.run(0);
  await until(() => store.domain("example.co.test"));
  assert.deepEqual(asked, ["/list", "/rdap/domain/co.test", "/rdap/domain/example.co.test"]);
  await run(id);
  assert.equal((await run(id))?.status, "ok");
  const date = new Date(expires).toISOString().slice(0, 10);
  assert.deepEqual(
    sent.map(({ title }) => title),
    [`New error: The domain name example.co.test expires in 9 days, on ${date}`],
  );
  // The next day: an answer that is missing changes nothing, and a later date closes it.
  const tomorrow = async (days = 1) => {
    await store.write(() => store.run("UPDATE domains SET asked = asked - ?", days * 90_000_000));
    asked.length = 0;
    const next = new Checker(store, { ...LOCAL, registries });
    t.after(() => (next.isStopped = true));
    await next.run(0);
    await until(() => store.rows("SELECT 1 FROM domains WHERE asked < ?", now - DAY).length === 0);
  };
  isDown = true;
  await tomorrow();
  await run(id);
  assert.equal(store.issues("open").length, 1);
  assert.equal(sent.length, 1);
  isDown = false;
  expires = now + 400 * DAY;
  await tomorrow();
  await run(id);
  assert.equal(store.issues("open").length, 0);

  // After a long pause, the date that was saved before it says nothing.
  const save = (asked: number) =>
    store.write(() =>
      store.run("UPDATE domains SET asked = ?, expires = ? WHERE expires > 0", asked, now - DAY),
    );
  await save(now - 3 * DAY);
  await run(id);
  assert.equal(store.issues("open").length, 0);
  await save(now);
  await run(id);
  assert.match(String(store.issues("open")[0]?.title), /example\.co\.test expired on/);
  isDown = true; // Neither does it when the first lookup after the pause fails.
  await store.write(() => store.closeWarnings(id, now));
  await tomorrow(3);
  assert.equal(store.domain("example.co.test")?.expires, null);
});

test("the page of a check has a chart of its response time", async (t) => {
  const { store, add } = await start(t);
  const { see } = await browser(t, store);
  await add("shop", site("https://shop.example/"));
  const ping = (state: "ok" | "fail", duration: number, time: number) =>
    store.write(() =>
      store.ping(1, { job: "shop", env: "production", state, duration, isCheck: true }, time),
    );
  await ping("ok", 0.1, 1000);
  await store.flush();
  assert.doesNotMatch(await see("/jobs/1"), /class="chart"/);
  await ping("ok", 0.2, 2000);
  await ping("fail", 10, 3000);
  await ping("ok", 0.4, 4000);
  await store.flush();
  const text = await see("/jobs/1");
  // A failed run is not a response time, so it leaves a gap and doesn't set the scale.
  assert.match(text, /Response time of the last 4 runs\. Typical 200 ms, slowest 400 ms\./);
  assert.match(text, /d="M120\.0 119\.0h0L360\.0 82\.0h0M840\.0 8\.0h0"/);
  assert.equal(text.match(/<path class="fail"/g)?.length, 1);
});
