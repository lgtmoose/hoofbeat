import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import {
  Agent,
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestListener,
} from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { Alerts } from "../src/alerts.ts";
import { safeFetch } from "../src/checks.ts";
import { serve } from "../src/http.ts";
import { Relay, remembering } from "../src/relay.ts";
import { Store } from "../src/store.ts";

const DSN = "https://abc123@o1.ingest.sentry.example/base/42";

interface Got {
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** Hoofbeat, and a stand-in for Sentry. The stand-in is at a private address and without HTTPS, so
 * only the way there is another one, unless `isReal`. */
async function start(
  t: TestContext,
  answer: RequestListener = (_, response) => response.end("{}"),
  isReal = false,
) {
  const listen = async (handle: RequestListener) => {
    const server = createServer(handle).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    t.after(() => (server.closeAllConnections(), server.close()));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const got: Got[] = [];
  const sentry = await listen((request, response) => {
    const all: Buffer[] = [];
    request.on("data", (part: Buffer) => all.push(part));
    request.on("end", () => {
      got.push({ url: request.url, headers: request.headers, body: Buffer.concat(all) });
      answer(request, response);
    });
  });
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(join(folder, "default"));
  await store.write(() => store.addProject("shop"));
  const url = new URL("https://hoof.example");
  const send = safeFetch(true);
  const relay = isReal
    ? undefined
    : new Relay(store, url, false, (to, init) =>
        send(to.replace(/^https:\/\/[^/]+/, sentry), init),
      );
  const server = serve(
    store,
    new Alerts(store, []),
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
    server.closeAllConnections();
    server.close();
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
    return [response.status, (await response.json()) as any] as const;
  };
  const point = async (sentryDsn: string | null) => {
    const [status, said] = await api("PUT", "/projects/1", { sentryDsn });
    assert.equal(status, 200, JSON.stringify(said));
  };
  const post = (body: Buffer | string, headers: Record<string, string> = {}, query = "") =>
    fetch(`${origin}/api/1/envelope/${query}`, { method: "POST", headers, body });
  const counts = async () => (await api("GET", "/projects"))[1].projects[0].relayed;
  /** What became of the copies, once `all` of them are done. */
  const after = async (all: number) => {
    for (let tries = 0; tries < 300; tries++) {
      const now = await counts();
      if (now.passed + now.failed + now.dropped >= all) return now;
      await sleep(10);
    }
    throw new Error("The copies didn't arrive.");
  };
  return { store, got, origin, key, api, point, post, counts, after };
}

const envelope = (
  key: string,
  type = "event",
  payload: object = { message: "to jane@example.com" },
) =>
  [
    { event_id: "e1", dsn: `https://${key}@hoof.example/1`, trace: { public_key: key } },
    { type },
    payload,
  ]
    .map((one) => JSON.stringify(one))
    .join("\n");

test("Sentry gets each envelope as it was sent, with its own DSN and from the same sender", async (t) => {
  const { store, got, key, point, post, after, origin } = await start(t);
  await post(envelope(key));
  await point(DSN);
  const replay = Buffer.concat([
    Buffer.from(
      `${envelope(key, "transaction", { spans: [] })}\n{"type":"replay_recording","length":4}\n`,
    ),
    Buffer.from([0, 255, 10, 200]),
    Buffer.from("\n"),
  ]);
  const answer = await post(gzipSync(replay), {
    "content-encoding": "gzip",
    "x-sentry-auth": `Sentry sentry_key=${key}, sentry_version=7, sentry_client=sentry.python/2.1`,
    "user-agent": "Firefox",
    "x-forwarded-for": "203.0.113.9",
    origin: "https://shop.example",
    cookie: "secret",
  });
  const { ignored } = (await answer.json()) as { ignored: string[] };
  assert.deepEqual(ignored, ["transaction", "replay_recording"]);
  await after(1);
  const [{ url, headers, body } = {} as Got] = got;
  assert.equal(got.length, 1, "nothing was sent before it was turned on");
  assert.equal(url, "/base/api/42/envelope/");
  assert.equal(
    headers["x-sentry-auth"],
    "Sentry sentry_version=7, sentry_key=abc123, sentry_client=sentry.python/2.1",
  );
  assert.equal(headers["x-forwarded-for"], "203.0.113.9");
  assert.equal(headers["user-agent"], "Firefox");
  assert.equal(headers.origin, "https://shop.example");
  assert.equal(headers.cookie, undefined);
  assert.equal(headers["content-encoding"], undefined);
  assert.deepEqual(JSON.parse(body.subarray(0, body.indexOf(10)).toString()), {
    event_id: "e1",
    dsn: DSN,
    trace: { public_key: "abc123" },
  });
  assert.deepEqual(body.subarray(body.indexOf(10)), replay.subarray(replay.indexOf(10)));

  // As browsers do it, without a proxy.
  await post(envelope(key), {}, `?sentry_key=${key}&sentry_client=sentry.javascript.react%2F9.1`);
  assert.deepEqual(await after(2), { passed: 2, failed: 0, dropped: 0 });
  assert.match(String(got[1]?.headers["x-sentry-auth"]), /sentry\.javascript\.react\/9\.1$/);
  assert.equal(got[1]?.headers["x-forwarded-for"], "127.0.0.1");
  // A trace that began in an app with another key keeps that one.
  await post(envelope(key).replace(`"public_key":"${key}"`, '"public_key":"other"'));
  await after(3);
  assert.match(String(got[2]?.body), /"public_key":"other"/);
  assert.match(String(got[1]?.body), /jane@example\.com/, "personal data is still in the copy");
  assert.equal(store.issues("open").length, 1);

  // Not what comes in with a wrong key, or in other ways.
  assert.equal((await post(envelope("wrong"))).status, 401);
  await fetch(`${origin}/p/${key}/job`);
  await point(null);
  await post(envelope(key));
  await sleep(50);
  assert.equal(got.length, 3);
});

test("a copy goes to Sentry also when Hoofbeat can't store the envelope", async (t) => {
  const { store, got, key, point, post, after } = await start(t);
  await point(DSN);
  t.mock.method(store, "addEvents", () => {
    throw new Error("disk full");
  });
  t.mock.method(console, "error", () => undefined);
  assert.equal((await post(envelope(key))).status, 500);
  assert.equal((await post(`${envelope(key)}\n{"type":"event","length":99}\n`)).status, 400);
  await after(2);
  assert.equal(got.length, 2);
});

test("a slow Sentry holds nothing up, and copies are dropped when too many wait", async (t) => {
  const { store, got, key, api, point, post, after, counts } = await start(t, () => undefined);
  await point(DSN);
  // It can't be packed any smaller.
  const large = (from: string) =>
    Buffer.concat([
      Buffer.from(`${envelope(from, "other")}\n{"type":"attachment","length":19000000}\n`),
      randomBytes(19_000_000),
    ]);
  for (const body of [large(key), large(key)]) assert.equal((await post(body)).status, 200);
  assert.deepEqual((await after(1)).dropped, 1, "too many bytes");
  const all = await Promise.all(Array.from({ length: 105 }, () => post(envelope(key))));
  assert.ok(all.every(({ status }) => status === 200));
  const { passed, failed, dropped, reason } = await after(7);
  assert.deepEqual([passed, failed, dropped], [0, 0, 7]);
  assert.equal(reason, "Too many were on their way");
  for (let tries = 0; got.length < 100 && tries < 300; tries++) await sleep(10);
  assert.equal(got.length, 100);
  assert.equal(store.issues("open")[0]?.count, 105);
  // Another project has its own places.
  await api("POST", "/projects", { name: "blog", sentryDsn: DSN });
  await post(large(store.projects()[1]?.keys[0]?.key as string));
  for (let tries = 0; got.length < 101 && tries < 300; tries++) await sleep(10);
  assert.equal(got.length, 101);
  // Those on their way belong to the DSN that they had.
  await point(DSN.replace("42", "43"));
  assert.deepEqual(await counts(), { passed: 0, failed: 0, dropped: 0 });
});

test("a refusal is counted, and after a 429 only the same kind waits", async (t) => {
  let status = 403;
  const { got, key, point, post, after } = await start(t, (_, response) =>
    response.writeHead(status, status === 429 ? { "retry-after": "60" } : {}).end(),
  );
  await point(DSN);
  await post(envelope(key));
  const { at, ...first } = await after(1);
  assert.deepEqual(first, { passed: 0, failed: 1, dropped: 0, reason: "Sentry answered 403" });
  assert.ok(Date.now() - at < 5000);
  status = 429;
  await post(envelope(key, "transaction"));
  assert.equal((await after(2)).reason, "Sentry answered 429");
  status = 200;
  await post(envelope(key, "transaction"));
  assert.equal((await after(3)).reason, "Sentry asked to wait");
  await post(envelope(key));
  await post(envelope(key, "replay_event"));
  await post(envelope(key, "session", {}));
  await post(envelope(key, "check_in", { monitor_slug: "a", status: "ok" }));
  assert.equal((await after(7)).passed, 4, "nothing else waits");
  assert.equal(got.length, 6);

  // Sessions count as a type too.
  status = 429;
  await post(`${envelope(key)}\n{"type":"session"}\n{}`);
  await after(8);
  status = 200;
  await post(envelope(key));
  assert.equal((await after(9)).passed, 5);
});

test("a copy is sent again when an open connection was closed just before", async (t) => {
  let asked = 0;
  const server = createServer((request, response) => {
    // Each connection answers once, and is closed when it is used again.
    const { socket } = request as { socket: { wasUsed?: boolean } & typeof request.socket };
    asked++;
    if (socket.wasUsed) return void socket.destroy();
    socket.wasUsed = true;
    request.resume().on("end", () => response.end("{}"));
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  const send = safeFetch(true, undefined, new Agent({ keepAlive: true }));
  const post = () =>
    send(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
      method: "POST",
      headers: {},
      body: "a",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
  assert.equal((await post()).status, 200);
  await sleep(20);
  assert.equal((await post()).status, 200);
  assert.equal(asked, 3);
});

test("the sender's address is known also when it left before the envelope was stored", async (t) => {
  const { store, got, key, origin, point, after } = await start(t);
  await point(DSN);
  const write = store.write.bind(store);
  const { promise, resolve } = Promise.withResolvers<void>();
  const held = t.mock.method(store, "write", async (work: () => unknown) => {
    await promise;
    return write(work);
  });
  const body = envelope(key);
  const socket = connect(Number(new URL(origin).port), "127.0.0.1");
  socket.write(
    `POST /api/1/envelope/ HTTP/1.1\r\nHost: a\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
  );
  for (let tries = 0; held.mock.callCount() < 2 && tries < 300; tries++) await sleep(10);
  socket.destroy();
  await sleep(50);
  resolve();
  await after(1);
  assert.equal(got[0]?.headers["x-forwarded-for"], "127.0.0.1");
});

test("what is refused before it is unpacked is counted, if its key is known", async (t) => {
  const { got, key, point, post, counts } = await start(t);
  await post("nonsense", { "content-encoding": "gzip" }, `?sentry_key=${key}`);
  await point(DSN);
  const broken = await post("nonsense", { "content-encoding": "gzip" }, `?sentry_key=${key}`);
  assert.equal(broken.status, 400);
  const { at, ...now } = await counts();
  assert.deepEqual(now, { passed: 0, failed: 0, dropped: 1, reason: "Can't decompress" });
  assert.ok(at);
  const bomb = gzipSync(Buffer.alloc(21 * 1024 * 1024));
  assert.equal(
    (await post(bomb, { "content-encoding": "gzip" }, `?sentry_key=${key}`)).status,
    413,
  );
  assert.equal((await counts()).dropped, 2);
  assert.equal(got.length, 0);
});

test("a large copy is packed, and a pause that is over makes room for others", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const sent: { headers: Record<string, string>; body: string | Buffer }[] = [];
  let wait = "";
  const store = {
    rows: (sql: string) => (sql.includes("sentry") ? [{ sentry: DSN }] : []),
  } as unknown as Store;
  const relay = new Relay(store, new URL("https://hoof.example"), false, async (_, init) => {
    sent.push(init);
    return new Response(null, wait ? { status: 429, headers: { "retry-after": wait } } : {});
  });
  const request = { headers: {}, url: "/" } as IncomingMessage;
  const pass = (types: string, body = "{}\n") =>
    relay.pass(1, types, request, undefined, Buffer.from(body));

  // 16 MB that came as a few KB also leaves as a few.
  const rest = "a".repeat(16_000_000);
  await pass("other", `{"dsn":"x"}\n${rest}`);
  assert.equal(sent[0]?.headers["content-encoding"], "gzip");
  assert.ok(Number(sent[0]?.body.length) < 100_000);
  assert.equal(
    gunzipSync(sent[0]?.body ?? "").toString(),
    `${JSON.stringify({ dsn: DSN })}\n${rest}`,
  );
  await pass("small");
  assert.equal(sent[1]?.headers["content-encoding"], undefined);

  wait = "3000";
  await pass("replay");
  wait = "1";
  for (let made = 0; made < 99; made++) await pass(`made-up-${made}`);
  t.mock.timers.tick(2000);
  await pass("one-more");
  const before = sent.length;
  await pass("replay");
  assert.equal(sent.length, before, "it still waits");
});

test("a private host can also have a name that only the system knows", async (t) => {
  t.mock.method(dns, "lookup", () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]));
  syncBuiltinESMExports();
  t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()));
  const dsn = "https://abc@sentry.invalid:1/1";
  const store = {
    rows: (sql: string) => (sql.includes("sentry") ? [{ sentry: dsn }] : []),
  } as unknown as Store;
  const relay = new Relay(store, new URL("https://hoof.example"), true);
  const request = { headers: {}, url: "/" } as IncomingMessage;
  await relay.pass(1, "event", request, undefined, Buffer.from("{}\n"));
  assert.equal(relay.counts(1, dsn)?.reason, "The connection was refused");
});

test("a name is looked up once in 30 seconds, and again after it failed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let [asked, fails] = [0, true];
  const lookup = remembering(() => {
    asked++;
    return fails ? Promise.reject(new Error("no")) : Promise.resolve(["127.0.0.1"]);
  });
  await assert.rejects(lookup("a.example"));
  fails = false;
  await Promise.all([lookup("a.example"), lookup("a.example")]);
  t.mock.timers.tick(29_000);
  assert.deepEqual(await lookup("a.example"), ["127.0.0.1"]);
  assert.equal(asked, 2);
  t.mock.timers.tick(2000);
  await lookup("a.example");
  assert.equal(asked, 3);
  const init = {
    method: "POST" as const,
    headers: {},
    body: "",
    redirect: "manual" as const,
    signal: AbortSignal.timeout(5000),
  };
  await assert.rejects(safeFetch(false, lookup)("https://a.example/", init), /private address/);
});

test("only a public DSN of another server is taken, and copies never go in circles", async (t) => {
  const { store, got, key, api, point, post, after, counts } = await start(t);
  for (const [dsn, why] of [
    ["http://abc@sentry.example/1", /looks like/],
    ["https://sentry.example/1", /looks like/],
    ["https://abc@sentry.example/shop", /looks like/],
    ["nonsense", /looks like/],
    ["https://abc@127.0.0.1/1", /public/],
    ["https://abc@2130706433/1", /public/],
    ["https://abc@[::1]/1", /public/],
    ["https://abc@localhost/1", /public/],
    ["https://abc@hoof.example/1", /own/],
    [`https://abc@sentry.example/${"1".repeat(500)}`, /500 characters/],
  ] as const) {
    const [status, { error }] = await api("PUT", "/projects/1", { sentryDsn: dsn });
    assert.equal(status, 400, dsn);
    assert.match(error, why, dsn);
  }
  assert.equal(await counts(), null);
  const own = new Relay(store, new URL("https://hoof.example"), true);
  for (const dsn of ["https://abc@sentry/1", "https://abc@10.0.0.1:9000/1"])
    assert.equal(own.check(dsn), dsn, "with HOOFBEAT_CHECK_PRIVATE=true");
  assert.throws(() => own.check("https://abc@169.254.169.254/1"), /public/);
  await point("https://abc:oldsecret@sentry.example/1");
  assert.equal(store.projects()[0]?.sentryDsn, "https://abc@sentry.example/1");
  assert.equal(store.projects()[0]?.name, "shop");

  // As it comes from another Hoofbeat, or from this one under another name.
  await post(envelope(key));
  await after(1);
  assert.equal(got[0]?.headers["hoofbeat-relay"], "1");
  await post(envelope(key), { "hoofbeat-relay": "1" });
  await sleep(50);
  assert.equal(got.length, 1);
  assert.deepEqual(
    store.activity(9).map(({ what }) => what),
    ["changed where copies go in Sentry of the project shop"],
  );
});

test("a name that leads to a private address gets nothing", async (t) => {
  const { point, post, key, after, store } = await start(t, undefined, true);
  await point("https://abc@sentry.invalid/1");
  await post(envelope(key));
  assert.match((await after(1)).reason, /^(The name sentry\.invalid was not found|Looking up)/);
  // A row that didn't go through the form.
  await store.write(() => store.run("UPDATE projects SET sentry = 'https://abc@127.0.0.1:1/1'"));
  await post(envelope(key));
  assert.match((await after(1)).reason, /private address/);
});

test("an admin sets it on the Projects page", async (t) => {
  const { store, origin } = await start(t);
  const signIn = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Root", token: "admin" }),
  });
  const cookie = String(signIn.headers.get("set-cookie")).split(";")[0] as string;
  const save = async (sentryDsn: string) => {
    const form = new URLSearchParams({ action: "relay", id: "1", sentryDsn });
    const init = { method: "POST", headers: { cookie }, body: form };
    return (await fetch(`${origin}/projects`, init)).text();
  };
  assert.match(await save(DSN), /0 passed on, 0 failed, 0\s+dropped/);
  assert.equal(store.projects()[0]?.sentryDsn, DSN);
  assert.match(await save("https://abc@localhost/1"), /must be public/);
  assert.match(await save(""), /Copies to Sentry: off/);
  assert.equal(store.projects()[0]?.sentryDsn, null);
});
