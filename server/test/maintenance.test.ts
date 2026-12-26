import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import {
  DEFAULTS,
  maintenanceOf,
  newJob,
  onOutage,
  onPing,
  onTick,
  pause,
  resume,
  windowsOf,
  type JobConfig,
  type JobState,
  type PingInput,
} from "../src/rules.ts";
import { Store } from "../src/store.ts";

const at = (iso: string) => Date.parse(iso);
const MINUTE = 60_000;

test("maintenance is read in the time zone of the job, once or repeating", () => {
  const next = (maintenance: string, now: string, timezone = "UTC") => {
    const found = maintenanceOf({ ...DEFAULTS, maintenance, timezone }, at(now));
    return found && [found.from, found.until].map((time) => new Date(time).toISOString());
  };
  const sunday = "0 2 * * 0 for 2 hours";
  const first = ["2026-01-04T02:00:00.000Z", "2026-01-04T04:00:00.000Z"];
  assert.deepEqual(next(sunday, "2026-01-01T00:00Z"), first);
  assert.deepEqual(next(sunday, "2026-01-04T03:59Z"), first);
  assert.equal(next(sunday, "2026-01-04T04:00Z")?.[0], "2026-01-11T02:00:00.000Z");
  assert.equal(next(sunday, "2026-01-01T00:00Z", "Asia/Tokyo")?.[0], "2026-01-03T17:00:00.000Z");
  const once = "2026-07-31T22:00 for 90 minutes";
  assert.deepEqual(next(once, "2026-01-01T00:00Z", "Europe/Amsterdam"), [
    "2026-07-31T20:00:00.000Z",
    "2026-07-31T21:30:00.000Z",
  ]);
  assert.equal(next(once, "2026-08-01T00:00Z"), undefined);
  // The next of several, and of two that are open the one that ends last.
  assert.deepEqual(next(`${once}; ${sunday}`, "2026-01-01T00:00Z"), first);
  const both = "0 2 * * 0 for 2 hours\n0 3 * * 0 for 5 hours";
  assert.equal(next(both, "2026-01-04T03:30Z")?.[1], "2026-01-04T08:00:00.000Z");

  for (const wrong of [
    "tonight",
    "0 2 * * 0",
    "0 2 * * for 2 hours",
    "0 2 30 2 * for 2 hours",
    "Sat Jan 31 2026 22:00 for 2 hours",
    "Jan 31 2026 22:00 UTC for 2 hours",
    "2026-02-30T22:00 for 2 hours",
    "0 2 * * 0 for 0 hours",
    "0 2 * * 0 for 169 hours",
    "0 2 * * 0 for 2 days",
    `${sunday}; soon`,
  ])
    assert.throws(() => windowsOf({ ...DEFAULTS, maintenance: wrong }, at("2026-01-01")), wrong);
});

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("shop"));
  const time = { now: at("2026-01-04T00:00Z") };
  const sent: string[] = [];
  const channel = {
    name: "test",
    send: ({ event }: { event: string }) => Promise.resolve(void sent.push(event)),
  };
  const alerts = new Alerts(store, [channel]);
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
  const api = async (method: string, path: string, body?: object) => {
    const answer = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    });
    // oxlint-disable-next-line typescript/no-explicit-any
    return [answer.status, (await answer.json()) as any] as const;
  };
  /** Moves the clock in steps of half a minute, or Hoofbeat would think that it was down. */
  const until = async (iso: string) => {
    for (; time.now < at(iso); time.now += MINUTE / 2) {
      await store.write(() => store.tick(time.now));
      await store.write(() => alerts.group(time.now));
      await alerts.deliver(time.now);
    }
  };
  const status = async () => (await (await fetch(`${origin}/status`)).text()).replace(/\s+/g, " ");
  return { origin, store, api, until, status, sent, time };
}

type Step = PingInput["state"] | "pause" | "resume" | { maintenance?: string } | { down: string };
/** Plays pings and changes against the clock, and says when the job became late, failing or well. */
function play(given: Partial<JobConfig>, steps: [string, Step, string?][], end: string) {
  let config = { ...DEFAULTS, ...given };
  let now = at(`2026-01-${steps[0]?.[0]}Z`);
  let state = newJob(config, now);
  const seen: string[] = [];
  const next = (after: JobState, time = now) => {
    if (after.status !== state.status)
      seen.push(`${new Date(time).toISOString().slice(8, 16)} ${after.status}`);
    state = after;
  };
  const left = [...steps];
  let down = 0;
  for (; now <= at(`2026-01-${end}Z`); now += MINUTE / 2) {
    while (left[0] && at(`2026-01-${left[0][0]}Z`) <= now) {
      const [time, step, run] = left.shift() as (typeof steps)[0];
      if (step === "pause") next(pause(config, state, "Sam", now));
      else if (step === "resume") next(resume(config, state, now));
      else if (typeof step === "string")
        next(
          onPing(config, state, { state: step, ...(run && { run }) }, at(`2026-01-${time}Z`)),
          at(`2026-01-${time}Z`),
        );
      else if ("down" in step) {
        const back = at(`2026-01-${step.down}Z`);
        down = now;
        now = back;
      } else config = { ...config, maintenance: step.maintenance };
    }
    if (down) next(onOutage(config, state, down - MINUTE, now));
    down = 0;
    next(onTick(config, state, now));
  }
  return seen;
}
const NIGHTLY = "0 2 * * * for 2 hours";
const ONCE = "2026-01-04T02:00 for 2 hours";

test("what goes wrong during a maintenance doesn't count", () => {
  const hourly = { maintenance: NIGHTLY, schedule: "0 * * * *" };
  const during = play(
    hourly,
    [
      ["04T01:00", "ok"],
      ["04T02:00", "fail"],
      ["04T03:59:59", "fail"],
      ["04T04:00", "ok"],
      ["04T05:00", "fail"],
    ],
    "04T05:01",
  );
  assert.deepEqual(during, ["04T01:00 ok", "04T05:00 failing"]);
  // A slot at its very end counts.
  assert.deepEqual(play(hourly, [["04T01:00", "ok"]], "04T04:30"), [
    "04T01:00 ok",
    "04T04:05 late",
  ]);

  // A run that should start then, or never finished: one from before it, and one from during it.
  const slot = { maintenance: ONCE, schedule: "30 2 * * *", limit: 3600 };
  assert.deepEqual(play(slot, [["04T01:00", "log"]], "05T02:34"), []);
  const open = play(
    { maintenance: NIGHTLY, limit: 3600 },
    [
      ["04T01:50", "run", "a"],
      ["04T03:00", "run", "b"],
    ],
    "04T12:00",
  );
  assert.deepEqual(open, []);
});

test("what was wrong before a maintenance is still wrong after it", () => {
  const monthly = { schedule: "0 1 4 * *", maintenance: NIGHTLY };
  assert.deepEqual(play(monthly, [["04T01:00", "fail"]], "06T00:00"), ["04T01:00 failing"]);
  // A good run counts at any time.
  const well: [string, Step][] = [
    ["04T01:00", "fail"],
    ["04T03:00", "ok"],
  ];
  assert.deepEqual(play(monthly, well, "06T00:00"), ["04T01:00 failing", "04T03:00 ok"]);
  // Bad runs are counted across it.
  const twice: [string, Step][] = [
    ["04T05:00", "fail"],
    ["05T05:00", "fail"],
  ];
  const daily = { schedule: "0 5 * * *", failures: 2, maintenance: NIGHTLY };
  assert.deepEqual(play(daily, twice, "05T06:00"), ["05T05:00 failing"]);

  // It was due before it, and the grace ran out during it, or runs out later.
  const missed = { schedule: "30 1 * * *", grace: 3600, maintenance: NIGHTLY };
  assert.deepEqual(play(missed, [["04T01:00", "log"]], "04T12:00"), ["04T04:00 late"]);
  const patient = { ...missed, grace: 5 * 3600 };
  assert.deepEqual(play(patient, [["04T01:00", "log"]], "04T12:00"), ["04T06:30 late"]);
  // That is one miss, and those during it are none.
  const often = { schedule: "*/5 * * * *", failures: 3, maintenance: NIGHTLY };
  assert.deepEqual(play(often, [["04T01:50", "ok"]], "04T05:00"), ["04T01:50 ok", "04T04:10 late"]);
});

test("an interval begins again after a maintenance, once until the next run", () => {
  const late = (hours: number, last: string, more: Partial<JobConfig> = {}) =>
    play(
      { schedule: `every ${hours} hours`, maintenance: NIGHTLY, ...more },
      [[last, "ok"]],
      "08T12:00",
    )[1];
  assert.equal(late(1, "04T01:00"), "04T05:05 late");
  assert.equal(late(3, "04T01:30"), "04T07:05 late");
  // It would never be late if that happened every night.
  assert.equal(late(23, "04T01:00"), "05T04:05 late");
  assert.equal(late(24, "04T01:00", { failures: 3 }), "07T04:05 late");
  // One miss before it, and then a whole interval.
  assert.equal(late(1, "04T00:55", { failures: 2 }), "04T05:05 late");
  // Some that overlap or follow directly are one.
  const both = `${NIGHTLY}; 0 4 * * * for 2 hours; 30 5 * * * for 2 hours`;
  assert.equal(late(1, "04T01:30", { maintenance: both }), "04T08:35 late");
  // A run ends that.
  const well = play(
    { schedule: "every 23 hours", maintenance: NIGHTLY },
    [
      ["04T01:00", "ok"],
      ["05T01:00", "ok"],
    ],
    "06T12:00",
  );
  assert.deepEqual(well, ["04T01:00 ok", "06T04:05 late"]);
});

test("a maintenance ends when its setting says so, however often that changes", () => {
  const seen = (schedule: string, steps: [string, Step][], end: string) =>
    play({ schedule, maintenance: ONCE }, [["04T01:55", "ok"], ...steps], end).slice(1);
  for (const [schedule, expected] of [
    ["every 10 minutes", ["04T03:45 late"]],
    ["*/10 * * * *", ["04T03:35 late"]],
  ] as const) {
    // It ends early.
    const early: [string, Step][] = [["04T03:30", { maintenance: "" }]];
    assert.deepEqual(seen(schedule, early, "04T06:00"), expected);
    // It takes longer, and then ends early.
    const longer: [string, Step][] = [
      ["04T03:00", { maintenance: "2026-01-04T02:00 for 9 hours" }],
    ];
    assert.deepEqual(seen(schedule, longer, "04T11:04"), []);
    assert.deepEqual(seen(schedule, [...longer, ...early], "04T06:00"), expected);
    // Another one for later changes nothing now.
    const later: [string, Step][] = [
      ["04T03:00", { maintenance: `${ONCE}; 2026-01-31T22:00 for 1 hour` }],
    ];
    assert.equal(seen(schedule, later, "04T04:04").length, 0);
    assert.equal(seen(schedule, later, "04T04:20").length, 1);
  }
  // It is entered late, after a slot that it covers, or a run that it may have stopped.
  const slot = { schedule: "30 2 * * *", grace: 7200, limit: 3600 };
  const steps: [string, Step, string?][] = [
    ["04T01:00", "log"],
    ["04T03:30", { maintenance: `${ONCE}; 2026-01-04T03:00 for 2 hours` }],
  ];
  assert.deepEqual(play(slot, steps, "05T04:00"), []);
  // A hanging run from the time of a later one is still told.
  const hangs: [string, Step][] = [
    ["04T02:30", "run"],
    ["04T02:40", { maintenance: "0 2 5 * * for 2 hours" }],
  ];
  assert.deepEqual(play({ limit: 3600 }, hangs, "04T04:00"), ["04T03:30 failing"]);
});

test("a pause and an outage of Hoofbeat's know about a maintenance", () => {
  const slow = { schedule: "every 3 hours", maintenance: ONCE };
  const seen = (steps: [string, Step][], given: Partial<JobConfig> = slow) =>
    play(given, [["04T01:30", "ok"], ...steps], "05T12:00").at(-1);
  assert.equal(seen([]), "04T07:05 late");
  assert.equal(seen([["04T01:55", { down: "04T04:01" }]]), "04T07:05 late");
  assert.equal(seen([["04T01:55", { down: "04T03:00" }]]), "04T07:05 late");
  // It was due after the maintenance, but still in the outage.
  const quick = { schedule: "every 10 minutes", maintenance: ONCE };
  assert.equal(
    seen(
      [
        ["04T01:40", "ok"],
        ["04T01:50", "ok"],
        ["04T01:55", "ok"],
        ["04T03:00", { down: "04T05:00" }],
      ],
      quick,
    ),
    "04T05:15 late",
  );
  const paused: [string, Step] = ["04T01:45", "pause"];
  assert.equal(seen([paused, ["04T04:10", "resume"]]), "04T07:05 late");
  assert.equal(seen([paused, ["04T03:10", "resume"]]), "04T07:05 late");
  // It ended early while it was paused, or before.
  const early: [string, Step] = ["04T03:00", { maintenance: "" }];
  assert.equal(seen([paused, early, ["04T03:10", "resume"]]), "04T06:05 late");
  assert.equal(seen([early]), "04T06:05 late");
  // It was moved just after it began.
  assert.equal(
    seen([["04T02:01", { maintenance: "2026-01-04T02:30 for 2 hours" }]]),
    "04T07:35 late",
  );
  // An outage during it doesn't hide what was missed before it.
  const before = { schedule: "57 * * * *", failures: 2, maintenance: ONCE };
  assert.equal(seen([["04T02:50", { down: "04T03:10" }]], before), "04T05:02 late");
  // An outage that hid nothing doesn't give a dead job more time.
  const daily = { schedule: "every 24 hours", maintenance: NIGHTLY };
  assert.equal(seen([["05T00:00", { down: "05T00:02" }]], daily), "05T04:05 late");
});

test("a job is quiet during its maintenance, and the status page says so", async (t) => {
  const { store, api, until, status, sent, time } = await start(t);
  const job = { name: "export", schedule: "every 10 minutes", grace: 60 };
  const maintenance = "0 2 * * 0 for 2 hours";
  const [refused, { error }] = await api("PUT", "/jobs", { ...job, maintenance: "tonight" });
  assert.equal(refused, 400);
  assert.match(error, /"tonight" is not a time for maintenance/);
  assert.equal((await api("PUT", "/jobs", { ...job, maintenance, public: "Export" }))[0], 201);
  const ping = (state: "ok" | "fail") =>
    store.write(() => store.ping(1, { job: "export", env: "production", state }, time.now));
  const now = () => store.jobs()[0]?.state.status;

  await until("2026-01-04T00:05Z");
  const words = /Planned maintenance from 4 Jan, 02:00 UTC until 4 Jan, 04:00 UTC\./;
  assert.match(await status(), words);
  assert.match(await status(), />Working</);
  for (
    ;
    time.now < at("2026-01-04T02:00Z");
    await until(new Date(time.now + 600_000).toISOString())
  )
    await ping("ok");
  await ping("fail");
  assert.match(await status(), />Maintenance</);
  assert.match(await status(), words);
  await until("2026-01-04T04:05Z");
  assert.deepEqual([now(), sent], ["ok", []]);
  assert.match(await status(), />Working</);
  // It is over at once when the setting is changed.
  await api("PUT", "/jobs", { name: "export", maintenance: "0 4 * * * for 5 hours" });
  await ping("fail");
  assert.equal(now(), "ok");
  await api("PUT", "/jobs", { name: "export", maintenance: null });
  await ping("fail");
  assert.equal(now(), "failing");
});

test("planning work keeps the tools of an MCP server to compare with after it", async (t) => {
  const { store, api } = await start(t);
  const check = { name: "agents", url: "https://mcp.example/", kind: "mcp" };
  const [made, { error }] = await api("PUT", "/checks", check);
  assert.equal(made, 201, error);
  const tools = () => store.rows("SELECT tools FROM check_state")[0]?.["tools"];
  await store.write(() => store.run("UPDATE check_state SET tools = ?", '[["find","1"]]'));
  const due = store.jobs()[0]?.state.due;
  await api("PUT", "/checks", { ...check, maintenance: "0 2 * * 0 for 2 hours" });
  assert.equal(store.jobs()[0]?.state.due, due, "it could send an order again");
  assert.equal(tools(), '[["find","1"]]');
  await api("PUT", "/checks", { ...check, url: "https://other.example/" });
  assert.notEqual(tools(), '[["find","1"]]');
});

test("a clock that steps back in a maintenance changes nothing", async (t) => {
  const { store, api, until } = await start(t);
  const jobs = { "every 1 hour": "every", "58 1 * * *": "daily" };
  for (const [schedule, name] of Object.entries(jobs))
    await api("PUT", "/jobs", { name, schedule, maintenance: "0 2 * * 0 for 2 hours" });
  const states = () => store.jobs().map(({ name, state }) => `${name} ${state.status}`);
  await until("2026-01-04T00:59Z");
  await store.write(() =>
    store.ping(1, { job: "every", env: "production", state: "ok" }, at("2026-01-04T01:30Z")),
  );
  await until("2026-01-04T03:00Z");
  await store.write(() => store.tick(at("2026-01-04T02:59Z")));
  await until("2026-01-04T04:01Z");
  assert.deepEqual(states(), ["daily late", "every ok"]);
  await until("2026-01-04T05:06Z");
  assert.deepEqual(states(), ["daily late", "every late"]);
});

test("a check runs again when its maintenance ends, unless it could place an order twice", async (t) => {
  const { store, api, until, time } = await start(t);
  const maintenance = "0 2 * * 0 for 2 hours";
  const url = "https://home.example/";
  for (const method of ["GET", "POST"]) {
    const check = { name: method, url, method, schedule: "every 1 day" };
    const [made, { error }] = await api("PUT", "/checks", check);
    assert.equal(made, 201, error);
  }
  const due = () => store.jobs().map(({ state }) => state.due);
  const ping = (more: object) =>
    store.write(() => {
      for (const job of ["GET", "POST"])
        store.ping(1, { job, env: "production", state: "fail", isCheck: true, ...more }, time.now);
    });
  await until("2026-01-04T00:30Z");
  await ping({ isExcused: true });
  assert.equal(store.jobs()[0]?.state.status, "new");
  const next = at("2026-01-05T00:30Z");
  // Planning it runs nothing.
  for (const name of ["GET", "POST"]) await api("PUT", "/checks", { name, maintenance });
  await until("2026-01-04T02:30Z");
  assert.deepEqual(due(), [next, next]);
  await ping({});
  assert.deepEqual(
    store.jobs().map(({ state }) => state.status),
    ["new", "new"],
  );
  await until("2026-01-04T04:00:30Z");
  assert.deepEqual(due(), [at("2026-01-04T04:00Z"), at("2026-01-05T02:30Z")]);
});

test("a ping can't set maintenance, or take it away", async (t) => {
  const { store, api, origin } = await start(t);
  const maintenance = "0 2 * * 0 for 2 hours";
  await api("PUT", "/jobs", { name: "export", maintenance });
  const key = store.projects()[0]?.keys[0]?.key;
  for (const given of ["", "0 3 * * 0 for 9 hours"]) {
    const query = new URLSearchParams({ schedule: "every 1 hour", maintenance: given });
    assert.equal((await fetch(`${origin}/p/${key}/export?${query.toString()}`)).status, 202);
  }
  assert.equal(store.jobs()[0]?.config.schedule, "every 1 hour");
  assert.equal(store.jobs()[0]?.config.maintenance, maintenance);
});
