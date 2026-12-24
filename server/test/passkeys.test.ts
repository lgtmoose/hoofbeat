import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as signWith,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { guesses } from "../src/limits.ts";
import { agentToken } from "../src/mcp.ts";
import { addPerson, addToken, makeLink, removePerson } from "../src/people.ts";
import { browserOf } from "../src/sign-in.ts";
import { Store } from "../src/store.ts";
import { alertKey } from "../src/web.ts";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const ORIGIN = "https://hoof.example";

const cookieOf = (response: Response, name = "hoofbeat") =>
  response.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] as string)
    .find((one) => one.startsWith(`${name}=`) && !one.endsWith("=")) ?? "";

async function start(t: TestContext, { url = ORIGIN, folder = "" } = {}) {
  const path = folder || mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(path);
  if (!store.projects().length) await store.write(() => store.addProject("test"));
  const time = { now: Date.now() };
  const run = async (token: string) => {
    const alerts = new Alerts(store, []);
    const server = serve(store, alerts, token, new URL(url), () => time.now, false, {});
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return (path: string, form?: Record<string, string>, headers: Record<string, string> = {}) =>
      fetch(origin + path, {
        redirect: "manual",
        headers,
        ...(form && { method: "POST", body: new URLSearchParams(form) }),
      });
  };
  t.after(async () => {
    await store.close();
    if (!folder) rmSync(path, { recursive: true });
  });
  const ask = await run("admin");
  const withToken = async (headers = {}) =>
    cookieOf(await ask("/login", { name: "Root", token: "admin" }, headers));
  const enter = async (id: number, headers = {}) => {
    const token = (await makeLink(store, id, "", time.now)).split("=")[1] ?? "";
    return cookieOf(await ask("/login/link", { token }, headers));
  };
  const add = async (name: string) => {
    const given = { name, email: `${name}@example.com`, role: "member" };
    const { id } = await addPerson(store, given, time.now);
    return { id, cookie: await enter(id) };
  };
  const see = async (cookie: string, path = "/account") => {
    const response = await ask(path, undefined, { cookie });
    return [response.status, await response.text()] as const;
  };
  return { store, time, ask, run, withToken, enter, add, see };
}
type Started = Awaited<ReturnType<typeof start>>;

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const text = (data: Buffer) => data.toString("base64url");
const KEYS = {
  "-7": () => generateKeyPairSync("ec", { namedCurve: "P-256" }),
  "-8": () => generateKeyPairSync("ed25519"),
  "-257": () => generateKeyPairSync("rsa", { modulusLength: 2048 }),
};
/** What a test changes in the answer of the device. */
interface Lie {
  type?: string;
  challenge?: string;
  origin?: string;
  client?: object;
  host?: string;
  flags?: number;
  count?: number;
  id?: string;
  signer?: KeyObject;
  user?: string;
  kind?: number;
}

/** A device with one passkey, as a browser would show it to a page. */
function device(kind: keyof typeof KEYS = "-7") {
  const { publicKey, privateKey } = KEYS[kind]();
  const credential = randomBytes(32);
  const id = text(credential);
  const start = (type: string, challenge: string, flags: number, lie: Lie) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(lie.count ?? 0);
    const head = [sha256(lie.host ?? "hoof.example"), Buffer.from([lie.flags ?? flags]), count];
    const said = { type: lie.type ?? type, challenge: lie.challenge ?? challenge };
    const client = { ...said, origin: lie.origin ?? ORIGIN, crossOrigin: false, ...lie.client };
    return { data: Buffer.concat(head), client: Buffer.from(JSON.stringify(client)) };
  };
  let user = "";
  return {
    id,
    create(asked: any, lie: Lie = {}) {
      user = asked.user.id;
      const { data, client } = start("webauthn.create", asked.challenge, 0x45, lie);
      const size = Buffer.from([0, credential.length]);
      // The key comes here once more, in a form that the server doesn't read.
      const whole = Buffer.concat([data, Buffer.alloc(16), size, credential, Buffer.alloc(77)]);
      const response = {
        clientDataJSON: text(client),
        authenticatorData: text(whole),
        publicKey: text(publicKey.export({ format: "der", type: "spki" })),
        publicKeyAlgorithm: lie.kind ?? Number(kind),
      };
      return JSON.stringify({ id: lie.id ?? id, type: "public-key", response });
    },
    get(asked: any, lie: Lie = {}) {
      const { data, client } = start("webauthn.get", asked.challenge, 0x05, lie);
      const signed = Buffer.concat([data, sha256(client)]);
      const signature = signWith(kind === "-8" ? null : "sha256", signed, lie.signer ?? privateKey);
      const response = {
        clientDataJSON: text(client),
        authenticatorData: text(data),
        signature: text(signature),
        userHandle: lie.user ?? user,
      };
      return JSON.stringify({ id: lie.id ?? id, type: "public-key", response });
    },
  };
}
type Device = ReturnType<typeof device>;

const START = { action: "passkey", ask: "1" };
/** Asks for a challenge. The cookie is the one of the challenge. */
async function begin(ask: Started["ask"], path: string, cookie = "") {
  const response = await ask(path, START, { cookie });
  assert.equal(response.status, 200);
  return { asked: (await response.json()) as any, tied: cookieOf(response, "hoofbeat_passkey") };
}
async function add(ask: Started["ask"], cookie: string, own: Device, lie: Lie = {}) {
  const { asked, tied } = await begin(ask, "/account", cookie);
  const form = { action: "passkey", name: "Phone", passkey: own.create(asked, lie) };
  return ask("/account", form, { cookie: `${cookie}; ${tied}` });
}
async function enter(ask: Started["ask"], own: Device, lie: Lie = {}, next = "/errors") {
  const { asked, tied } = await begin(ask, "/login/passkey");
  return ask("/login/passkey", { passkey: own.get(asked, lie), next }, { cookie: tied });
}

test("a person adds a passkey of each kind, signs in with it, and removes it", async (t) => {
  const { store, ask, add: person, see } = await start(t);
  const kim = await person("kim");
  assert.doesNotMatch(await (await ask("/login")).text(), /passkey/, "nobody has one yet");
  for (const kind of ["-7", "-8", "-257"] as const) {
    const own = device(kind);
    const added = await add(ask, kim.cookie, own);
    assert.deepEqual([added.status, added.headers.get("location")], [303, "/account"], kind);
    const done = await enter(ask, own);
    assert.deepEqual([done.status, done.headers.get("location")], [303, "/errors"], kind);
    const [, page] = await see(cookieOf(done));
    assert.match(page, /<h1>kim<\/h1>/);
    assert.match(page, /signed in with a passkey/);
    assert.match(page, /<strong>Phone<\/strong>[^]*last used/);
  }
  const login = await ask("/login");
  const policy = login.headers.get("content-security-policy") ?? "";
  assert.match(policy, /script-src 'self'; connect-src 'self'$/);
  assert.doesNotMatch(policy, /unsafe|script-src [^;]*\*/);
  // It is hidden until the script has found that this browser has passkeys.
  assert.match(await login.text(), /<div hidden>\s*<form[^>]*action="\/login\/passkey"/);
  assert.equal(
    (await ask("/passkey.js")).headers.get("content-type")?.split(";")[0],
    "text/javascript",
  );
  assert.equal((await enter(ask, device())).status, 401);

  const sam = await person("sam");
  const remove = { action: "remove", kind: "passkeys", id: "1" };
  await ask("/account", remove, { cookie: sam.cookie });
  assert.equal(store.rows("SELECT * FROM passkeys").length, 3, "only their own");
  await ask("/account", remove, { cookie: kim.cookie });
  assert.equal(store.rows("SELECT * FROM passkeys").length, 2);
  await ask("/account", { ...remove, kind: "people" }, { cookie: kim.cookie });
  assert.equal(store.rows("SELECT * FROM people").length, 2);
});

test("what a browser is asked says what is needed, and nothing about others", async (t) => {
  const { ask, add: person, withToken } = await start(t);
  const kim = await person("kim");
  const own = device();
  await add(ask, kim.cookie, own);
  const { asked } = await begin(ask, "/account", kim.cookie);
  assert.deepEqual(asked.rp, { id: "hoof.example", name: "Hoofbeat" });
  assert.deepEqual(asked.excludeCredentials, [{ type: "public-key", id: own.id }]);
  assert.equal(asked.attestation, "none");
  const { authenticatorSelection: needs } = asked;
  assert.deepEqual([needs.residentKey, needs.userVerification], ["required", "required"]);
  const { challenge, ...more } = (await begin(ask, "/login/passkey")).asked;
  assert.equal(Buffer.from(challenge, "base64url").length, 32);
  assert.deepEqual(more, { rpId: "hoof.example", userVerification: "required" });
  // The admin token is nobody's own.
  const shared = await ask("/account", START, { cookie: await withToken() });
  assert.equal(shared.status, 303);
  assert.equal((await ask("/account", START)).status, 303);
});

const LIES: Record<string, Lie> = {
  "another type": { type: "payment.get" },
  "the challenge of nobody": { challenge: text(randomBytes(32)) },
  "another site": { origin: "https://evil.example" },
  "the same site without HTTPS": { origin: "http://hoof.example" },
  "a page in a frame": { client: { crossOrigin: true } },
  "a site around it": { client: { topOrigin: "https://evil.example" } },
  "a passkey of another site": { host: "evil.example" },
  "nobody touched it": { flags: 0x44 },
  "nobody proved who it is": { flags: 0x41 },
  "a copy of what can't be copied": { flags: 0x55 },
};

test("a passkey isn't added when anything about it is wrong", async (t) => {
  const { store, ask, add: person } = await start(t);
  const [kim, sam] = [await person("kim"), await person("sam")];
  const more: Record<string, Lie> = {
    "no key in it": { flags: 0x05 },
    "another credential": { id: text(randomBytes(32)) },
    "another kind of key": { kind: -257 },
    "an unknown kind": { kind: -7000 },
  };
  for (const [what, lie] of Object.entries({ ...LIES, ...more }))
    assert.equal((await add(ask, kim.cookie, device(), lie)).status, 400, what);

  const own = device();
  const { asked, tied } = await begin(ask, "/account", kim.cookie);
  const send = async (cookie: string, passkey = own.create(asked), name = "x") =>
    (await ask("/account", { action: "passkey", name, passkey }, { cookie })).status;
  assert.equal(await send(kim.cookie), 400, "not the browser that asked");
  assert.equal(await send(`${sam.cookie}; ${tied}`), 400, "a challenge of somebody else");
  assert.equal(
    await send(`${kim.cookie}; ${tied.replace(/\.\d+\.(\d+)\./, ".9999999999999.$1.")}`),
    400,
  );
  const login = await begin(ask, "/login/passkey");
  assert.equal(
    await send(`${kim.cookie}; ${login.tied}`, own.create({ ...asked, ...login.asked })),
    400,
  );
  for (const nonsense of ["", "null", "{}", '{"response":{}}', "[", '{"response":null}'])
    assert.equal(await send(`${kim.cookie}; ${tied}`, nonsense), 400, nonsense);
  assert.equal(await send(`${kim.cookie}; ${tied}`, undefined, ""), 400, "it needs a name");
  assert.equal(store.rows("SELECT * FROM passkeys").length, 0);

  assert.equal(await send(`${kim.cookie}; ${tied}`), 303);
  assert.equal(await send(`${kim.cookie}; ${tied}`, device().create(asked)), 400, "used before");
  assert.equal((await add(ask, sam.cookie, own)).status, 400, "it belongs to somebody else");
  assert.equal(store.rows("SELECT * FROM passkeys").length, 1);
});

test("a passkey doesn't sign in when anything about it is wrong", async (t) => {
  const { ask, time, store, add: person } = await start(t);
  const [kim, sam] = [await person("kim"), await person("sam")];
  const [own, other] = [device(), device()];
  await add(ask, kim.cookie, own);
  await add(ask, sam.cookie, other);
  const { asked: sams } = await begin(ask, "/account", sam.cookie);
  const more: Record<string, Lie> = {
    "another key": { signer: KEYS["-7"]().privateKey },
    "an unknown credential": { id: device().id },
    "the credential of somebody else": { id: other.id },
    "the name of somebody else": { user: sams.user.id },
    "no name": { user: "" },
  };
  for (const [what, lie] of Object.entries({ ...LIES, ...more })) {
    const refused = await enter(ask, own, lie);
    assert.deepEqual([refused.status, cookieOf(refused)], [401, ""], what);
  }
  const { asked, tied } = await begin(ask, "/login/passkey");
  const send = async (cookie: string, passkey = own.get(asked)) =>
    (await ask("/login/passkey", { passkey }, { cookie })).status;
  assert.equal(await send(""), 401, "not the browser that asked");
  assert.equal(await send((await begin(ask, "/login/passkey")).tied), 401);
  assert.equal(await send(tied, "{}"), 401);
  // Both at once, too.
  const both = await Promise.all([send(tied), send(tied)]);
  assert.deepEqual(
    both.sort((a, b) => a - b),
    [303, 401],
  );
  assert.equal(await send(tied), 401, "used before");

  const late = await begin(ask, "/login/passkey");
  time.now += 5 * MINUTE - 1;
  const passkey = own.get(late.asked);
  assert.equal(await send(late.tied, own.get(late.asked, { flags: 0 })), 401);
  time.now += 1;
  assert.equal(await send(late.tied, passkey), 401, "it took 5 minutes");

  assert.equal((await enter(ask, own)).status, 303);
  const elsewhere = await enter(ask, own, {}, "//evil.example");
  assert.equal(elsewhere.headers.get("location"), "/");
  await removePerson(store, kim.id);
  assert.equal((await enter(ask, own)).status, 401);
  assert.equal(store.rows("SELECT * FROM passkeys").length, 1);
  assert.equal((await enter(ask, other)).status, 303);
});

test("a passkey that counts has to count up, and one that doesn't is fine", async (t) => {
  const { ask, add: person } = await start(t);
  const kim = await person("kim");
  const own = device();
  await add(ask, kim.cookie, own, { count: 3 });
  const count = async (count: number) => (await enter(ask, own, { count })).status;
  const answers = [];
  for (const one of [4, 9, 9, 5, 0, 10]) answers.push(await count(one));
  assert.deepEqual(answers, [303, 303, 401, 401, 401, 303]);
});

test("where passkeys can't work, they aren't offered", async (t) => {
  for (const url of ["http://127.0.0.1:1234", "http://[::1]:1234"]) {
    const { add: person, see } = await start(t, { url });
    const [status, page] = await see((await person("kim")).cookie);
    assert.equal(status, 200);
    assert.doesNotMatch(page, /data-passkey/);
  }
});

test("sessions are seen and ended by whom they belong to", async (t) => {
  const { store, ask, add: person, enter: again, see, withToken } = await start(t);
  const kim = await person("kim");
  const agent = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
  const second = await again(kim.id, { "user-agent": agent });
  const [root, root2] = [await withToken(), await withToken({ "user-agent": agent })];
  const [, page] = await see(kim.cookie);
  assert.match(page, /<strong>Firefox on Linux<\/strong>[^]*kim signed in with a link/);
  assert.equal(page.split("this one").length, 2);
  assert.doesNotMatch(page, /Root/);
  const [, shared] = await see(root);
  assert.equal(shared.split("Root signed in with the admin token").length, 3);
  const stored = JSON.stringify(store.rows("SELECT * FROM sessions"));
  for (const cookie of [kim.cookie, root]) assert.ok(!stored.includes(cookie.slice(9)));

  const end = (cookie: string, id: number) =>
    ask("/account", { action: "remove", kind: "sessions", id: String(id) }, { cookie });
  const ids = store.rows("SELECT id FROM sessions ORDER BY id").map(({ id }) => Number(id));
  assert.equal(ids.length, 4);
  for (const id of ids.slice(0, 2)) await end(root, id);
  for (const id of ids.slice(2)) await end(kim.cookie, id);
  assert.equal(store.rows("SELECT * FROM sessions").length, 4, "only their own");
  await end(kim.cookie, ids[1] ?? 0);
  assert.equal((await see(second))[0], 303);
  assert.equal((await see(kim.cookie))[0], 200);
  await again(kim.id);
  await ask("/account", { action: "end-others" }, { cookie: root });
  assert.deepEqual([(await see(root))[0], (await see(root2))[0]], [200, 303]);
  assert.equal(store.rows("SELECT * FROM sessions WHERE person IS NOT NULL").length, 2);
  await ask("/account", { action: "end-others" }, { cookie: kim.cookie });
  assert.equal(store.rows("SELECT * FROM sessions").length, 2);

  // Signing out ends it on the server, and only when a button was pressed.
  await ask("/logout", undefined, { cookie: root });
  assert.equal((await see(root))[0], 200);
  await ask("/logout", {}, { cookie: root });
  assert.equal((await see(root))[0], 303);

  await removePerson(store, kim.id);
  assert.equal((await see(kim.cookie))[0], 303);
  assert.equal(store.rows("SELECT * FROM sessions").length, 0);
});

test("a session ends after 30 days, or after 14 without a visit, and its row goes", async (t) => {
  const { store, add: person, see, time } = await start(t);
  const [kim, sam] = [await person("kim"), await person("sam")];
  const begun = time.now;
  const used = () =>
    Number(store.rows("SELECT used FROM sessions WHERE person = ?", kim.id)[0]?.["used"]);
  time.now += 4 * MINUTE;
  await see(kim.cookie);
  assert.equal(used(), begun, "it is written once in 5 minutes at most");
  time.now += 2 * MINUTE;
  await see(kim.cookie);
  assert.equal(used(), time.now);
  time.now = begun + 13 * DAY;
  assert.equal((await see(kim.cookie))[0], 200);
  time.now = begun + 14 * DAY;
  assert.equal((await see(sam.cookie))[0], 303);
  await store.prune(0, time.now);
  assert.equal(store.rows("SELECT * FROM sessions").length, 1);
  time.now = begun + 26 * DAY;
  assert.equal((await see(kim.cookie))[0], 200);
  time.now = begun + 30 * DAY - 1;
  assert.equal((await see(kim.cookie))[0], 200);
  time.now += 1;
  assert.equal((await see(kim.cookie))[0], 303);
  await store.prune(0, time.now);
  assert.equal(store.rows("SELECT * FROM sessions").length, 0);
});

test("another admin token ends the sessions of the one before, and no others", async (t) => {
  const { run, add: person, withToken } = await start(t);
  const [kim, root] = [await person("kim"), await withToken()];
  const status = async (ask: Started["ask"], cookie: string) =>
    (await ask("/", undefined, { cookie })).status;
  const same = await run("admin");
  assert.deepEqual([await status(same, root), await status(same, kim.cookie)], [200, 200]);
  const changed = await run("another");
  assert.deepEqual([await status(changed, root), await status(changed, kim.cookie)], [303, 200]);
});

test("a browser gets a short name", () => {
  const names: Record<string, string> = {
    "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0":
      "Edge on Windows",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1":
      "Safari on iOS",
    "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36":
      "Chrome on Android",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1": "Safari on macOS",
    "<script>": "Another browser",
  };
  for (const [agent, name] of Object.entries(names)) assert.equal(browserOf(agent), name);
  assert.equal(browserOf(), "Another browser");
});

test("after 10 wrong tokens or links, an address has to wait", async (t) => {
  const { store, ask, add: person, withToken, time } = await start(t);
  const kim = await person("kim");
  const own = device();
  await add(ask, kim.cookie, own);
  const token = await addToken(store, kim.id, { name: "x", access: "role" }, time.now);
  const root = await withToken();
  // The proxy adds what it saw at the end. What stands before that is made up.
  const from = (address: string, made = "9.9.9.9") => ({
    "x-forwarded-for": `${made}, ${address}`,
  });
  const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
  const mcp = async (secret: string, headers: object) =>
    (await ask("/mcp", {}, { ...bearer(secret), ...headers })).status;
  const api = async (secret: string, headers: object) =>
    (await ask("/api/v1/jobs", undefined, { ...bearer(secret), ...headers })).status;
  const bad = from("203.0.113.5");
  const login = async (token: string, headers: Record<string, string>) =>
    (await ask("/login", { name: "x", token }, headers)).status;

  const wrong = [];
  for (let n = 0; n < 4; n++) wrong.push(await login("wrong", from("203.0.113.5", `1.1.1.${n}`)));
  for (let n = 0; n < 2; n++) wrong.push(await api("wrong", bad), await mcp("wrong", bad));
  wrong.push((await ask("/login/link?token=x", undefined, bad)).status);
  // Asking without a token is no guess.
  assert.equal((await ask("/api/v1/jobs", undefined, bad)).status, 401);
  assert.equal(await login("admin", bad), 303, "9 are allowed");
  assert.equal((await ask("/alerts/1?key=x", undefined, bad)).status, 303);
  assert.deepEqual(wrong, [401, 401, 401, 401, 401, 401, 401, 401, 410]);

  const refused = await ask("/login", { name: "x", token: "admin" }, bad);
  assert.equal(refused.status, 429);
  assert.match(await refused.text(), /Wait 15 minutes/);
  assert.equal((await ask("/login/link", { token: "x" }, bad)).status, 429);
  assert.deepEqual([await api("admin", bad), await api("wrong", bad)], [429, 429]);
  assert.equal(await mcp(agentToken("admin", "read"), bad), 429);
  const keyed = await ask(`/alerts/1?key=${alertKey("admin", 1)}`, undefined, bad);
  assert.match(keyed.headers.get("location") ?? "", /^\/login/);
  // What can't be guessed goes on: sessions, passkeys and tokens of people.
  assert.equal((await ask("/", undefined, { cookie: root, ...bad })).status, 200);
  assert.equal(await api(token, bad), 200);
  assert.notEqual(await mcp(token, bad), 429);
  assert.equal((await ask("/login", undefined, bad)).status, 200);
  const { asked, tied } = await begin(ask, "/login/passkey");
  const passkey = own.get(asked);
  assert.equal((await ask("/login/passkey", { passkey }, { cookie: tied, ...bad })).status, 303);
  // Nobody else has to wait, not even who is named in a made-up header.
  assert.equal(await login("admin", from("203.0.113.6")), 303);
  assert.equal(await login("admin", from("9.9.9.9")), 303);

  time.now += 15 * MINUTE - 1;
  assert.equal(await login("admin", bad), 429);
  time.now += 1;
  assert.equal(await login("wrong", bad), 401);
  assert.equal(await login("admin", bad), 303);
});

test("a network of IPv6 is one address, and without a proxy the header says nothing", async (t) => {
  const { ask } = await start(t);
  const login = async (from: string, token = "wrong", ask_ = ask) =>
    (await ask_("/login", { name: "x", token }, { "x-forwarded-for": from })).status;
  for (let n = 0; n < 10; n++) await login(`2001:db8:1:2:${n}::1`);
  assert.equal(await login("2001:db8:1:2:ffff::9", "admin"), 429);
  assert.equal(await login("2001:db8:1:3::1", "admin"), 303);
  for (let n = 0; n < 5; n++) {
    await login(`2001:db8:5::${n}`);
    await login(`2001:db8:5:0:a:b:c:${n}`);
  }
  assert.equal(await login("2001:db8:5::9", "admin"), 429, "zeros can be left out");
  // No address at all: the one of the connection counts.
  for (let n = 0; n < 10; n++) await login(`nonsense${n}`);
  assert.equal(await login("more", "admin"), 429);

  const plain = await start(t, { url: "http://hoof.example" });
  for (let n = 0; n < 10; n++) await login(`203.0.113.${n}`, "wrong", plain.ask);
  assert.equal(await login("203.0.113.99", "admin", plain.ask), 429);
});

test("many addresses can't fill the memory", () => {
  const { isOver, check } = guesses(new URL("http://hoof.example"), () => 1);
  const from = (n: number) =>
    ({
      socket: { remoteAddress: `10.${n >> 16}.${(n >> 8) & 255}.${n & 255}` },
      headers: {},
    }) as unknown as IncomingMessage;
  for (let n = 0; n < 10_001; n++) for (let times = 0; times < 10; times++) check(from(n), false);
  assert.deepEqual(
    [0, 1, 10_000].map((n) => isOver(from(n))),
    [false, true, true],
  );
  assert.equal(check(from(1), "right"), undefined);
  assert.equal(check(from(0), "right"), "right");
});

test("browsers are told to use HTTPS only where there is HTTPS", async (t) => {
  const { ask } = await start(t);
  for (const path of ["/login", "/", "/status"])
    assert.equal(
      (await ask(path)).headers.get("strict-transport-security"),
      "max-age=31536000",
      path,
    );
  // On another port, the same name may have other sites without HTTPS.
  for (const url of ["http://hoof.example", "https://hoof.example:8443"]) {
    const other = await start(t, { url });
    assert.equal((await other.ask("/login")).headers.get("strict-transport-security"), null);
  }
});

test("people, tokens and links stay when the version before this one is updated", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const now = Date.now();
  let store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const { id } = await addPerson(
    store,
    { name: "kim", email: "kim@example.com", role: "member" },
    now,
  );
  const token = await addToken(store, id, { name: "x", access: "role" }, now);
  const link = (await makeLink(store, id, "", now)).split("=")[1] ?? "";
  await store.close();
  const old = new DatabaseSync(join(folder, "state.db"));
  const version = Number(old.prepare("PRAGMA user_version").get()?.["user_version"]);
  old.exec(`DROP TABLE sessions; DROP TABLE passkeys; DELETE FROM meta WHERE name = 'sessions';
    PRAGMA user_version = ${version - 1}`);
  const read = () =>
    ["people", "tokens", "links"].map((name) => old.prepare(`SELECT * FROM ${name}`).all());
  const before = read();
  assert.deepEqual(
    before.map(({ length }) => length),
    [1, 1, 1],
  );
  old.close();

  store = await Store.open(folder);
  const names = ["people", "tokens", "links"];
  assert.deepEqual(
    names.map((name) => store.rows(`SELECT * FROM ${name}`)),
    before,
  );
  await store.close();
  const { ask, see } = await start(t, { folder });
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await ask("/api/v1/jobs", undefined, headers)).status, 200);
  const done = await ask("/login/link", { token: link });
  const cookie = cookieOf(done);
  assert.equal((await see(cookie))[0], 200);
  assert.equal((await add(ask, cookie, device())).status, 303);
});

test("what was right once is no guess", async (t) => {
  const { store, ask, add: person, withToken, time } = await start(t);
  const kim = await person("kim");
  const old = await addToken(store, kim.id, { name: "x", access: "role" }, time.now);
  await removePerson(store, kim.id);
  const root = await withToken();
  const authorization = `Bearer ${old}`;
  for (let n = 0; n < 6; n++) {
    assert.equal((await ask("/api/v1/jobs", undefined, { authorization })).status, 401);
    assert.equal((await ask("/mcp", {}, { authorization })).status, 401);
    await ask(`/alerts/1?key=${alertKey("before", 1)}`, undefined, { cookie: root });
    await ask(`/alerts/1?key=${alertKey("before", 1)}`, undefined, { cookie: root });
  }
  assert.equal((await ask("/login", { name: "x", token: "admin" })).status, 303);
});

test("a link that was used up signs in, whatever is guessed at the same time", async (t) => {
  const { store, ask, add: person, time } = await start(t);
  const { id } = await person("kim");
  for (let n = 0; n < 9; n++) await ask("/login", { name: "x", token: "wrong" });
  const token = (await makeLink(store, id, "", time.now)).split("=")[1] ?? "";
  const write = store.write.bind(store);
  store.write = async (work) => {
    store.write = write;
    await ask("/login", { name: "x", token: "wrong" });
    return write(work);
  };
  assert.equal((await ask("/login/link", { token })).status, 303);
  assert.equal((await ask("/login", { name: "x", token: "admin" })).status, 429);
});

test("the admin token signs in when nothing can be stored", async (t) => {
  const { store, ask, add: person, withToken, see, time } = await start(t);
  const { id } = await person("kim");
  const token = (await makeLink(store, id, "", time.now)).split("=")[1] ?? "";
  t.mock.method(console, "error", () => {});
  const { mock } = t.mock.method(store, "write", () => Promise.reject(new Error("disk is full")));
  const cookie = await withToken();
  assert.equal((await see(cookie, "/"))[0], 200);
  assert.match((await see(cookie))[1], /Root/);
  assert.equal((await see("hoofbeat=" + "x".repeat(43), "/"))[0], 303);
  assert.equal((await ask("/login/link", { token })).status, 500, "a person has to wait");
  await ask("/logout", {}, { cookie });
  assert.equal((await see(cookie, "/"))[0], 303);
  mock.restore();
});
