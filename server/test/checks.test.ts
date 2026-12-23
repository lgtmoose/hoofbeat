import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import type { Resolver } from "node:dns/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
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
  type Site,
} from "../src/checks.ts";
import { problems } from "../src/health.ts";
import { serve } from "../src/http.ts";
import { Store } from "../src/store.ts";

const DAY = 86_400_000;
const HOUR = 3_600_000;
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
  t.after(async () => {
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const checker = new Checker(store, options);
  const add = (name: string, one: Site, config = {}) =>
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
  const nonsense = createRaw((socket) =>
    socket.on("error", () => undefined).end("SSH-2.0\r\n\r\n"),
  );
  const raw = await listen(t, nonsense);
  const closed = createRaw();
  const gone = await listen(t, closed);
  closed.close();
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

test("a clock that was ahead stops no check and no job", async (t) => {
  const { store, add } = await start(t);
  const now = Date.now();
  const id = await add("shop", site("http://shop.example/"));
  const ahead = now + 3 * 365 * DAY;
  const config = { schedule: "every 1 hour" };
  await store.write(() => {
    store.tick(now);
    store.tick(ahead);
    store.ping(1, { job: "shop", env: "production", state: "ok", isCheck: true }, ahead);
    store.ping(1, { job: "nightly", env: "production", state: "ok", config }, ahead);
  });
  assert.equal(store.dueChecks(now + DAY).jobs.length, 0);
  await store.write(() => store.tick(now + 1000));
  assert.equal(store.dueChecks(now + 1000).jobs[0]?.id, id);
  const nightly = () => store.jobs().find(({ name }) => name === "nightly")?.state;
  assert.equal(nightly()?.due, now + 1000 + HOUR);
  await store.write(() => {
    for (let later = now; later < now + 1.2 * HOUR; later += 30_000) store.tick(later + 2000);
  });
  assert.equal(nightly()?.status, "late");

  // Right after its own ping, a check just before its slot waits for the next one.
  const slot = Math.ceil(now / DAY) * DAY + 9 * HOUR;
  const daily = { schedule: "0 9 * * *" };
  await add("daily", site("http://shop.example/"), daily);
  await store.write(() => {
    store.tick(slot - 30_000);
    store.ping(1, { job: "daily", env: "production", state: "ok", isCheck: true }, slot - 30_000);
    store.tick(slot - 30_001);
  });
  const { due } = store.jobs().find(({ name }) => name === "daily")?.state ?? {};
  assert.equal(due, slot + DAY);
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
  assert.match(await see("/jobs/1"), /https:\/\/shop\.example\/.*\s*<a href="\/checks\/1"/);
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
  assert.equal(store.dueChecks(Date.now() + DAY).jobs.length, 1);

  await store.write(() => store.ping(1, { job: "nightly", env: "production", state: "ok" }, 1));
  assert.match(await see("/checks/2"), /Not found/);
  await post("/jobs/1", { action: "delete" }, cookie);
  assert.equal(store.job(1), undefined);
});
