import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join as join_ } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts, channelsFrom } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import { addToken, waysFrom, type Role, type Ways } from "../src/people.ts";
import { Store } from "../src/store.ts";
import { alertKey } from "../src/web.ts";

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const URL_ = "https://hoof.example";

const listen = async (t: TestContext, server: Server) => {
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  return (server.address() as AddressInfo).port;
};
const cookieOf = (response: Response, name = "hoofbeat") =>
  response.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] as string)
    .find((one) => one.startsWith(`${name}=`) && !one.endsWith("=")) ?? "";

async function start(t: TestContext, more: Ways = {}) {
  const folder = mkdtempSync(join_(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const alerts = new Alerts(store, []);
  const time = { now: Date.now() };
  const mails: { to: string; subject: string; text: string }[] = [];
  const ways = { mail: async (mail: (typeof mails)[0]) => mails.push(mail), ...more };
  const server = serve(store, alerts, "admin", new URL(URL_), () => time.now, false, ways);
  const port = await listen(t, server);
  const origin = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const ask = (path: string, form?: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      redirect: "manual",
      headers,
      ...(form && { method: "POST", body: new URLSearchParams(form) }),
    });
  const admin = cookieOf(await ask("/login", { name: "Root", token: "admin" }));
  /** Adds somebody and signs them in with the link in their invitation. */
  const invite = async (name: string, role: Role) => {
    const form = { action: "add", name, email: `${name}@example.com`, role };
    await ask("/people", form, { cookie: admin });
    const token = secretIn(mails.at(-1)?.text);
    const cookie = cookieOf(await ask("/login/link", { token }));
    const id = Number(store.rows("SELECT id FROM people WHERE name = ?", name)[0]?.["id"]);
    return {
      id,
      cookie,
      see: async (path: string) => {
        const response = await ask(path, undefined, { cookie });
        return [response.status, await response.text()] as const;
      },
      act: async (path: string, sent: Record<string, string>) =>
        (await ask(path, sent, { cookie })).status,
    };
  };
  const api = async (token: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return [response.status, (await response.json()) as any] as const;
  };
  const mcp = async (token: string, method: string, params: object = {}) => {
    const response = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return [response.status, (await response.json()) as any] as const;
  };
  const ping = async (job: string, state: "ok" | "fail") => {
    await store.write(() => store.ping(1, { job, env: "production", state }, time.now));
    await store.write(() => alerts.group(time.now));
    await store.flush();
  };
  return {
    store,
    alerts,
    time,
    mails,
    origin,
    port,
    ask,
    admin,
    join: invite,
    api,
    mcp,
    ping,
    folder,
  };
}

const secretIn = (text = "") => /\/login\/link\?token=([\w-]{43})\s/.exec(text)?.[1] ?? "none";
/** Mails go out after the answer. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test("with nobody added, the sign-in page only asks for the admin token", async (t) => {
  const { ask, join } = await start(t, { github: { id: "x", secret: "y" } });
  const before = await (await ask("/login")).text();
  assert.doesNotMatch(before, /GitHub|Mail me|<details>/);
  await join("kim", "reader");
  assert.match(await (await ask("/login")).text(), /GitHub[^]*Mail me[^]*<details>[^]*Admin token/);
});

test("a reader sees everything and changes nothing, on every page", async (t) => {
  const { join, ping, ask, store, alerts, time } = await start(t);
  const { see, act, cookie } = await join("kim", "reader");
  await ping("a", "fail");
  const error = { time: time.now, kind: "error" as const, message: "x" };
  await store.write(() => store.addEvents(1, [error]));
  const site = { url: "https://a.example/", timeout: 10, certificateDays: 14 };
  const check = { job: "site", env: "production", state: "ok" as const };
  await store.write(() => store.addCheck(1, check, site, time.now));
  await store.flush();
  const paths = ["/", "/jobs/1", "/jobs/2", "/alerts", "/alerts/1", "/errors", "/errors/1"];
  paths.push("/events", "/events/1", "/checks", "/projects", "/endpoints", "/speed", "/metrics");
  for (const path of paths) {
    const [status, text] = await see(path);
    assert.equal(status, 200, path);
    // Only searching is left.
    const [, main = ""] = text.split("<main");
    const buttons = main.split("<button").length - 1;
    assert.equal(buttons, path === "/events" ? 1 : 0, path);
    assert.doesNotMatch(text, /href="\/people"|Show the tokens/);
    assert.ok(!text.includes(agentToken("admin", "setup")), path);
  }
  for (const path of [...paths, "/jobs/99", "/checks/2", "/people"])
    for (const action of ["", "pause", "add", "delete"])
      assert.equal(await act(path, { action, status: "fixed", hours: "0" }), 403, path);
  assert.match((await see("/endpoints"))[1], /Bearer%20&lt;project key&gt;/);
  assert.match((await see("/metrics"))[1], /Bearer%20&lt;project key&gt;/);
  assert.match((await see("/speed"))[1], /dsn: "https:\/\/&lt;project key&gt;@/);
  assert.equal((await see("/people"))[0], 403);
  assert.equal((await ask("/checks/2", undefined, { cookie })).headers.get("location"), "/jobs/2");
  assert.equal(store.job(1)?.state.status, "failing");
  assert.equal(store.issue(1)?.status, "open");
  assert.equal(alerts.get(1)?.acked, null);
  assert.equal(store.projects().length, 1);
});

test("a member changes everything but people, projects and keys, and deletes nothing", async (t) => {
  const { join, ping, store, alerts } = await start(t);
  const { see, act } = await join("kim", "member");
  await ping("a", "fail");
  assert.equal(await act("/alerts/1", { hours: "0", by: "Root" }), 303);
  assert.equal(alerts.get(1)?.acked_by, "kim", "the name is that of the account");
  assert.equal(await act("/jobs/1", { action: "pause", by: "Root" }), 303);
  assert.match(store.job(1)?.state.reason ?? "", /^Paused by kim/);
  assert.equal(await act("/checks", { url: "https://a.example", name: "" }), 303);
  const [, text] = await see("/jobs/1");
  assert.ok(text.includes("Resume") && !text.includes("Delete"));
  assert.equal(await act("/jobs/1", { action: "delete" }), 403);
  assert.ok(store.job(1));
  const { key } = store.projects()[0]?.keys[0] ?? { key: "" };
  for (const action of ["add", "rename", "add-key", "delete-key", "delete"])
    assert.equal(await act("/projects", { action, id: "1", name: "test", key }), 403);
  assert.equal(store.projects()[0]?.keys.length, 1);
  assert.equal(await act("/people", { action: "role", id: "1", role: "admin" }), 403);
  assert.equal(store.rows("SELECT role FROM people")[0]?.["role"], "member");
});

test("a changed role counts at the next request, and so does a removal", async (t) => {
  const { join, ping, ask, admin, api, mcp, store, time } = await start(t);
  const kim = await join("kim", "member");
  await ping("a", "ok");
  const token = await addToken(store, kim.id, { name: "x", access: "role" }, time.now);
  const setup = { name: "set_job", arguments: { name: "b", by: "Root" } };
  const all = async () => [
    await kim.act("/jobs/1", { action: "resume" }),
    (await api(token, "POST", "/jobs/1/pause"))[0],
    (await api(token, "GET", "/jobs"))[0],
    Boolean((await mcp(token, "tools/call", setup))[1].result),
  ];
  assert.deepEqual(await all(), [303, 200, 200, true]);
  const change = (form: object) =>
    ask("/people", { id: String(kim.id), ...form }, { cookie: admin });
  await change({ action: "role", role: "reader" });
  assert.deepEqual(await all(), [403, 403, 200, false]);
  assert.equal((await change({ action: "role", role: "owner" })).status, 400);
  await change({ action: "role", role: "admin" });
  assert.equal((await api(token, "DELETE", "/jobs/1"))[0], 200);
  await change({ action: "role", role: "member" });
  assert.equal((await api(token, "DELETE", "/jobs/2"))[0], 403);

  await change({ action: "remove" });
  assert.deepEqual((await all()).slice(0, 3), [303, 401, 401]);
  assert.equal((await mcp(token, "tools/list"))[0], 401);
  const again = await join("kim", "admin");
  assert.notEqual(again.id, kim.id, "an old cookie must not open the new account");
  assert.equal((await kim.see("/people"))[0], 303);
  assert.equal((await change({ action: "role", role: "admin" })).status, 400);
});

test("the last admin can go, because the admin token always signs in", async (t) => {
  const { join, ask } = await start(t);
  const kim = await join("kim", "admin");
  assert.equal(await kim.act("/people", { action: "remove", id: String(kim.id) }), 303);
  assert.equal((await kim.see("/"))[0], 303);
  const cookie = cookieOf(await ask("/login", { name: "Root", token: "admin" }));
  assert.equal((await ask("/people", undefined, { cookie })).status, 200);
  const account = await (await ask("/account", undefined, { cookie })).text();
  assert.match(account, /Sessions with the admin token/);
  assert.doesNotMatch(account, /passkey.js|New token/, "only people have passkeys and tokens");
});

test("a cookie can't be forged from another one, or chosen before signing in", async (t) => {
  const { join, ask, time, store } = await start(t);
  const kim = await join("kim", "reader");
  // The form that cookies had before sessions were on the server: everybody signs in once more.
  const old = `${time.now + DAY}.${Buffer.from("Root").toString("base64url")}`;
  const sealed = createHmac("sha256", "admin").update(`session:${old}`).digest("base64url");
  for (const forged of [
    kim.cookie.slice(9, -1),
    `${kim.cookie.slice(9)}A`,
    // What is stored doesn't open anything.
    String(store.rows("SELECT hash FROM sessions WHERE person = ?", kim.id)[0]?.["hash"]),
    `${old}.${sealed}`,
  ])
    assert.equal((await ask("/", undefined, { cookie: `hoofbeat=${forged}` })).status, 303);
  const chosen = { cookie: "hoofbeat=1.1.chosen" };
  const response = await ask("/login", { name: "x", token: "admin" }, chosen);
  assert.notEqual(cookieOf(response), chosen.cookie);
  assert.equal((await ask("/", undefined, chosen)).status, 303);
  time.now += 31 * DAY;
  assert.equal((await kim.see("/"))[0], 303);
});

test("a link signs in once, for 15 minutes, and only when its button is pressed", async (t) => {
  const { ask, join, mails, time, store, folder } = await start(t);
  await join("kim", "member");
  time.now += 16 * MINUTE;
  const next = "/errors?text=a&status=open";
  const wanted = { email: " KIM@Example.com ", next };
  assert.equal((await ask("/login/email", wanted)).status, 200);
  await settle();
  const { to, subject, text } = mails[1] ?? { to: "", subject: "", text: "" };
  assert.deepEqual([to, subject], ["kim@example.com", "Sign in to Hoofbeat"]);
  assert.ok(!text.includes("errors"), "nobody can write into the mail of somebody else");
  const token = secretIn(text);
  for (const file of ["state.db", "state.db-wal"])
    assert.ok(!readFileSync(join_(folder, file)).includes(token), "only its hash is stored");
  assert.ok(store.rows("SELECT * FROM links").length);

  for (let opened = 0; opened < 3; opened++) {
    const page = await ask(`/login/link?token=${token}`);
    assert.deepEqual([page.status, page.headers.getSetCookie()], [200, []]);
    assert.match(await page.text(), /You sign in as <strong>kim<\/strong> \(kim@example\.com\)/);
  }
  const [first, second] = await Promise.all([
    ask("/login/link", { token }),
    ask("/login/link", { token }),
  ]);
  assert.equal(Number(first?.status) + Number(second?.status), 303 + 410);
  const done = first?.status === 303 ? first : second;
  assert.equal(done?.headers.get("location"), next);
  assert.equal((await ask("/", undefined, { cookie: cookieOf(done as Response) })).status, 200);
  assert.equal((await ask(`/login/link?token=${token}`)).status, 410);

  await ask("/login/email", { email: "kim@example.com", next: "//evil.example" });
  await settle();
  const late = secretIn(mails[2]?.text);
  time.now += 15 * MINUTE - 1;
  assert.equal((await ask(`/login/link?token=${late}`)).status, 200);
  time.now += 1;
  assert.equal((await ask("/login/link", { token: late })).status, 410);
  await ask("/login/email", { email: "kim@example.com", next: "//evil.example" });
  await settle();
  const other = await ask("/login/link", { token: secretIn(mails[3]?.text) });
  assert.equal(other.headers.get("location"), "/");
});

test("nobody learns which addresses are known, not even from a slow mail server", async (t) => {
  let asked = 0;
  const mail = () => {
    asked++;
    return new Promise(() => undefined);
  };
  const { ask, store } = await start(t, { mail });
  await store.write(() =>
    store.run("INSERT INTO people VALUES (1, 'kim', 'kim@example.com', 'reader', 1)"),
  );
  const answers = [];
  for (const email of ["kim@example.com", "nobody@example.com"]) {
    const response = await ask("/login/email", { email });
    answers.push([response.status, [...response.headers.keys()], await response.text()]);
  }
  assert.deepEqual(answers[0], answers[1]);
  await settle();
  assert.equal(asked, 1);
  assert.equal((await ask("/login/email", { email: "a@example.com, b@example.com" })).status, 400);
});

test("one address and the whole server get only so many mails", async (t) => {
  const { ask, mails, store, time } = await start(t);
  await store.write(() => {
    for (let n = 1; n <= 60; n++)
      store.run("INSERT INTO people VALUES (?, 'x', ?, 'reader', 1)", n, `p${n}@example.com`);
  });
  const errors = t.mock.method(console, "error", () => undefined);
  const send = async (n: number) =>
    (await ask("/login/email", { email: `P${n}@example.com` })).text();
  const answers = new Set<string>();
  for (let n = 0; n < 5; n++) answers.add(await send(1));
  await settle();
  assert.equal(mails.length, 3);
  assert.equal(answers.size, 1, "the answer doesn't tell that there was no mail");
  // One that was used still counts.
  await ask("/login/link", { token: secretIn(mails[2]?.text) });
  await send(1);
  for (let n = 2; n <= 60; n++) for (let times = 0; times < 2; times++) await send(n);
  await settle();
  assert.equal(mails.length, 100);
  assert.ok(errors.mock.calls.every((call) => !String(call.arguments).includes("@")));
  time.now += 15 * MINUTE;
  await send(1);
  await settle();
  assert.equal(mails.length, 101);
  assert.equal(store.rows("SELECT * FROM links").length, 1, "old ones are deleted");
});

test("links in mails lead to the configured address, whatever the request says", async (t) => {
  const { ask, join, mails, port } = await start(t);
  await join("kim", "reader");
  const body = "email=kim%40example.com";
  await new Promise((resolve, reject) => {
    const headers = {
      host: "evil.example",
      "x-forwarded-host": "evil.example",
      "content-type": "application/x-www-form-urlencoded",
      "content-length": body.length,
    };
    request({ port, host: "127.0.0.1", method: "POST", path: "/login/email", headers }, resolve)
      .on("error", reject)
      .end(body);
  });
  await settle();
  assert.equal(mails.length, 2);
  for (const { text } of mails) {
    assert.ok(text.includes(`${URL_}/login/link?token=`));
    assert.ok(!text.includes("evil"));
  }
  // The secret is in the address of this page, so nothing on it may lead elsewhere.
  const page = await ask(`/login/link?token=${secretIn(mails[1]?.text)}`);
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  assert.doesNotMatch(await page.text(), /(?:href|src|action)="(?![/#])/);
});

test("another site can't sign somebody in or act for them", async (t) => {
  const { ask, join, admin, mails, store } = await start(t);
  await join("kim", "reader");
  await ask("/login/email", { email: "kim@example.com" });
  await settle();
  const token = secretIn(mails[1]?.text);
  for (const headers of [
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { origin: "https://evil.example" },
    { origin: "null" },
  ] as Record<string, string>[]) {
    assert.equal((await ask("/login/link", { token }, headers)).status, 403);
    const form = { action: "remove", id: "1" };
    assert.equal((await ask("/people", form, { ...headers, cookie: admin })).status, 403);
  }
  assert.equal(store.rows("SELECT * FROM people").length, 1);
  assert.equal((await ask("/login/link", { token }, { origin: URL_ })).status, 303);
});

test("somebody is invited once, with a link that works for 7 days", async (t) => {
  const { ask, admin, mails, time, store } = await start(t);
  const add = async (form: Record<string, string>) => {
    const sent = { action: "add", name: "Kim", email: "kim@example.com", role: "member", ...form };
    const response = await ask("/people", sent, { cookie: admin });
    return [response.status, await response.text()] as const;
  };
  assert.equal((await add({ email: "Kim@Example.com" }))[0], 303);
  assert.equal(mails[0]?.subject, "You are invited to Hoofbeat");
  assert.match(mails[0]?.text ?? "", /works once, for 7 days/);
  const [status, text] = await add({ email: "KIM@example.COM", role: "admin" });
  assert.equal(status, 400);
  assert.match(text, /already has this address/);
  for (const email of [
    "a@example.com\r\nBcc: b@example.com",
    "a@example.com, b@example.com",
    "A <a@example.com>",
    "\u212aim@example.com",
    "a@b@example.com",
    "a",
  ])
    assert.equal((await add({ email }))[0], 400, email);
  assert.equal((await add({ name: "", email: "b@example.com" }))[0], 400);
  assert.equal((await add({ role: "owner", email: "b@example.com" }))[0], 400);
  assert.deepEqual([mails.length, store.rows("SELECT * FROM people").length], [1, 1]);

  const token = secretIn(mails[0]?.text);
  time.now += 7 * DAY - 1;
  assert.equal((await ask(`/login/link?token=${token}`)).status, 200);
  // Signing in with a newer link also ends the invitation.
  await ask("/login/email", { email: "kim@example.com" });
  await settle();
  assert.equal((await ask("/login/link", { token: secretIn(mails[1]?.text) })).status, 303);
  assert.equal((await ask("/login/link", { token })).status, 410);
});

test("an invitation that can't be sent is said, and the person stays", async (t) => {
  const refused = Object.assign(new Error("550 kim@example.com"), { code: "EENVELOPE" });
  const { ask, admin } = await start(t, { mail: () => Promise.reject(refused) });
  const form = { action: "add", name: "Kim", email: "kim@example.com", role: "member" };
  const text = await (await ask("/people", form, { cookie: admin })).text();
  assert.match(text, /Kim was added, but got no invitation[^<]*EENVELOPE[^]*\/login\/link\?token=/);
  const errors = t.mock.method(console, "error", () => undefined);
  await ask("/login/email", { email: "kim@example.com" });
  await settle();
  assert.match(String(errors.mock.calls[0]?.arguments), /EENVELOPE/);
  assert.doesNotMatch(String(errors.mock.calls[0]?.arguments), /@|token/);
});

test("without mail, an admin gets a link to hand over, that works once in 24 hours", async (t) => {
  const { ask, admin, time, store, folder } = await start(t, { mail: undefined });
  const text = await (await ask("/people", undefined, { cookie: admin })).text();
  assert.match(text, /you get a sign-in link for each person[^]*HOOFBEAT_SMTP_URL/);
  const form = { action: "add", name: "Kim", email: "kim@example.com", role: "member" };
  const make = async (sent: Record<string, string>) => {
    const response = await ask("/people", sent, { cookie: admin });
    assert.equal(response.headers.get("cache-control"), "no-store");
    return [response.status, secretIn((await response.text()).replace("</pre>", "\n"))] as const;
  };
  const [status, first] = await make(form);
  assert.deepEqual([status, first.length], [200, 43]);
  assert.equal((await ask("/login/email", { email: "kim@example.com" })).status, 404);
  assert.match(await (await ask("/login")).text(), /An admin of Hoofbeat can give you a link/);
  assert.ok(!(await (await ask("/people", undefined, { cookie: admin })).text()).includes(first));
  for (const file of ["state.db", "state.db-wal"])
    assert.ok(!readFileSync(join_(folder, file)).includes(first), "only its hash is stored");

  // A newer one ends the one before.
  const [, second] = await make({ action: "link", id: "1" });
  assert.equal((await ask(`/login/link?token=${first}`)).status, 410);
  assert.equal((await ask(`/login/link?token=${second}`)).status, 200);
  const done = await ask("/login/link", { token: second });
  assert.deepEqual([done.status, done.headers.get("location")], [303, "/account"]);
  assert.equal((await ask("/login/link", { token: second })).status, 410);

  const [, third] = await make({ action: "link", id: "1" });
  time.now += DAY - 1;
  assert.equal((await ask(`/login/link?token=${third}`)).status, 200);
  time.now += 1;
  assert.equal((await ask("/login/link", { token: third })).status, 410);
  assert.equal((await make({ action: "link", id: "9" }))[0], 400);
  assert.equal(store.rows("SELECT * FROM people").length, 1);
  // Only an admin makes them.
  const kim = { cookie: cookieOf(done) };
  assert.equal((await ask("/people", { action: "link", id: "1" }, kim)).status, 403);
});

test("a link that an admin makes doesn't count as a mail", async (t) => {
  const { ask, admin, join, mails } = await start(t);
  await join("kim", "member");
  for (let n = 0; n < 5; n++) await ask("/people", { action: "link", id: "1" }, { cookie: admin });
  await ask("/login/email", { email: "kim@example.com" });
  await settle();
  assert.equal(mails.length, 2);
});

test("the settings of alert mails also send links, with or without somebody to alert", async (t) => {
  const got: string[] = [];
  const smtp = createTcpServer((socket) => {
    let mail = "";
    socket.write("220 test\r\n");
    socket.on("data", (chunk) => {
      const data = chunk.toString();
      got.push(data);
      // A mail can come in parts.
      if (mail) mail += data;
      if (mail && !mail.endsWith("\r\n.\r\n")) return;
      mail = data.startsWith("DATA") ? "\r\n" : "";
      if (data.startsWith("QUIT")) socket.end("221 bye\r\n");
      else socket.write(mail ? "354 go\r\n" : "250 ok\r\n");
    });
  });
  const port = await listen(t, smtp);
  const env = {
    HOOFBEAT_SMTP_URL: `smtp://127.0.0.1:${port}`,
    HOOFBEAT_EMAIL_FROM: "h@example.com",
  };
  const { join } = await start(t, { mail: waysFrom(env).mail });
  await join("kim", "reader");
  const all = got.join("");
  assert.match(all, /RCPT TO:<kim@example\.com>/);
  assert.match(all, /^From: h@example\.com\r\nTo: kim@example\.com\r\nSubject: You are invited/m);
  assert.match(all.replaceAll("=\r\n", ""), /https:\/\/hoof\.example\/login\/link\?token(=|=3D)\w/);

  const slack = { HOOFBEAT_SLACK_TOKEN: "x", HOOFBEAT_SLACK_CHANNEL: "#a" };
  assert.deepEqual(
    channelsFrom({ ...env, ...slack }).map(({ name }) => name),
    ["slack"],
  );
  assert.deepEqual(channelsFrom(env), [], "for signing in and for the Channels page");
  assert.throws(() => channelsFrom({ HOOFBEAT_SMTP_URL: "smtp://x" }), /HOOFBEAT_EMAIL_FROM/);
  assert.throws(() => waysFrom({ HOOFBEAT_GITHUB_ID: "x" }), /HOOFBEAT_GITHUB_SECRET/);
  assert.deepEqual(waysFrom({}), { mail: undefined, github: undefined });
});

/** Stands in for GitHub: it gives a code for a challenge, and checks what is sent with it. */
async function fakeGitHub(t: TestContext) {
  const account = { emails: [] as object[] };
  const codes = new Map<string, string>();
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const sent = new URLSearchParams(body);
    const say = (answer: unknown, status = 200) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(answer));
    if (request.url === "/login/oauth/access_token") {
      const challenge = codes.get(sent.get("code") ?? "");
      codes.delete(sent.get("code") ?? "");
      const proof = createHash("sha256")
        .update(sent.get("code_verifier") ?? "")
        .digest("base64url");
      const right =
        proof === challenge &&
        sent.get("client_id") === "app" &&
        sent.get("client_secret") === "shh" &&
        sent.get("redirect_uri") === `${URL_}/login/github/callback`;
      return say(right ? { access_token: "gho_1" } : { error: "bad_verification_code" });
    }
    const isOwn = request.headers.authorization === "Bearer gho_1";
    return isOwn && request.url === "/user/emails?per_page=100"
      ? say(account.emails)
      : say({ message: "no" }, 401);
  };
  const server = createServer((request, response) => void answer(request, response));
  const web = `http://127.0.0.1:${await listen(t, server)}`;
  return { account, codes, github: { id: "app", secret: "shh", web, api: web } };
}

test("GitHub lets in who was invited, by an address that it has verified", async (t) => {
  const { account, codes, github } = await fakeGitHub(t);
  const { ask, join, store } = await start(t, { github });
  const kim = await join("kim", "member");
  const errors = t.mock.method(console, "error", () => undefined);
  const begin = async (next = "/errors") => {
    const response = await ask(`/login/github?next=${encodeURIComponent(next)}`);
    const { origin, pathname, searchParams } = new URL(response.headers.get("location") ?? "");
    assert.equal(origin + pathname, `${github.web}/login/oauth/authorize`);
    assert.equal(searchParams.get("code_challenge_method"), "S256");
    assert.equal(searchParams.get("scope"), "user:email");
    assert.match(String(response.headers.get("set-cookie")), /HttpOnly; SameSite=Lax; .*; Secure$/);
    const code = `code${codes.size}${Math.random()}`;
    codes.set(code, searchParams.get("code_challenge") ?? "");
    const state = searchParams.get("state") ?? "";
    const cookie = cookieOf(response, "hoofbeat_github");
    return {
      cookie,
      back: `/login/github/callback?${new URLSearchParams({ code, state }).toString()}`,
    };
  };
  const finish = async (emails: object[], next?: string) => {
    account.emails = emails;
    const { back, cookie } = await begin(next);
    return ask(back, undefined, { cookie });
  };
  const verified = { email: "Kim@Example.com", verified: true, primary: true };
  const other = { email: "other@example.com", verified: true, primary: true };

  const done = await finish([other, { ...verified, primary: false }]);
  assert.deepEqual([done.status, done.headers.get("location")], [303, "/errors"]);
  const page = await ask("/account", undefined, { cookie: cookieOf(done) });
  assert.match(await page.text(), /<h1>kim<\/h1>/);
  assert.match(done.headers.getSetCookie().join(), /hoofbeat_github=;[^,]*Max-Age=0/);
  assert.equal((await finish([verified], "//evil.example")).headers.get("location"), "/");

  for (const emails of [[{ ...verified, verified: false }], [other], []]) {
    const refused = await finish(emails);
    assert.equal(refused.status, 403);
    assert.equal(cookieOf(refused), "");
  }
  assert.equal(store.rows("SELECT * FROM people").length, 1, "signing in adds nobody");

  // Somebody else's sign-in, sent as a link: this browser didn't start it.
  account.emails = [verified];
  const [mine, theirs] = [await begin(), await begin()];
  assert.equal((await ask(theirs.back)).status, 401);
  assert.equal((await ask(theirs.back, undefined, { cookie: mine.cookie })).status, 401);
  assert.equal((await ask("/login/github/callback?code=x&state=")).status, 401);
  // A code of another sign-in with the right state: the verifier doesn't fit.
  const swapped = mine.back.replace(/code=[^&]+/, String(/code=[^&]+/.exec(theirs.back)));
  assert.equal((await ask(swapped, undefined, { cookie: mine.cookie })).status, 502);
  const denied = mine.back.replace(/code=[^&]+/, "error=access_denied");
  assert.match(
    await (await ask(denied, undefined, { cookie: mine.cookie })).text(),
    /GitHub did not let you in/,
  );
  // The same address twice.
  const once = await begin();
  assert.equal((await ask(once.back, undefined, { cookie: once.cookie })).status, 303);
  assert.equal((await ask(once.back, undefined, { cookie: once.cookie })).status, 502);
  assert.ok(errors.mock.calls.every((call) => !/shh|gho_|code\d/.test(String(call.arguments))));

  await store.write(() => store.run("DELETE FROM people WHERE id = ?", kim.id));
  assert.equal((await finish([verified])).status, 403);
});

test("a token is shown once, stored as a hash, and revoked by its owner only", async (t) => {
  const { join, ask, store, api, time } = await start(t);
  const [kim, sam] = [await join("kim", "member"), await join("sam", "admin")];
  const form = { action: "add", name: "<b>laptop", access: "role" };
  const made = await (await ask("/account", form, { cookie: kim.cookie })).text();
  const token = /hoof_[0-9a-f]{48}/.exec(made)?.[0] ?? "";
  assert.ok(token);
  const [, later] = await kim.see("/account");
  assert.ok(!later.includes(token) && later.includes("&lt;b&gt;laptop"));
  assert.match(later, /never used/);
  assert.ok(!JSON.stringify(store.rows("SELECT * FROM tokens")).includes(token.slice(5)));
  assert.equal(await kim.act("/account", { ...form, access: "admin" }), 400);
  assert.equal(await kim.act("/account", { ...form, name: "" }), 400);

  assert.equal((await api(token, "GET", "/jobs"))[0], 200);
  await settle();
  const used = () => store.rows("SELECT used FROM tokens")[0]?.["used"];
  const first = used();
  assert.equal(first, time.now);
  time.now += 30 * MINUTE;
  await api(token, "GET", "/jobs");
  await settle();
  assert.equal(used(), first, "it is written once an hour at most");
  time.now += 31 * MINUTE;
  await api(token, "GET", "/jobs");
  await settle();
  assert.equal(used(), time.now);
  assert.match((await kim.see("/account"))[1], /last used/);

  const revoke = { action: "remove", kind: "tokens", id: "1" };
  await sam.act("/account", revoke);
  assert.equal((await api(token, "GET", "/jobs"))[0], 200);
  await kim.act("/account", revoke);
  assert.equal((await api(token, "GET", "/jobs"))[0], 401);
});

test("every route says the role that it needs, and holds everybody to it", async (t) => {
  const { store, api, time } = await start(t);
  const tokens = {} as Record<Role, string>;
  for (const role of ["reader", "member", "admin"] as const) {
    await store.write(() =>
      store.run(
        "INSERT INTO people (name, email, role, created) VALUES (?, ?, ?, 1)",
        role,
        role,
        role,
      ),
    );
    const id = Number(store.rows("SELECT max(id) AS id FROM people")[0]?.["id"]);
    tokens[role] = await addToken(store, id, { name: "x", access: "role" }, time.now);
  }
  const reading = await addToken(store, 3, { name: "y", access: "read-only" }, time.now);
  const { paths } = (await api("admin", "GET", "/openapi.json"))[1];
  const needs: Record<string, string> = {};
  for (const [path, methods] of Object.entries<any>(paths))
    for (const [method, { description }] of Object.entries<any>(methods)) {
      const name = `${method.toUpperCase()} ${path.slice("/api/v1".length)}`;
      needs[name] = description.replace("Needs the role ", "");
      const real = path.slice("/api/v1".length).replace("{id}", "99").replace("{key}", "k");
      const call = async (token: string) =>
        (await api(token, method.toUpperCase(), real, method === "get" ? undefined : { no: 1 }))[0];
      const mayRead = needs[name] === "reader";
      const answers = [await call(tokens.reader), await call(reading), await call(tokens.member)];
      const isRefused = answers.map((status) => status === 403);
      assert.deepEqual(isRefused, [!mayRead, !mayRead, needs[name] === "admin"], name);
      assert.notEqual(await call(tokens.admin), 403, name);
    }
  const admins = Object.keys(needs).filter((name) => needs[name] === "admin");
  assert.deepEqual(admins.sort(), [
    "DELETE /channels/{id}",
    "DELETE /checks/{id}",
    "DELETE /incidents/{id}",
    "DELETE /jobs/{id}",
    "DELETE /projects/{id}",
    "DELETE /projects/{id}/environments",
    "DELETE /projects/{id}/keys/{key}",
    "GET /activity",
    "GET /channels",
    "POST /channels/{id}/test",
    "POST /projects",
    "POST /projects/{id}/filters/test",
    "POST /projects/{id}/keys",
    "PUT /channels",
    "PUT /projects/{id}",
  ]);
  for (const wrong of ["", "nonsense", agentToken("admin", "setup")])
    assert.equal((await api(wrong, "GET", "/jobs"))[0], 401);
});

test("a person's token can't pose as somebody else, over the API or MCP", async (t) => {
  const { join, ping, store, api, mcp, alerts, time } = await start(t);
  const { id } = await join("kim", "member");
  const token = await addToken(store, id, { name: "x", access: "role" }, time.now);
  const reading = await addToken(store, id, { name: "x", access: "read-only" }, time.now);
  await ping("a", "fail");
  const by = "Root";
  await api(token, "POST", "/alerts/1/acknowledge", { by });
  assert.equal(alerts.get(1)?.acked_by, "kim");
  await api(token, "POST", "/jobs/1/pause", { by });
  assert.match(store.job(1)?.state.reason ?? "", /^Paused by kim/);
  await api(token, "PUT", "/jobs", { name: "b" });
  const call = async (name: string, input: object, own = token) =>
    (await mcp(own, "tools/call", { name, arguments: input }))[1];
  await call("resume_job", { id: 1, by });
  await call("pause_job", { id: 1, by });
  assert.match(store.job(1)?.state.reason ?? "", /^Paused by kim/);
  await store.write(() => store.addEvents(1, [{ time: time.now, kind: "error", message: "x" }]));
  await call("set_issue_status", { id: 1, status: "fixed", by });
  assert.equal(store.issue(1)?.changed_by, "kim");
  await store.flush();
  const logs = await store.query("SELECT message FROM events WHERE service = 'hoofbeat'");
  assert.equal(logs.length, 4);
  for (const { message } of logs) assert.match(message as string, /^kim /);

  assert.match((await call("pause_job", { id: 1, by }, reading)).error.message, /no such tool/);
  const names = async (own: string) =>
    (await mcp(own, "tools/list"))[1].result.tools.map((one: any) => one.name).sort();
  const reads = ["get_issue", "get_job", "list_jobs", "list_problems"];
  reads.push("recent_changes", "search_events");
  assert.deepEqual(await names(reading), reads);
  assert.deepEqual(await names(token), await names(agentToken("admin", "setup")));
  // The shared tokens still say who they are.
  const shared = agentToken("admin", "setup");
  await call("resume_job", { id: 1, by: "Robot" }, shared);
  await call("pause_job", { id: 1, by: "Robot" }, shared);
  assert.match(store.job(1)?.state.reason ?? "", /^Paused by Robot/);
  // The command line reads this, so that it can end its own pause.
  await api(token, "POST", "/jobs/1/pause", { by: "hoofbeat sync" });
  assert.equal(store.job(1)?.state.reason, "Paused by kim, with hoofbeat sync.");
});

test("the link in an alert answers it for anybody, also for a signed-in reader", async (t) => {
  const { join, ping, ask, alerts, time } = await start(t);
  const { cookie } = await join("kim", "reader");
  await ping("a", "fail");
  time.now += 60 * MINUTE;
  await ping("b", "fail");
  const link = (id: number) => `/alerts/${id}?key=${alertKey("admin", id)}`;
  assert.match(await (await ask(link(1), undefined, { cookie })).text(), /I'm on it/);
  assert.equal((await ask(link(1), { by: "Root" }, { cookie })).status, 303);
  assert.equal(alerts.get(1)?.acked_by, "kim");
  await ask(link(2), { by: "Lee" });
  assert.equal(alerts.get(2)?.acked_by, "Lee");
  const wrong = link(1).replace("/1?", "/2?");
  assert.equal((await ask(wrong, { by: "x" }, { cookie })).status, 403);
});
