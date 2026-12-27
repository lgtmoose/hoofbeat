import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { addPerson, addToken, makeLink, type Role } from "../src/people.ts";
import { Store } from "../src/store.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
type Form = Record<string, string> | [string, string][];

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const alerts = new Alerts(store, []);
  const time = { now: Date.now() };
  const url = new URL("https://hoof.example");
  const server = serve(store, alerts, "admin", url, () => time.now).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const ping = async (job: string, state: "ok" | "fail", name?: string, env = "production") => {
    const sent = { job, env, state, message: "secret reason" };
    await store.write(() => {
      const made = store.ping(1, sent, time.now);
      if (name) store.publish(made, name);
    });
    await store.write(() => alerts.group(time.now));
    await store.flush();
  };
  /** What somebody can do on the pages. Without a cookie, that is everybody. */
  const visitor = (cookie = "") => {
    const ask = (path: string, form?: Form) =>
      fetch(origin + path, {
        redirect: "manual",
        headers: { cookie },
        ...(form && { method: "POST", body: new URLSearchParams(form) }),
      });
    const see = async (path: string) => (await ask(path)).text();
    const act = async (path: string, form: Form) => {
      const response = await ask(path, form);
      return [response.status, response.headers.get("location") ?? (await response.text())];
    };
    return { ask, see, act };
  };
  /** Somebody with this role, on the pages and with a token of their own. */
  const person = async (role: Role) => {
    const sent = { name: role, email: `${role}@example.com`, role };
    const { id } = await addPerson(store, sent, time.now);
    const token = (await makeLink(store, id, "", time.now)).split("=")[1] ?? "";
    const signed = await visitor().ask("/login/link", { token });
    const secret = await addToken(store, id, { name: "x", access: "role" }, time.now);
    return {
      ...visitor(signed.headers.getSetCookie()[0]?.split(";")[0]),
      call: (method: string, path: string, body?: unknown) => call(method, path, body, secret),
    };
  };
  const call = async (method: string, path: string, body?: unknown, token = "admin") => {
    const response = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    return [response.status, (await response.json()) as any] as const;
  };
  return { store, time, ping, person, call, ...visitor() };
}

const INCIDENT = { title: "Slow payouts", text: "We are looking.", state: "investigating" };
const count = (text: string, part: string) => text.split(part).length - 1;

test("a member writes an incident, updates it until it is over, and everybody reads it", async (t) => {
  const { ping, person, see, time } = await start(t);
  await ping("internal-name", "ok", "Payouts");
  await ping("other", "ok", "Shop");
  const { act, see: look } = await person("member");
  assert.match(await look("/status"), /href="\/incidents"/);
  assert.doesNotMatch(await see("/status"), /\/incidents/);
  assert.match(await look("/incidents"), /name="affects"\s+value="Payouts"/);

  const text = "First line\r\nSecond line";
  const wanted = { ...INCIDENT, affects: "Payouts", text };
  assert.deepEqual(await act("/incidents", wanted), [303, "/status?done=saved"]);
  const first = await see("/status");
  assert.match(first, /<h1>An open incident/);
  assert.match(
    first,
    /<h2>Slow payouts[^]*Affects Payouts<[^]*Investigating[^]*First line\nSecond/,
  );
  assert.doesNotMatch(first, /internal-name|production|member|\/incidents/);
  assert.ok(first.indexOf("Slow payouts") < first.indexOf("without problems"), "on top");

  time.now += HOUR;
  const update = { text: "It was the bank.", state: "identified" };
  assert.deepEqual(await act("/incidents/1", update), [303, "/status?done=saved"]);
  await act("/incidents/1", update);
  const second = await see("/status");
  assert.equal(count(second, "It was the bank."), 1, "a form that is sent twice counts once");
  assert.ok(second.indexOf("It was the bank.") < second.indexOf("First line"), "newest first");
  assert.match(second, /Identified<\/strong> <small><time[^]*just now/);
  assert.match(second, /1 hour ago/);

  await act("/incidents/1", { text: "All is paid.", state: "resolved" });
  const over = await see("/status");
  assert.match(over, /<h1>Everything is working/);
  assert.match(over, /without problems[^]*Resolved in the last 14 days[^]*Slow payouts/);
  const [status, refused] = await act("/incidents/1", { text: "More", state: "identified" });
  assert.equal(status, 400);
  assert.match(String(refused), /Nothing comes after[^]*This is what you wrote[^]*More/);
  assert.doesNotMatch(await look("/incidents/1"), /Publish an update/);

  time.now += 14 * DAY - 1;
  assert.match(await see("/status"), /Slow payouts/);
  time.now += 1;
  assert.doesNotMatch(await see("/status"), /Slow payouts|Resolved in/);
  assert.doesNotMatch(await see("/status.xml"), /Slow payouts/);
});

test("any update, the title and what it affects can be corrected", async (t) => {
  const { ping, person, call, time } = await start(t);
  await ping("a", "ok", "Payouts");
  await ping("b", "ok", "Shop");
  const { act } = await person("member");
  await act("/incidents", { ...INCIDENT, affects: "Payouts" });
  time.now += HOUR;
  await act("/incidents/1", { text: "Found it.", state: "identified" });
  const read = async () => (await call("GET", "/incidents"))[1].incidents[0];
  const before = await read();
  await act("/incidents/1", { update: "1", text: "We were looking.", state: "investigating" });
  const { updates } = await read();
  assert.deepEqual(updates, [
    { ...before.updates[0], text: "We were looking." },
    before.updates[1],
  ]);

  await act("/incidents/1", [
    ["title", "Slow"],
    ["affects", "Payouts"],
    ["affects", "Shop"],
  ]);
  assert.deepEqual((await read()).affects.sort(), ["Payouts", "Shop"]);
  await act("/incidents/1", { title: "Slow" });
  assert.deepEqual(
    { ...(await read()), updates: 0 },
    { ...before, title: "Slow", affects: [], updates: 0 },
  );

  const early = await act("/incidents/1", { update: "1", text: "x", state: "resolved" });
  assert.match(String(early[1]), /Nothing comes after/);
  await act("/incidents/1", { update: "2", text: "Over.", state: "resolved" });
  assert.equal((await read()).resolved, time.now);
  await act("/incidents/1", { update: "2", text: "Not over.", state: "identified" });
  assert.equal((await read()).resolved, null, "it is open again");
  assert.equal((await read()).updates[1].time, before.updates[1].time, "its own time is not lost");
  for (const update of ["3", "0", "-1", "1.5", "x", ""])
    assert.equal((await act("/incidents/1", { update, text: "x", state: "identified" }))[0], 400);
  assert.equal((await read()).updates.length, 2);
});

test("a reader changes nothing, a member deletes nothing, and nobody else sees the form", async (t) => {
  const { person, act, ask, see, call } = await start(t);
  const [reader, member, admin] = [
    await person("reader"),
    await person("member"),
    await person("admin"),
  ];
  assert.equal((await member.act("/incidents", INCIDENT))[0], 303);
  assert.deepEqual(await act("/incidents", INCIDENT), [303, "/login?next=%2Fincidents"]);
  assert.equal((await ask("/incidents/1")).headers.get("location"), "/login?next=%2Fincidents%2F1");
  for (const path of ["/incidents", "/incidents/1"]) {
    assert.equal((await reader.ask(path)).headers.get("location"), "/status");
    assert.equal((await reader.act(path, INCIDENT))[0], 403);
  }
  assert.doesNotMatch(await reader.see("/status"), /href="\/incidents/);
  assert.equal((await reader.call("GET", "/incidents"))[1].incidents.length, 1);
  assert.equal((await reader.call("POST", "/incidents", INCIDENT))[0], 403);
  assert.equal((await reader.call("PUT", "/incidents/1", { title: "x" }))[0], 403);

  assert.doesNotMatch(await member.see("/incidents/1"), /Delete/);
  assert.equal((await member.act("/incidents/1", { action: "delete" }))[0], 403);
  assert.equal((await member.call("DELETE", "/incidents/1"))[0], 403);
  assert.equal((await member.call("PUT", "/incidents/1", { title: "Mine" }))[0], 200);
  assert.match(await see("/status"), /Mine/);

  assert.match(await admin.see("/incidents/1"), /Delete/);
  const gone = await admin.act("/incidents/1", { action: "delete" });
  assert.deepEqual(gone, [303, "/status?done=deleted"]);
  assert.doesNotMatch(await see("/status"), /Mine/);
  assert.equal((await admin.ask("/incidents/1")).status, 404);
  assert.equal((await call("GET", "/incidents", undefined, "wrong"))[0], 401);
});

test("an open alert drafts an incident with public names only, and publishes nothing", async (t) => {
  const { ping, person, see } = await start(t);
  const [reader, member] = [await person("reader"), await person("member")];
  await ping("hidden-job", "fail");
  assert.doesNotMatch(await member.see("/alerts/1"), /\/incidents/);
  assert.match(await member.see("/incidents?alert=1"), /name="title"\s+value=""/);

  await ping("internal-name", "fail", 'Pay"outs', "live-eu");
  await ping("healthy", "ok", "Shop", "live-eu");
  assert.match(await member.see("/alerts/2"), /href="\/incidents\?alert=2"/);
  assert.doesNotMatch(await reader.see("/alerts/2"), /\/incidents/);
  const main = (text: string) => text.slice(text.indexOf("<main"));
  const form = main(await member.see("/incidents?alert=2"));
  assert.match(form, /value="Problem with Pay&quot;outs"/);
  assert.match(form, /value="Pay&quot;outs"\s+checked/);
  assert.match(form, /value="Shop"\s+\/>/);
  assert.doesNotMatch(form, /internal-name|hidden|secret|live-eu|healthy/);
  assert.doesNotMatch(await see("/status"), /Problem with|incident-/);

  await ping("second", "fail", "Mails", "live-eu");
  assert.match(await member.see("/incidents?alert=2"), /Problem with several services/);
  for (const job of ["internal-name", "second"]) await ping(job, "ok", undefined, "live-eu");
  assert.doesNotMatch(await member.see("/alerts/2"), /\/incidents/);
  for (const alert of ["2", "99", "x", "1 OR 1", "-1", "1e999"])
    assert.doesNotMatch(await member.see(`/incidents?alert=${alert}`), /Problem with|checked/);
});

test("a job that is renamed or hidden is renamed or hidden in its incidents too", async (t) => {
  const { ping, store, see, call } = await start(t);
  await ping("a", "ok", "Payouts");
  await ping("a", "ok", "Payouts", "staging");
  const [, made] = await call("POST", "/incidents", { ...INCIDENT, affects: ["Payouts"] });
  assert.deepEqual(made.affects, ["Payouts"], "two jobs with one name are one");
  const publish = (id: number, name: string | null) =>
    store.write(() => store.publish(store.job(id)!, name));
  await publish(1, "Transfers");
  await publish(2, null);
  assert.match(await see("/status"), /Affects Transfers</);
  await publish(1, null);
  assert.doesNotMatch(await see("/status"), /Affects|Payouts|Transfers/);
  assert.doesNotMatch(await see("/status.xml"), /Affects|Transfers/);
  await store.write(() => store.remove(store.job(1)!, Date.now()));
  assert.match(await see("/status"), /Slow payouts|An open incident/);
});

test("the API lists, adds, changes and deletes incidents, and each change is noted", async (t) => {
  const { ping, call, store } = await start(t);
  await ping("a", "ok", "Payouts");
  assert.deepEqual(await call("GET", "/incidents"), [200, { incidents: [] }]);
  const [status, made] = await call("POST", "/incidents", { ...INCIDENT, affects: ["Payouts"] });
  assert.equal(status, 201);
  const { text, state } = INCIDENT;
  const [{ time }] = made.updates;
  const expected = { id: 1, title: "Slow payouts", resolved: null, affects: ["Payouts"] };
  assert.deepEqual(made, { ...expected, updates: [{ time, state, text }] });
  const [, more] = await call("PUT", "/incidents/1", { text: "Found.", state: "identified" });
  assert.equal(more.updates.length, 2);
  await call("PUT", "/incidents/1", { text: "Found.", state: "identified" });
  await call("PUT", "/incidents/1", { update: 1, text: "Looking." });
  await call("PUT", "/incidents/1", {});
  const [, kept] = await call("PUT", "/incidents/1", { title: "Payouts are slow" });
  assert.deepEqual([kept.affects, kept.updates.length], [["Payouts"], 2]);
  assert.equal(kept.updates[0].text, "Looking.");
  const [, over] = await call("PUT", "/incidents/1", { state: "resolved", update: 2 });
  assert.equal(over.resolved, kept.updates[1].time);
  assert.deepEqual((await call("PUT", "/incidents/1", { affects: null }))[1].affects, []);
  await call("POST", "/incidents", { ...INCIDENT, title: "Next" });
  const [, { incidents }] = await call("GET", "/incidents?limit=1");
  assert.deepEqual(
    incidents.map((one: { title: string }) => one.title),
    ["Next"],
  );
  assert.deepEqual(await call("DELETE", "/incidents/1"), [200, {}]);
  assert.equal((await call("DELETE", "/incidents/1"))[0], 404);
  assert.equal((await call("PUT", "/incidents/1", { title: "x" }))[0], 404);
  assert.equal((await call("POST", "/incidents", INCIDENT))[1].id, 3, "no number is used twice");

  const noted = store.activity(100).filter(({ what }) => what.includes("incident"));
  assert.ok(noted.every(({ who }) => who === "The admin token, over the API"));
  assert.deepEqual(
    noted.toReversed().map(({ what }) => what),
    [
      "added the incident 1",
      "added an update to the incident 1, which is identified",
      "changed the incident 1, which is identified",
      "changed the incident 1, which is identified",
      "changed the incident 1, which is resolved",
      "changed the incident 1, which is resolved",
      "added the incident 2",
      "deleted the incident 1",
      "added the incident 3",
    ],
  );
});

test("wrong input and too much of it are refused", async (t) => {
  const { ping, call, see } = await start(t);
  await ping("internal-name", "ok", "Payouts");
  await ping("hidden", "ok");
  for (const [more, reason] of [
    [{ title: undefined }, /needs a title/],
    [{ title: "  " }, /needs a title/],
    [{ text: "" }, /needs a text/],
    [{ state: undefined }, /needs a state/],
    [{ state: "constructor" }, /state must be one of/],
    [{ title: "x".repeat(151) }, /title can have 150/],
    [{ text: "x".repeat(2001) }, /text can have 2000/],
    [{ title: 5 }, /title must be a text/],
    [{ text: "a\0b" }, /text must be a text/],
    [{ text: "a\ud800b" }, /text must be a text/],
    [{ affects: ["hidden"] }, /Nothing has the public name "hidden"/],
    [{ affects: ["internal-name"] }, /Nothing has the public name/],
    [{ affects: "Payouts" }, /must be a list/],
    [{ affects: Array(51).fill("Payouts") }, /50 jobs at most/],
    [{ time: 1 }, /Unknown field "time"/],
    [{ update: 1 }, /Unknown field "update"/],
  ] as const) {
    const [status, { error }] = await call("POST", "/incidents", { ...INCIDENT, ...more });
    assert.equal(status, 400, String(reason));
    assert.match(error, reason);
  }
  assert.doesNotMatch(await see("/status"), /incident-/);

  for (let one = 0; one < 10; one++)
    await call("POST", "/incidents", { ...INCIDENT, title: `Number ${one}` });
  const [status, { error }] = await call("POST", "/incidents", INCIDENT);
  assert.deepEqual([status, /10 incidents are open/.test(error)], [409, true]);
  assert.equal((await call("POST", "/incidents", { ...INCIDENT, state: "resolved" }))[0], 201);
  const again = await call("PUT", "/incidents/11", { update: 1, state: "identified" });
  assert.equal(again[0], 409, "an eleventh can't be opened again either");
  assert.equal((await call("PUT", "/incidents/1", { text: "x" }))[0], 400, "without a state");
  for (let one = 1; one < 30; one++)
    await call("PUT", "/incidents/1", { text: `Update ${one}`, state: "identified" });
  const [full, answer] = await call("PUT", "/incidents/1", { text: "x", state: "resolved" });
  assert.deepEqual([full, /30 updates at most/.test(answer.error)], [409, true]);
  assert.equal((await call("PUT", "/incidents/1", { update: 30, state: "resolved" }))[0], 200);
  assert.equal(count(await see("/status.xml"), "<entry>"), 40);
  for (let one = 1; one < 30; one++)
    await call("PUT", "/incidents/2", { text: `Update ${one}`, state: "identified" });
  assert.equal(count(await see("/status.xml"), "<entry>"), 50);
});

test("the same words later are an update, and the same form at once is one incident", async (t) => {
  const { call, see, time, ask, ping } = await start(t);
  const same = { text: INCIDENT.text, state: INCIDENT.state };
  await Promise.all([call("POST", "/incidents", INCIDENT), call("POST", "/incidents", INCIDENT)]);
  const [, { incidents }] = await call("GET", "/incidents");
  assert.deepEqual([incidents.length, incidents[0].updates.length], [1, 1]);
  await ping("a", "ok", "Payouts");
  const [, other] = await call("POST", "/incidents", { ...INCIDENT, affects: ["Payouts"] });
  assert.deepEqual([other.id, other.affects], [2, ["Payouts"]], "that isn't the same one");
  time.now += 20 * DAY;
  assert.equal((await call("PUT", "/incidents/1", same))[1].updates.length, 2);
  time.now += 20 * DAY;
  // It ends when somebody says so, however old the update is that they correct.
  const [, over] = await call("PUT", "/incidents/1", { update: 2, state: "resolved" });
  assert.equal(over.resolved, time.now);
  assert.match(await see("/status"), /Resolved in the last 14 days[^]*Slow payouts[^]*just now/);
  assert.match(
    await (await ask("/status.xml")).text(),
    new RegExp(new Date(time.now).toISOString()),
  );
  time.now += HOUR;
  await call("PUT", "/incidents/1", { update: 2, text: "Over." });
  assert.equal((await call("GET", "/incidents"))[1].incidents.at(-1).resolved, time.now - HOUR);
});

test("an old page takes nothing back, and a hidden job stays with its incident", async (t) => {
  const { call, ping, person, store, time } = await start(t);
  await ping("b", "ok", "Shop");
  await ping("a", "ok", "Payouts");
  const { act, see } = await person("member");
  await act("/incidents", [
    ...Object.entries(INCIDENT),
    ["affects", "Payouts"],
    ["affects", "Shop"],
  ]);
  const old = await see("/incidents/1");
  const [newest, about, first] = [...old.matchAll(/name="seen" value="([^"]*)"/g)].map(([, text]) =>
    String(text).replaceAll("&quot;", '"'),
  ) as [string, string, string];
  assert.equal(newest, first);
  await call("PUT", "/incidents/1", { update: 1, state: "resolved" });
  const typo = { update: "1", text: "We look.", state: "investigating", seen: first };
  assert.match(String((await act("/incidents/1", typo))[1]), /Somebody else has changed this/);
  const read = async () => (await call("GET", "/incidents"))[1].incidents[0];
  assert.equal((await read()).updates[0].state, "resolved");
  const late = await act("/incidents/1", { ...INCIDENT, text: "Still looking.", seen: newest });
  assert.match(String(late[1]), /Somebody else has changed this/);
  // The same form twice is no news.
  const again = { ...typo, text: INCIDENT.text, state: "resolved" };
  assert.deepEqual(await act("/incidents/1", again), [303, "/status?done=saved"]);

  const [job] = store.jobs().filter(({ name }) => name === "a");
  await store.write(() => store.publish(job!, null));
  const title = { title: "Late payouts", affects: "Shop" };
  assert.equal((await act("/incidents/1", { ...title, seen: about }))[0], 400);
  const now = JSON.stringify([INCIDENT.title, ["Shop"]]);
  assert.equal((await act("/incidents/1", { ...title, seen: now }))[0], 303);
  assert.deepEqual((await read()).affects, ["Shop"]);
  assert.equal((await act("/incidents/1", { ...title, seen: now }))[0], 303);
  await store.write(() => store.publish(job!, "Payouts"));
  assert.deepEqual((await read()).affects.toSorted(), ["Payouts", "Shop"]);

  const both: Form = [["title", "Late payouts"], ["affects", "Payouts"], ["affects", "Shop"], ["seen", "old"]]; // prettier-ignore
  assert.equal((await act("/incidents/1", both))[0], 303, "in any order");
  // The same problem again is a new incident, but only one.
  time.now += DAY;
  await act("/incidents", { ...INCIDENT, title: "Late payouts", affects: "Shop" });
  await act("/incidents", { ...INCIDENT, title: "Late payouts", affects: "Shop" });
  assert.equal((await call("GET", "/incidents"))[1].incidents.length, 2);
});

test("only the newest resolved incidents are shown, and old ones are deleted", async (t) => {
  const { call, see, store, time } = await start(t);
  for (let one = 1; one <= 21; one++)
    await call("POST", "/incidents", { ...INCIDENT, title: `Number ${one}.`, state: "resolved" });
  const text = await see("/status");
  assert.equal(count(text, 'id="incident-'), 20);
  assert.ok(text.includes("Number 21.") && !text.includes("Number 1."));
  await call("POST", "/incidents", INCIDENT);
  await store.prune(1, time.now + 89 * DAY);
  assert.equal((await call("GET", "/incidents"))[1].incidents.length, 22);
  await store.prune(1, time.now + 91 * DAY);
  const [, { incidents }] = await call("GET", "/incidents");
  assert.deepEqual(
    incidents.map(({ id }: { id: number }) => id),
    [22],
    "an open one stays",
  );
});

test("the feed is for everybody, and what people wrote can't break it or the page", async (t) => {
  const { ping, call, ask, see, time } = await start(t);
  const empty = await ask("/status.xml");
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get("content-type"), "application/atom+xml; charset=utf-8");
  assert.match(await empty.text(), /^<\?xml version="1.0"[^]*<updated>1970-01-01T[^]*<\/feed>$/);

  const attack = `"'</title><script>alert(1)</script>]]>&amp;\u0001\u001b\ufffe`;
  await ping("internal-name", "fail", `Pay${attack}`);
  const sent = { title: `T${attack}`, text: `Hi 🎉${attack}`, state: "investigating" };
  assert.equal((await call("POST", "/incidents", { ...sent, affects: [`Pay${attack}`] }))[0], 201);
  time.now += HOUR;
  await call("PUT", "/incidents/1", { text: "Later", state: "identified" });
  const [feed, page] = [await see("/status.xml"), await see("/status")];
  const safe = "&quot;&#39;&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;]]&gt;&amp;amp;";
  assert.ok(feed.includes(`<title>Investigating: T${safe}</title>`));
  assert.ok(feed.includes(`<content>Hi 🎉${safe}\n\nAffects Pay${safe}</content>`));
  // oxlint-disable-next-line no-control-regex
  assert.doesNotMatch(feed, /[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/);
  assert.ok(feed.indexOf("Later") < feed.indexOf("Hi "), "newest first");
  assert.ok(feed.includes("<id>https://hoof.example/status#incident-1-2</id>"));
  assert.match(await see("/status"), /http-equiv="refresh" content="60; url=\/status"/);
  assert.ok(feed.includes(`<updated>${new Date(time.now).toISOString()}</updated>`));
  assert.ok(page.includes(`<h2>T${safe}`) && page.includes('href="/status.xml"'));
  for (const text of [feed, page]) assert.doesNotMatch(text, /<script|internal-name|secret/);
});

test("a form of another site can't publish an incident", async (t) => {
  const { store } = await start(t);
  const server = serve(store, new Alerts(store, []), "admin", new URL("https://hoof.example"));
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const answer = await fetch(`http://127.0.0.1:${port}/incidents`, {
    method: "POST",
    headers: { origin: "https://evil.example" },
    body: new URLSearchParams(INCIDENT),
  });
  assert.equal(answer.status, 403);
});

test("an older update isn't saved from an old page, also when it says the same as the latest", async (t) => {
  const { person } = await start(t);
  const { act, call } = await person("member");
  await act("/incidents", INCIDENT);
  await act("/incidents/1", { ...INCIDENT, text: "On it." });
  await call("PUT", "/incidents/1", { update: 1, text: "We looked." });
  const late = { ...INCIDENT, text: "On it.", update: "1", seen: "old" };
  assert.match(String((await act("/incidents/1", late))[1]), /Somebody else has changed this/);
  const [first] = (await call("GET", "/incidents"))[1].incidents[0].updates;
  assert.equal(first.text, "We looked.");
});
