import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Agenda } from "agenda";
import { DelayedError, Queue, Worker } from "bullmq";
import nodeCron from "node-cron";
import nodeSchedule from "node-schedule";
import { DEFAULTS, nextDue } from "../../../server/src/rules.ts";
import { addStep, capture, setUser } from "../src/index.ts";
import { watch as watchAgenda } from "../src/agenda.ts";
import { watch as watchWorker } from "../src/bullmq.ts";
import { once as runOnce } from "../src/jobs.ts";
import { watch as watchCron } from "../src/node-cron.ts";
import { watch as watchSchedule } from "../src/node-schedule.ts";
import { errors, pings, requests, until } from "./receiver.ts";

const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
const isDone = (count: number) => () =>
  requests.filter(({ body }) => ["ok", "fail"].includes(body.state)).length >= count;
const states = async () => (await pings()).map(({ job, state }) => [job, state]);

/** What is printed while `work` runs. */
async function printed(work: () => unknown): Promise<string> {
  const { warn } = console;
  let text = "";
  console.warn = (line: string) => (text += `${line}\n`);
  try {
    await work();
  } finally {
    console.warn = warn;
  }
  return text;
}

test("node-schedule: a job runs, and its schedule and timezone are sent", async () => {
  const schedule = watchSchedule(nodeSchedule);
  const spec = { rule: "* * * * * *", tz: "Europe/Amsterdam" };
  let runs = 0;
  const text = await printed(async () => {
    const job = schedule.scheduleJob("every second", spec, function (this: any, at: Date) {
      assert.ok(at instanceof Date);
      assert.equal(this, job);
      runs++;
      throw new Error("no disk");
    });
    const caught: unknown[] = [];
    job.on("error", (error: Error) => caught.push(error.message));
    await until(isDone(1));
    job.cancel();
    await sleep(50);
    assert.equal(caught[0], "no disk", "node-schedule still hears about it");
  });
  assert.ok(runs >= 1);
  assert.match(text, /every second: can't use the schedule "\* \* \* \* \* \*"/);
  assert.deepEqual((await states()).slice(0, 2), [
    ["every second", "run"],
    ["every second", "fail"],
  ]);
  assert.equal((await errors())[0]?.["hoofbeat.job"], "every second");
});

test("node-schedule: every way to write a schedule", async () => {
  const schedule = watchSchedule(nodeSchedule);
  const { RecurrenceRule, Range } = nodeSchedule;
  const rule = new RecurrenceRule();
  Object.assign(rule, { minute: [0, new Range(10, 40, 10)], hour: new Range(9, 17), month: 0 });
  Object.assign(rule, { tz: "Asia/Tokyo" });
  const cases: [string, any, string | undefined, string | undefined][] = [
    ["cron", "0 2 * * *", "0 2 * * *", own],
    ["seconds", "30 0 2 ? * 1", "0 2 * * 1", own],
    ["rule", rule, "0,10-39/10 9-17/1 * 1 *", "Asia/Tokyo"],
    ["object", { hour: 14, minute: 30, dayOfWeek: 0 }, "30 14 * * 0", own],
    ["date", new Date(Date.now() + 60_000), "", undefined],
    ["text date", new Date(Date.now() + 60_000).toISOString(), "", undefined],
    ["two days", { date: 1, dayOfWeek: 1, hour: 1, minute: 1 }, "", undefined],
    ["ends", { rule: "0 2 * * *", end: new Date(Date.now() + 1e10) }, "", undefined],
  ];
  const text = await printed(async () => {
    for (const [name, spec, expected, timezone] of cases) {
      requests.length = 0;
      const job = schedule.scheduleJob(name, spec, () => {});
      await job.invoke();
      job.cancel();
      const [run] = await pings();
      assert.deepEqual([run.job, run.schedule, run.timezone], [name, expected, timezone]);
    }
  });
  assert.equal(text.trim().split("\n").length, 2, text);

  requests.length = 0;
  const job = schedule.scheduleJob("moved", "0 2 * * *", () => {});
  schedule.rescheduleJob(job, "0 3 * * *");
  await job.invoke();
  schedule.rescheduleJob(job, new Date(Date.now() + 60_000));
  await job.invoke();
  job.cancel();
  const [first, , second] = await pings();
  assert.equal(first.schedule, "0 3 * * *");
  assert.equal(second.schedule, "", "the server forgets the schedule that it had");
});

test("the server expects each run when the library starts it", async () => {
  const schedule = watchSchedule(nodeSchedule);
  const cron = watchCron(nodeCron);
  const all =
    "0/15 * * * *|5/10 8-18/2 * * *|0 2 1/10 * *|0 2 * 2/5 *|0 2 * * 1/2|0 2 * * fri-7|0 2 * * 5L|@daily";
  const both =
    "0 2 1 * 1|0 2 31 1-3 0,3|0 2 1-31 * 1|0 2 1 * 1-7|0 2 1 * 0-6|0 2 * * 1#2|0 2 L * *";
  const own =
    "0 2 * * Monday-Friday|0 2 * november,December *|*/20 22-2 * * *|0 2 * * fri-mon|0 2 */2 * *";
  // What people have reads these as a star, because of its cron-parser 4. Here it has 5, which
  // doesn't: see pnpm-workspace.yaml.
  const stars: Record<string, string> = { "0 2 1-31 * 1": "0 2 * * 1", "0 2 1 * 1-7": "0 2 1 * *" };
  const next = async (at: Date | null | undefined) => {
    const [run] = await pings();
    const config = { ...DEFAULTS, schedule: run.schedule, timezone: "Asia/Tokyo" };
    assert.ok(run.schedule, "it could be used");
    assert.equal(nextDue(config, Date.now()), at?.getTime(), `${run.schedule}`);
    requests.length = 0;
  };
  const text = await printed(async () => {
    for (const rule of `${all}|${both}`.split("|")) {
      const job = schedule.scheduleJob(rule, { rule, tz: "Asia/Tokyo" }, () => {});
      await job.invoke();
      if (stars[rule]) nodeSchedule.rescheduleJob(job, { rule: stars[rule], tz: "Asia/Tokyo" });
      await next(job.nextInvocation());
      job.cancel();
    }
    for (const rule of `${own}|${both}`.split("|")) {
      const task = cron.schedule(rule, () => {}, { name: rule, timezone: "Asia/Tokyo" });
      await task.execute();
      await next(task.getNextRun());
      await task.destroy();
    }
  });
  assert.equal(text, "");
});

test("a schedule that the server would refuse is told, and takes the old one away", async () => {
  const schedule = watchSchedule(nodeSchedule);
  const each = (count: number) => [...Array(count).keys()].join();
  const long = `${each(60)} ${each(24)} * * *`;
  for (const rule of ["*/90 * * * *", "0 2 */2 * 1", long]) {
    requests.length = 0;
    const text = await printed(async () => {
      const job = schedule.scheduleJob(rule, rule, () => {});
      await job.invoke();
      job.cancel();
    });
    assert.ok(text.includes(`can't use the schedule "${rule}"`), text);
    assert.equal((await pings())[0].schedule, "");
  }
});

test("node-schedule: a job without a name, or a generator, still runs", async () => {
  const schedule = watchSchedule(nodeSchedule);
  let runs = 0;
  const text = await printed(async () => {
    const one = schedule.scheduleJob("0 2 * * *", () => runs++);
    const two = schedule.scheduleJob("generator", "0 2 * * *", function* (): any {
      yield runs++;
    });
    await one.invoke();
    await two.invoke();
    one.cancel();
    two.cancel();
  });
  assert.equal(runs, 2);
  assert.match(text, /a job without a name: not watched/);
  assert.deepEqual(await pings(), []);
});

test("node-cron: a job runs with its result, schedule and timezone", async () => {
  const cron = watchCron(nodeCron);
  const options = { name: "report", timezone: "America/New_York" };
  const task = cron.schedule("0 2 * * *", async ({ execution }) => execution?.reason, options);
  assert.equal(await task.execute(), "invoked");
  await task.destroy();
  const [run, end] = await pings();
  assert.deepEqual(
    [run.job, run.schedule, run.timezone],
    ["report", "0 2 * * *", options.timezone],
  );
  assert.equal(end.state, "ok");

  requests.length = 0;
  const failing = cron.createTask(
    "0 2 * * *",
    () => {
      throw new Error("no disk");
    },
    { name: "failing" },
  );
  await assert.rejects(failing.execute(), /no disk/);
  await failing.destroy();
  assert.equal((await pings())[0].timezone, own);
  assert.equal((await errors()).length, 1);

  requests.length = 0;
  const late = cron.schedule("0 2 * * *", () => {}, { name: "late", maxRandomDelay: 600_500 });
  await late.execute();
  await late.destroy();
  assert.equal((await pings())[0].grace, 901, "the delay comes on top of the usual 300 seconds");

  requests.length = 0;
  const text = await printed(async () => {
    const live = cron.schedule("* * * * * *", () => {}, { name: "live" });
    await until(isDone(1));
    await live.destroy();
    const nameless = cron.schedule("0 2 * * *", () => 7);
    assert.equal(await nameless.execute(), 7);
    await nameless.destroy();
  });
  assert.match(text, /live: can't use the schedule/);
  assert.deepEqual((await states()).slice(0, 2), [
    ["live", "run"],
    ["live", "ok"],
  ]);
});

test("node-cron: a task in a file of its own is found as without Hoofbeat", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat cron-"));
  t.after(() => rmSync(folder, { recursive: true }));
  writeFileSync(join(folder, "task.mjs"), 'export const task = () => "from the file";');
  const load = (name: string) => JSON.stringify(import.meta.resolve(name));
  const code = `
    import cron from ${load("node-cron")};
    import { watch } from ${load("../src/node-cron.ts")};
    const task = watch(cron).createTask("0 2 * * *", "./task.mjs", { name: "file" });
    await task.start();
    console.log(await task.execute());
    await task.destroy();
    process.exit();`;
  writeFileSync(join(folder, "main.mjs"), code);
  const { stdout, stderr } = spawnSync(process.execPath, [join(folder, "main.mjs")], {
    encoding: "utf8",
    timeout: 20_000,
  });
  assert.equal(stdout.trim(), "from the file", stderr);
  assert.match(stderr, /file: not watched/);
});

test("node-cron 3 is not supported: it says so, and changes nothing", async () => {
  const old = { schedule: () => 7, validate: () => true };
  const text = await printed(() => assert.equal(watchCron(old), old));
  assert.match(text, /only version 4 is supported/);
});

/** Keeps the jobs in memory, as Agenda's own backends keep them in a database. */
function memory() {
  const jobs = new Map<string, any>();
  const save = async (job: any) => {
    const saved = { ...job, _id: job._id ?? String(jobs.size + 1) };
    jobs.set(saved._id, saved);
    return { ...saved };
  };
  const repository = new Proxy(
    {
      saveJob: save,
      saveJobState: async (job: any) => {
        await save(job);
      },
      getQueueSize: async () => jobs.size,
      getNextJobToRun: async (name: string, until: Date) => {
        const due = [...jobs.values()].find(
          (job) => job.name === name && !job.lockedAt && job.nextRunAt && job.nextRunAt <= until,
        );
        return due && save({ ...due, lockedAt: new Date() });
      },
    } as Record<string, any>,
    { get: (all, name: string) => all[name] ?? (async () => 0) },
  );
  return { name: "memory", repository, connect: async () => {}, disconnect: async () => {} };
}

test("Agenda: repeated jobs are watched, and others only report errors", async () => {
  const agenda = new Agenda({ backend: memory(), processEvery: 50 } as never);
  agenda.define("before", async () => {}); // Also those that were defined earlier.
  watchAgenda(agenda);
  agenda.define("report", async () => {});
  agenda.define("with callback", (_job: unknown, done: (error?: Error) => void) => done());
  agenda.define("mail", (_job: unknown, done: (error?: Error) => void) => {
    setUser(5);
    done(new Error("refused"));
  });
  const failed: string[] = [];
  agenda.on("fail", (error: Error) => failed.push(error.message));
  agenda.on("error", () => {});
  const text = await printed(async () => {
    await agenda.start();
    await agenda.every("5 minutes", "report");
    await agenda.every("one day", "with callback", {}, { timezone: "Asia/Tokyo" });
    await agenda.every("30 seconds", "before");
    await agenda.now("mail");
    await until(() => isDone(3)() && failed.length > 0);
    await agenda.stop();
  });
  const runs = (await pings()).filter(({ state }) => state === "run");
  const found = runs.map(({ job, schedule, timezone }) => `${job}: ${schedule} ${timezone}`);
  assert.deepEqual(found.sort(), [
    "before:  undefined",
    `report: every 5 minutes ${own}`,
    "with callback: every 1440 minutes Asia/Tokyo",
  ]);
  assert.match(text, /before: can't use the schedule "30 seconds"/);
  assert.deepEqual(failed, ["refused"], "Agenda still hears about it");
  const [error] = await errors();
  assert.deepEqual([error?.["hoofbeat.job"], error?.["user.id"]], ["mail", "5"]);
});

const hasRedis = (() => {
  try {
    execFileSync("redis-server", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

test(
  "BullMQ, with a real Redis",
  { skip: !hasRedis && "redis-server isn't installed" },
  async (t) => {
    const probe = createServer().listen(0);
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    const folder = mkdtempSync(join(tmpdir(), "hoofbeat-redis-"));
    const redis = spawn("redis-server", ["--port", `${port}`, "--save", "", "--dir", folder]);
    await new Promise<void>((resolve) =>
      redis.stdout.on("data", (text) => String(text).includes("Ready to accept") && resolve()),
    );
    t.after(async () => {
      redis.kill();
      await once(redis, "exit");
      rmSync(folder, { recursive: true });
    });
    const connection = { host: "127.0.0.1", port, maxRetriesPerRequest: null };
    const queue = new Queue("mail", { connection });
    const ended: string[] = [];
    const worker = new Worker(
      "mail",
      watchWorker(async (job, token) => {
        if (job.name === "report") return "done";
        if (job.name === "later") {
          if (job.attemptsStarted > 1) return "done";
          await job.moveToDelayed(Date.now() + 50, token);
          throw new DelayedError();
        }
        setUser(job.data.user);
        await sleep(Math.random() * 20);
        addStep(`step ${job.data.user}`);
        throw new Error(`refused ${job.data.user}`);
      }),
      { connection, concurrency: 20 },
    );
    worker.on("completed", (job, result) => ended.push(`${job.name} ${result}`));
    worker.on("failed", (job, error) => ended.push(`${job?.name} ${error.message}`));

    await queue.upsertJobScheduler("nightly", { every: 120_000 }, { name: "report" });
    await queue.upsertJobScheduler(
      "secondly",
      { pattern: "* * * * *", tz: "Asia/Tokyo" },
      { name: "report" },
    );
    await queue.upsertJobScheduler("put back", { every: 180_000 }, { name: "later" });
    const [waiting] = (await queue.getDelayed()).filter((job) => job.repeatJobKey === "secondly");
    await waiting?.promote();
    await queue.addBulk(
      Array.from({ length: 50 }, (_, user) => ({ name: "welcome", data: { user } })),
    );
    await until(() => ended.length >= 53);
    const runs = (await pings()).filter(({ state }) => state === "run");
    const found = runs.map(({ job, schedule, timezone }) => `${job}: ${schedule} ${timezone}`);
    assert.deepEqual(found.sort(), [
      `mail/nightly: every 2 minutes ${own}`,
      `mail/put back: every 3 minutes ${own}`,
      `mail/put back: every 3 minutes ${own}`,
      "mail/secondly: * * * * * Asia/Tokyo",
    ]);
    const back = (await pings()).filter(({ job }) => job === "mail/put back");
    assert.deepEqual(
      back.map(({ state }) => state),
      ["run", "run", "ok"],
    );
    assert.equal(new Set(back.map(({ run }) => run)).size, 1, "all of them are one run");
    const all = await errors();
    assert.equal(all.length, 50);
    for (const error of all) {
      assert.equal(error["exception.message"], `refused ${error["user.id"]}`);
      assert.match(error["hoofbeat.steps"].join(), new RegExp(`step ${error["user.id"]}$`));
      assert.equal(error["hoofbeat.job"], "mail/welcome");
    }
    await worker.close();
    await queue.close();
  },
);

test("BullMQ: a job that goes back to the queue is no error", async () => {
  class DelayedError extends Error {
    override name = "DelayedError";
  }
  const work = watchWorker(async (_job: object, _token: string, _signal: AbortSignal) => {
    throw new DelayedError();
  });
  assert.equal(work.length, 3, "BullMQ passes a signal only to a worker that takes one");
  const repeat = { pattern: "0 2 * * *", endDate: Date.now() + 1e10 };
  const text = await printed(async () => {
    for (const opts of [{}, { repeat }])
      await assert.rejects(
        work({ queueName: "mail", name: "x", opts }, "", new AbortController().signal),
        DelayedError,
      );
  });
  assert.deepEqual(await errors(), []);
  assert.deepEqual(await states(), [["mail/x", "run"]], "nothing succeeded yet");
  assert.match(text, /its schedule ends/);

  requests.length = 0;
  const repeat2 = { repeat: { pattern: "0 2 * * *" } };
  let tries = 0;
  const later = watchWorker(async (_job: object) => {
    if (++tries === 1) throw new DelayedError();
    if (tries === 2) throw new Error("no disk");
  });
  for (const attemptsMade of [0, 0, 1])
    await later({ queueName: "mail", name: "x", opts: repeat2, id: "7", attemptsMade }).catch(
      () => {},
    );
  assert.deepEqual(
    (await pings()).map(({ state, run }) => [state, run]),
    [
      ["run", "0:7"],
      ["run", "0:7"],
      ["fail", "0:7"],
      ["run", "1:7"],
      ["ok", "1:7"],
    ],
  );
});

test("BullMQ: only its own errors mean that a job goes back", async () => {
  const run = (error: unknown, opts: object = { repeat: { pattern: "0 2 * * *" } }) =>
    watchWorker(async (_job: object) => Promise.reject(error))({
      queueName: "mail",
      name: "x",
      opts,
    });
  const own = Worker.RateLimitError();
  await assert.rejects(run(own), (error) => error === own);
  await assert.rejects(run(own, {}), (error) => error === own);
  assert.deepEqual((await states()).at(-1), ["mail/x", "run"]);
  assert.deepEqual(await errors(), []);

  // Other libraries have an error with this name, and some errors have a message that is no text.
  const named = Object.assign(new Error("too many requests"), { name: "RateLimitError" });
  const odd = Object.assign(new Error("x"), { message: 429 });
  for (const error of [named, odd, null]) {
    requests.length = 0;
    for (const opts of [undefined, {}]) {
      await assert.rejects(run(error, opts), (thrown) => thrown === error);
      if (!opts) assert.deepEqual((await states()).at(-1), ["mail/x", "fail"]);
    }
    assert.ok((await errors()).length >= 1);
  }
});

test("a job without a schedule: whatever it fails with is reported, unless the app did", async () => {
  const error = Object.assign(new Error("not now"), { name: "DelayedError" });
  const fail = () => Promise.reject(error);
  for (let index = 0; index < 2; index++) await assert.rejects(runOnce("mail", fail));
  assert.equal((await errors()).length, 2, "each job counts, also with the same error object");
  const other = new Error("told");
  await assert.rejects(
    runOnce("mail", async () => {
      await capture(other);
      throw other;
    }),
  );
  assert.equal((await errors()).length, 3);
});
