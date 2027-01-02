import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { Checker } from "../src/checks.ts";
import { serve } from "../src/http.ts";
import { agentToken } from "../src/mcp.ts";
import { DEFAULTS, pause, resume } from "../src/rules.ts";
import { save, SHAPES, check, type Fields } from "../src/setup.ts";
import { Store } from "../src/store.ts";
import { nextRoom, preview } from "../src/watch.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  const project = await store.write(() => store.addProject("shop"));
  const url = new URL("https://hoof.example");
  const server = serve(store, new Alerts(store, []), "admin", url).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  /** Sends `count` events that arrive in the `minutes` before `time`. */
  const send = (time: number, count: number, message = "checkout.done", minutes = 50) =>
    store.write(() =>
      store.addEvents(
        project,
        Array.from({ length: count }, (_, index) => ({
          time: Math.floor(time - (index * minutes * MINUTE) / count),
          kind: "log" as const,
          level: "info",
          env: "production",
          message,
        })),
      ),
    );
  const add = async (given: Fields) => {
    const all = check(SHAPES.check, ["name"], { kind: "events", url: "checkout", ...given });
    return (await save(store, "check", all, { by: "Nick", now: Date.now() })).job.id;
  };
  const checker = new Checker(store);
  /** Runs a check now, and says how it is. */
  const look = async (id: number) => {
    const before = store.job(id)!;
    await store.write(() =>
      store.update(before, before.config, { ...before.state, due: Date.now() - 1 }, Date.now()),
    );
    for (let tries = 0; (store.job(id)?.state.due ?? 0) <= Date.now(); tries++) {
      if (tries > 1000) assert.fail("It never ran.");
      // One is counted at a time, and another one may be due too.
      await checker.run(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const { status, reason } = store.job(id)!.state;
    return [status, reason.replace(/\.( Last good run.*)?$/, "")];
  };
  const { port } = server.address() as AddressInfo;
  const login = { cookie: "", origin: `http://127.0.0.1:${port}` };
  const ask = async (path: string, form?: Record<string, string>) => {
    const response = await fetch(`${login.origin}${path}`, {
      redirect: "manual",
      headers: login,
      ...(form && { method: "POST", body: new URLSearchParams(form) }),
    });
    login.cookie ||= response.headers.get("set-cookie")?.split(";")[0] ?? "";
    return { to: response.headers.get("location"), text: await response.text() };
  };
  return { store, project, send, add, look, ask, port };
}

test("tells when events stop, and counts none that Hoofbeat or a job wrote", async (t) => {
  const { store, project, send, add, look } = await start(t);
  const now = Date.now();
  const id = await add({ name: "checkout stopped", minutes: 20 });
  assert.deepEqual(await look(id), ["failing", "No events in 20 minutes"]);
  // Its own runs and the note that it was added have the text too, and so does this job.
  await store.write(() =>
    store.ping(project, { job: "checkout", env: "production", state: "ok" }, now),
  );
  assert.equal((await look(id))[0], "failing");
  // Neither does a warning of its own count.
  await store.write(() =>
    store.addEvents(
      project,
      [
        {
          time: now - 5 * MINUTE,
          kind: "error",
          env: "production",
          level: "warning",
          message: "The certificate of checkout.example expires",
          data: { format: "check" },
        },
      ],
      { isOwn: true },
    ),
  );
  assert.equal((await look(id))[0], "failing");
  // What was just sent can still have others on their way.
  await send(now, 3, "Checkout.done", 0);
  assert.equal((await look(id))[0], "failing");
  await send(now - 5 * MINUTE, 3, "Checkout.done", 0);
  assert.equal((await look(id))[0], "ok");
  await store.flush();
  const [run] = await store.runs(store.job(id)!, 1);
  assert.deepEqual([...run!.numbers], [["events", 3]]);

  // Too many or too few, of one level, in another environment.
  const limits = { expect: "limits", least: 2, most: 4, url: "events:?text=checkout&level=info" };
  const other = await add({ name: "limits", ...limits });
  assert.equal((await look(other))[0], "ok");
  await send(now - 5 * MINUTE, 2);
  assert.deepEqual(await look(other), ["failing", "5 events in 1 hour, expected at most 4"]);
  const none = await add({ name: "limits", env: "staging", ...limits });
  assert.deepEqual(await look(none), ["failing", "No events in 1 hour, expected at least 2"]);
});

test("says nothing when Hoofbeat was down, or at a planned time", async (t) => {
  const { store, project, send, add, look } = await start(t);
  const id = await add({ name: "one", minutes: 20 });
  await store.write(() => store.meta("outage", String(Date.now() - 5 * MINUTE)));
  assert.equal((await look(id))[0], "new");
  await store.write(() => store.meta("outage", String(Date.now() - 22 * MINUTE)));
  assert.equal((await look(id))[0], "failing");
  // Closed until a moment ago.
  const time = new Date(Date.now() - 65 * MINUTE).toISOString().slice(0, 16);
  const closed = await add({
    name: "two",
    minutes: 20,
    schedule: "every 20 minutes",
    maintenance: `${time} for 1 hour`,
  });
  assert.equal((await look(closed))[0], "new");
  // It counts again as soon as 20 minutes are over, also when its schedule is slower.
  const opened = Date.parse(`${time}Z`) + HOUR;
  assert.equal(store.job(closed)?.state.due, opened + 21 * MINUTE);
  // Somebody ended the planned work early.
  const early = await add({ name: "early", minutes: 20, maintenance: `${time} for 3 hours` });
  await store.write(() => store.tick(Date.now()));
  // First it was planned to take longer.
  await add({ name: "early", maintenance: `${time} for 4 hours` });
  await store.write(() => store.tick(Date.now()));
  const until = Date.parse(`${time}Z`) + 4 * HOUR;
  assert.equal(store.job(early)?.state.quiet, until);
  await add({ name: "early", maintenance: null });
  assert.equal((await look(early))[0], "new");
  await store.write(() => store.tick(Date.now()));
  assert.equal((await look(early))[0], "new");
  // Somebody paused it, as the shop was closed.
  const paused = await add({ name: "paused", minutes: 20 });
  const before = store.job(paused)!;
  const again = resume(
    before.config,
    pause(before.config, before.state, "Sam", Date.now()),
    Date.now(),
    true,
  );
  await store.write(() => store.update(before, before.config, again, Date.now()));
  assert.equal((await look(paused))[0], "new");
  // Hoofbeat had to delete what came before.
  const cut = await add({ name: "three", minutes: 20 });
  await store.write(() => store.meta(`cut ${project}`, String(Date.now() - 5 * MINUTE)));
  assert.equal((await look(cut))[0], "new");
  // What is gone can't be the reason for too many.
  await send(Date.now() - 2 * MINUTE, 3, "checkout", 0);
  const most = await add({ name: "four", minutes: 20, expect: "limits", most: 2 });
  assert.equal((await look(most))[0], "failing");
  // Another trouble before that is over, so this one gets an alert of its own.
  const slow = store.job(most)!;
  const reason = "Counting the events took too long. Choose fewer minutes.";
  await store.write(() => store.update(slow, slow.config, { ...slow.state, reason }, Date.now()));
  assert.equal((await look(most))[0], "ok");
  assert.equal((await look(most))[0], "failing");
  // Notices itself that it was down.
  await store.write(() => store.meta("alive", String(Date.now() - 10 * MINUTE)));
  await store.write(() => store.tick(Date.now()));
  assert.ok(Date.now() - Number(store.meta("outage")) < MINUTE);
  // The clock was ahead, which looked like an outage.
  const ahead = store.job(id)!;
  const calm = Date.now() + DAY;
  await store.write(() => store.update(ahead, ahead.config, { ...ahead.state, calm }, Date.now()));
  await store.write(() => store.meta("outage", String(Date.now() + DAY)));
  await store.write(() => store.meta("pruned", String(Date.now() + DAY)));
  await store.write(() => store.meta(`cut ${project}`, String(Date.now() + DAY)));
  await store.write(() => store.meta("alive", String(Date.now() + DAY)));
  await store.write(() => store.tick(Date.now()));
  assert.ok(Number(store.meta("outage")) <= Date.now());
  assert.ok(Number(store.meta("pruned")) <= Date.now());
  assert.ok(store.cutUntil(project) <= Date.now());
  assert.ok(Number(store.job(id)?.state.calm) <= Date.now());
});

test("compares with the same time in the last weeks", async (t) => {
  const { store, send, add, look } = await start(t);
  const now = Date.now();
  const id = await add({ name: "usual", expect: "usual" });
  await send(now - 5 * MINUTE, 40);
  // Nobody knows yet what is usual.
  assert.equal((await look(id))[0], "ok");
  const weeks = [
    [40, 44, 50],
    [0, 0, 0], // A bad week doesn't count.
    [38, 42, 47],
    [36, 45, 52],
  ];
  for (const [week, counts] of weeks.entries())
    for (const [index, count] of counts.entries())
      await send(now - (week + 1) * 7 * DAY + (index - 1) * HOUR - 5 * MINUTE, count);
  assert.equal((await look(id))[0], "ok");
  store.run("DELETE FROM pending");
  await store.query("DELETE FROM events WHERE time > now()::TIMESTAMP - INTERVAL 1 DAY");
  await send(now - 5 * MINUTE, 3);
  assert.deepEqual(await look(id), [
    "failing",
    `Only 3 events in 1 hour, usually 36 to 45 at this time of the week`,
  ]);
  await send(now - 5 * MINUTE, 90);
  // That trouble is over, and too many are another one, with an alert of its own at once.
  const job = store.job(id)!;
  await store.write(() => store.update(job, { ...job.config, failures: 3 }, job.state, now));
  assert.equal((await look(id))[0], "ok");
  assert.ok(Number(store.job(id)?.state.due) < Date.now() + 6000);
  assert.equal(store.job(id)?.state.lastGood, job.state.lastGood);
  assert.equal(store.job(id)?.state.broke, undefined);
  assert.match(String((await look(id))[1]), /^93 events in 1 hour, usually 36 to 45/);
});

test("in a quiet hour, a drop is over when more arrive than before", async (t) => {
  const { store, send, add, look } = await start(t);
  const now = Date.now();
  for (const week of [1, 2, 3, 4])
    for (const hour of [0, 1, 2])
      await send(now - week * 7 * DAY + (hour - 1) * HOUR - 5 * MINUTE, 6);
  await send(now - 5 * MINUTE, 6);
  const id = await add({ name: "one", expect: "usual" });
  assert.equal((await look(id))[0], "ok");
  const job = store.job(id)!;
  for (const [still, status] of [
    [6, "failing"],
    [1, "ok"],
  ] as const) {
    const reason = `Only ${still} events in 1 hour, usually 60 to 70 at this time of the week`;
    const failing = { ...job.state, status: "failing" as const, reason };
    await store.write(() => store.update(store.job(id)!, job.config, failing, now));
    assert.equal((await look(id))[0], status);
  }
});

test("compares a day with the same weekday, and says nothing when there are usually none", async (t) => {
  const { send, add, look } = await start(t);
  const now = Date.now();
  const day = await add({ name: "day", expect: "usual", minutes: 1440 });
  const night = await add({ name: "night", expect: "usual", url: "night" });
  for (let week = 1; week <= 4; week++) {
    await send(now - week * 7 * DAY - 5 * MINUTE, 90);
    // The day after has none.
    await send(now - week * 7 * DAY - DAY - 5 * MINUTE, 1);
  }
  await send(now - 21 * DAY - 5 * MINUTE, 1, "night");
  await send(now - 5 * MINUTE, 9, "night");
  assert.equal((await look(night))[0], "ok");
  assert.match(String((await look(day))[1]), /^No events in 1 day, usually 90 at this time/);
});

test("leaves out closed hours and deleted weeks from what is usual", async (t) => {
  const { store, send, add, look } = await start(t);
  const now = Date.now();
  // Closed until an hour ago, each day. The windows just before are empty for that reason.
  const time = new Date(now - 13 * HOUR - 30 * MINUTE);
  const maintenance = `${time.getUTCMinutes()} ${time.getUTCHours()} * * * for 12 hours`;
  const id = await add({ name: "opening", expect: "usual", maintenance });
  const known = await add({ name: "kept", expect: "usual" });
  for (let week = 1; week <= 4; week++) {
    await send(now - week * 7 * DAY - 2 * MINUTE, 100);
    await send(now - week * 7 * DAY + 58 * MINUTE, 100);
  }
  assert.match(String((await look(id))[1]), /^No events in 1 hour, usually 100 at this time/);
  // What is left of the second week can't say what is usual.
  await store.prune(14, now);
  assert.equal((await look(known))[0], "ok");
  assert.equal(store.meta("pruned"), String(now - 14 * DAY));
});

test("a stop isn't over because there are usually none now", async (t) => {
  const { store, send, add, look } = await start(t);
  const now = Date.now();
  // Two weeks with none of them, which is as usual by now, and nothing at night.
  for (const week of [3, 4]) await send(now - week * 7 * DAY - 5 * MINUTE, 100);
  const ids = [
    await add({ name: "long", expect: "usual" }),
    await add({ name: "night", expect: "usual", url: "night" }),
  ];
  const reason = "No events in 1 hour, usually 36 to 45 at this time of the week";
  for (const id of ids) {
    assert.equal((await look(id))[0], "ok");
    const job = store.job(id)!;
    const failing = { ...job.state, status: "failing" as const, reason };
    await store.write(() => store.update(job, job.config, failing, now));
    assert.deepEqual(await look(id), ["failing", reason]);
  }
  // One of them isn't enough at an hour that usually has none.
  await send(now - 5 * MINUTE, 1);
  assert.equal((await look(ids[0]!))[0], "failing");
  await send(now - 5 * MINUTE, 90);
  assert.equal((await look(ids[0]!))[0], "ok");
  // A few aren't enough, also when nothing is known to compare with. As many as usual are.
  const night = store.job(ids[1]!)!;
  const few = { ...night.state, reason: "Only 3 events in 1 hour, usually 36 to 45" };
  await store.write(() => store.update(night, night.config, few, now));
  await send(now - 5 * MINUTE, 1, "night");
  assert.equal((await look(ids[1]!))[0], "failing");
  await send(now - 5 * MINUTE, 40, "night");
  assert.equal((await look(ids[1]!))[0], "ok");
  await store.write(() => store.update(night, night.config, night.state, now));
  // Another search didn't stop.
  await add({ name: "night", expect: "usual", url: "night", minutes: 30 });
  // It counts another number of minutes now, so 36 isn't what it needs.
  assert.equal((await look(ids[1]!))[0], "ok");
  // By the rule that there must be some, a night was a stop.
  const some = store.job(ids[1]!)!;
  const early = { ...some.state, reason: "No events in 1 hour" };
  await store.write(() => store.update(some, some.config, early, now));
  assert.equal((await look(ids[1]!))[0], "ok");
  await store.write(() => store.update(some, some.config, night.state, now));
  await add({ name: "night", expect: "usual", url: "other" });
  assert.equal((await look(ids[1]!))[0], "ok");
  // One open week isn't enough.
  const [from] = new Date(now - 8 * DAY).toISOString().split(".");
  const maintenance = `${from?.slice(0, 16)} for 48 hours`;
  await send(now - 7 * DAY - 5 * MINUTE, 90, "sale");
  await send(now - 14 * DAY - 5 * MINUTE, 90, "sale");
  await send(now - 5 * MINUTE, 1, "sale");
  const open = await add({ name: "open", expect: "usual", minutes: 240, url: "sale" });
  assert.equal((await look(open))[0], "failing");
  const closed = await add({
    name: "closed",
    expect: "usual",
    minutes: 240,
    url: "sale",
    maintenance,
  });
  assert.equal((await look(closed))[0], "ok");
});

test("names the deploy that can have stopped them", async (t) => {
  const { store, project, send, add, look } = await start(t);
  const now = Date.now();
  const time = now - 65 * MINUTE;
  const sent = { release: "v2", env: "production", time, commits: [] };
  await store.write(() => store.deploy(project, sent, now));
  await look(await add({ name: "one" }));
  const alerts = new Alerts(store, []);
  await store.write(() => alerts.group(Date.now()));
  assert.match(alerts.open()[0]?.jobs[0]?.deployed?.[0]?.text ?? "", /: v2/);
  // A fifth of the usual ones arrived, so they stopped after about a fifth of the time.
  for (const week of [1, 2]) await send(now - week * 7 * DAY - 5 * MINUTE, 100);
  await send(now - 300 * MINUTE, 20);
  const part = await add({ name: "part", minutes: 360, expect: "usual" });
  await look(part);
  assert.ok(Math.abs(now - 289 * MINUTE - Number(store.job(part)?.state.broke)) < MINUTE);
  // Some more arrive, but by far not as many as usual.
  await send(now - 5 * MINUTE, 45);
  assert.equal((await look(part))[0], "failing");
  await send(now - 5 * MINUTE, 25);
  assert.equal((await look(part))[0], "ok");
});

test("a slow count alerts only when it goes on", async (t) => {
  const { store, add, look } = await start(t);
  const id = await add({ name: "slow" });
  store.tally = () => Promise.reject(new Error("INTERRUPT Error: Interrupted!"));
  assert.equal((await look(id))[0], "new");
  const job = store.job(id)!;
  let now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  /** Tries again after so many minutes. */
  const later = (minutes: number) => {
    t.mock.timers.setTime((now += minutes * MINUTE));
    return look(id);
  };
  // Another one a day later has nothing to do with it.
  assert.equal((await later(1440))[0], "new");
  for (let tries = 0; tries < 5; tries++) assert.equal((await later(10))[0], "new");
  assert.equal(store.job(id)?.state.due, now + MINUTE);
  // What is known to have stopped stays so, and so does what was too much.
  const stopped = { ...job.state, status: "failing" as const, reason: "No events in 1 hour" };
  await store.write(() => store.update(job, job.config, stopped, now));
  assert.deepEqual(await later(10), ["failing", "No events in 1 hour"]);
  const many = { ...stopped, reason: "9 events in 1 hour, expected at most 4" };
  await store.write(() => store.update(job, job.config, many, now));
  assert.deepEqual(await later(1), ["failing", many.reason]);
  await store.write(() => store.update(job, job.config, job.state, now));
  store.tally = () => Promise.reject(new Error("Out of Memory Error: failed to allocate"));
  assert.match((await later(1)).join(), /^failing,Counting the events took too long/);
  await store.write(() => store.update(job, job.config, job.state, now));
  store.isCaughtUp = () => Promise.resolve(false);
  assert.match((await later(1)).join(), /^failing,The newest events can't be counted/);
});

test("counts errors, and an environment with a line break", async (t) => {
  const { store, project, add, look, ask } = await start(t);
  const send = (env: string, to = project) =>
    store.write(() =>
      store.addEvents(to, [
        { time: Date.now() - 5 * MINUTE, kind: "error", env, message: "timeout", data: { a: 1 } },
      ]),
    );
  await send("Production\n");
  const id = await add({ name: "errors", url: "events:?kind=error&text=timeout" });
  assert.equal((await look(id))[0], "ok");
  // Another project and environment are never guessed.
  await ask("/login", { name: "Sam", token: "admin" });
  const other = await store.write(() => store.addProject("api"));
  const link = async (query: string) => (await ask(`/events?${query}`)).text;
  await store.flush();
  assert.match(await link("text=timeout"), new RegExp(`env=production&(amp;)?project=${project}"`));
  const runs = [{ time: Date.now(), kind: "ping" as const, env: "staging", message: "backup" }];
  await store.write(() => store.addEvents(project, runs));
  await store.flush();
  assert.doesNotMatch(await link("text=backup"), /when these stop/);
  assert.match(await link("text=nothing"), /choose one project and environment/);
  await send("production", other);
  await store.flush();
  assert.match(await link("text=timeout"), /choose one project and environment/);
  assert.match(await link(`text=timeout&project=${other}`), /Tell me when these stop/);
});

test("shows before it is saved when it would have alerted", async (t) => {
  const { store, send, add, ask, port } = await start(t);
  const now = Date.now();
  // Twenty days, with six quiet hours three days ago.
  for (let hour = 0; hour < 480; hour++)
    if (hour < 72 || hour >= 78) await send(now - hour * HOUR - 5 * MINUTE, 2);
  await ask("/login", { token: "admin" });
  const { text: found } = await ask("/events?text=checkout&level=info");
  const link = /href="(\/checks\?[^"]*)">Tell me when these stop/.exec(found)?.[1] ?? "";
  const { text: page } = await ask(link.replaceAll("&amp;", "&"));
  assert.match(page, /value="events:\?text=checkout&amp;level=info"/);
  assert.match(page, /name="kind" value="events"/);
  const form = { kind: "events", url: "checkout", name: "", minutes: "60", expect: "some" };
  const { text } = await ask("/checks", { ...form, preview: "1" });
  assert.match(text, /It would have alerted once since/);
  assert.match(text, /No events in 1 hour/);
  assert.equal(store.jobs().length, 0);
  // Closed at that time.
  const id = await add({ name: "closed" });
  const job = store.job(id)!;
  assert.equal((await preview(store, job, now))?.alerts.length, 1);
  // What is usual is known after two weeks, not since the first event.
  const usual = { ...job, site: { ...job.site!, expect: "usual" as const } };
  const { since = 0 } = (await preview(store, usual, now)) ?? {};
  assert.ok(Math.abs(now - 6 * DAY - since) < 3 * HOUR);
  // Too many right before there are none are two alerts.
  await send(now - 78 * HOUR - 5 * MINUTE, 9);
  const limits = { expect: "limits" as const, least: 1, most: 5 };
  const both = await preview(store, { ...job, site: { ...job.site!, ...limits } }, now);
  assert.equal(both?.alerts.length, 2);
  // Three in a row, every 5 minutes, are within one hour.
  const failures = { ...job.config, failures: 3 };
  assert.equal((await preview(store, { ...job, config: failures }, now))?.alerts.length, 1);
  const from = new Date(now - 79 * HOUR).toISOString().slice(0, 16);
  const config = { ...job.config, maintenance: `${from} for 9 hours` };
  assert.equal((await preview(store, { ...job, config }, now))?.alerts.length, 0);
  assert.equal((await preview(store, { ...job, env: "staging" }, now))?.alerts.length, undefined);
  const { text: refused } = await ask("/checks", {
    kind: "http",
    url: "https://a.example",
    name: "",
    preview: "1",
  });
  assert.match(
    /role="alert"[^>]*>([^<]*)/.exec(refused)?.[1] ?? "",
    /Only a check of events can show this/,
  );

  const { to } = await ask("/checks", form);
  const saved = store.jobs().find(({ name }) => name === "checkout");
  assert.equal(to, `/jobs/${saved?.id}`);
  const { text: shown } = await ask(String(to));
  assert.match(shown, /href="\/events\?text=checkout&amp;project=\d+&amp;env=production"/);
  assert.match((await ask("/checks")).text, /checkout in 1 hour/);
  // An agent reads what is counted.
  const answer = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${agentToken("admin", "read")}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_job", arguments: { id: saved?.id } },
    }),
  });
  assert.match(await answer.text(), /events:\?text=checkout/);
});

test("an agent can change such a check, and still can't reach a private address with it", async (t) => {
  const { store } = await start(t);
  const agent = { by: "Agent", now: Date.now(), isAgent: true as const, allowPrivate: true };
  const change = async (given: Fields) =>
    (await save(store, "check", check(SHAPES.check, ["name"], { name: "a", ...given }), agent)).job
      .site;
  assert.equal((await change({ kind: "events", url: "checkout" }))?.publicOnly, undefined);
  assert.equal((await change({ minutes: 20 }))?.minutes, 20);
  // The address of a site can have a secret in it, which a search would show.
  const other = { name: "b", url: "https://a.example/?key=1" };
  await change(other);
  await assert.rejects(change({ name: "b", kind: "events" }), /needs its url too/);
  assert.equal((await change({ kind: "http", url: "http://10.0.0.1/" }))?.publicOnly, true);
});

test("finds the weekend, whatever the day is", () => {
  const maintenance = "*/15 * * * 1-5 for 10 minutes";
  const config = { ...DEFAULTS, maintenance, timezone: "UTC" };
  const monday = Date.parse("2026-12-28T00:00Z");
  assert.equal(nextRoom(config, 60, monday), monday + 5 * DAY - 5 * MINUTE + 61 * MINUTE);
});

test("a metric is looked at again when whole parts of 5 minutes are over", () => {
  const monday = Date.parse("2026-12-28T00:00Z");
  const again = (start: number, maintenance?: string) => {
    const config = { ...DEFAULTS, timezone: "UTC", ...(maintenance && { maintenance }) };
    return (nextRoom(config, 10, monday + start * MINUTE, true)! - monday) / MINUTE;
  };
  assert.equal(again(0), 11);
  assert.equal(again(0.1), 16);
  assert.equal(again(4.9), 16);
  // It ends at 0:12. Another one that begins before it looks again is in its way too.
  assert.equal(again(0, "5 0 * * * for 7 minutes"), 26);
  assert.equal(again(0, "15 0 * * * for 5 minutes"), 31);
  assert.equal(again(0, "16 0 * * * for 5 minutes"), 11);
});

test("refuses a search or limits that can't be right", async (t) => {
  const { add } = await start(t);
  const wrong = async (given: Fields, words: RegExp) =>
    assert.rejects(add({ name: "wrong", ...given }), words);
  await wrong({ minutes: 7 }, /must fit into a day/);
  await wrong({ expect: "limits" }, /the least or the most/);
  await wrong({ least: 5 }, /need limits/);
  await wrong({ schedule: "0 10 * * *" }, /Count at least as often/);
  await wrong({ most: 0 }, /need limits/);
  await wrong({ expect: "limits", least: 5, most: 4 }, /the least or the most/);
  await wrong({ url: "events:?kind=ping" }, /Only the kinds error and log/);
  await wrong({ url: "events:?env=staging" }, /can have text, kind, service and level/);
  assert.ok(await add({ name: "all", url: "events:" }));
  // It would never find a day without closed hours.
  const maintenance = "0 20 * * * for 12 hours";
  await wrong({ minutes: 1440, maintenance }, /leaves no time that is long enough/);
  assert.ok(await add({ name: "nights", minutes: 360, maintenance }));
  await wrong({ minutes: 5, maintenance: "* * * * * for 1 minute" }, /leaves no time/);
  await wrong({ minutes: 720, maintenance }, /leaves no time that is long enough/);
});
