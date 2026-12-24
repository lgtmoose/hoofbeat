import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { addStep, beat, capture, init, setTag, setUser, withContext } from "../src/index.ts";
import { init as startBrowser } from "../src/browser.ts";
import { dsn, errors, requests } from "./receiver.ts";

test("jobs that run at the same time never see each other's context", async () => {
  await Promise.all(
    Array.from({ length: 200 }, async (_, index) => {
      await beat(`job ${index}`, async () => {
        setUser(index);
        await sleep(Math.random() * 20);
        setTag("number", index);
        addStep(`step of ${index}`);
        await sleep(Math.random() * 20);
        throw new Error(`failed ${index}`);
      }).catch(() => {});
    }),
  );
  const all = await errors();
  assert.equal(all.length, 200);
  for (const error of all) {
    const index = error["exception.message"].slice("failed ".length);
    assert.equal(error["user.id"], index);
    assert.equal(error["number"], index);
    assert.equal(error["hoofbeat.job"], `job ${index}`);
    assert.equal(error["hoofbeat.steps"].length, 1);
    assert.match(error["hoofbeat.steps"][0], new RegExp(`^\\d{4}-.*Z step of ${index}$`));
  }
});

test("a job that was started in a request doesn't keep that request's user", async () => {
  setTag("region", "eu");
  setUser("the program's");
  await withContext(async () => {
    setUser("7");
    setTag("plan", "pro");
    await withContext(() => capture(new Error("inner")));
    await capture(new Error("outer"));
  });
  await capture(new Error("outside"));
  setTag("region", undefined);
  setUser(null);
  const [inner, outer, outside] = await errors();
  assert.deepEqual(
    [inner?.["user.id"], inner?.["plan"], inner?.["region"]],
    [undefined, undefined, "eu"],
  );
  assert.deepEqual([outer?.["user.id"], outer?.["plan"], outer?.["region"]], ["7", "pro", "eu"]);
  assert.deepEqual([outside?.["user.id"], outside?.["plan"]], ["the program's", undefined]);
});

test("only the id of a user is sent, and steps are short and at most 30", async () => {
  await withContext(async () => {
    setUser({ id: 9, email: "a@example.com" } as never);
    for (let index = 0; index < 40; index++) addStep(`${index}\n${"x".repeat(1000)}`);
    setTag("odd", Object.create(null));
    addStep(Object.create(null));
    await capture(new Error("x"));
  });
  const [error] = await errors();
  assert.equal(error?.["user.id"], "9");
  assert.doesNotMatch(JSON.stringify(requests), /example\.com/);
  assert.equal(error?.["hoofbeat.steps"].length, 30);
  assert.match(error?.["hoofbeat.steps"][0], /Z 11 x+$/);
  assert.ok(error?.["hoofbeat.steps"].every((step: string) => step.length <= 225));
});

test("an error that nothing catches has its own context or none, never another's", async () => {
  const code = `
    import { init, setUser, withContext } from ${JSON.stringify(import.meta.resolve("../src/index.ts"))};
    process.on("uncaughtException", () => {}); // Keeps running, as some programs do.
    init();
    for (let index = 0; index < 50; index++)
      withContext(async () => {
        setUser(index);
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
        if (index % 2) return setTimeout(() => { throw new Error("thrown " + index); }, 1);
        throw new Error("rejected " + index);
      });
    setTimeout(() => {}, 300);`;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, HOOFBEAT_DSN: dsn },
  });
  const all = await errors();
  assert.equal(all.length, 50);
  for (const error of all) {
    const index = error["exception.message"].split(" ")[1];
    assert.ok([undefined, index].includes(error["user.id"]), JSON.stringify(error));
  }
  const known = all.filter((error) => error["user.id"]).length;
  assert.ok(known >= 25, `only ${known} errors knew their user`);
});

test("servers that aren't Node get the part with contexts, and browsers the small one", async () => {
  const resolve = async (...conditions: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        ...conditions.map((one) => `--conditions=${one}`),
        "--input-type=module",
        "-e",
        'console.log(import.meta.resolve("hoofbeat"))',
      ],
      { cwd: import.meta.dirname },
    );
    return stdout.trim().split("/dist/")[1];
  };
  for (const one of ["workerd", "worker", "edge-light"])
    assert.equal(await resolve(one, "browser"), "index.js", one);
  assert.equal(await resolve("browser"), "esm/core.js");
});

test("the browser's init() on a server that renders the page changes nothing", async () => {
  startBrowser({ dsn: "http://other@localhost:1/1", env: "browser" });
  await capture(new Error("on the server"));
  const [error] = await errors();
  assert.equal(error?.["exception.message"], "on the server");
  assert.match(JSON.stringify(requests), /"test"/);
});

test("a runtime that refuses to listen for uncaught errors still reports the others", async (t) => {
  t.mock.method(process, "removeListener", () => {
    throw new Error("not supported in the Edge Runtime");
  });
  init({ dsn, env: "test", uncaught: false });
  t.mock.restoreAll();
  await capture(new Error("on the edge"));
  assert.equal((await errors()).length, 1);
});
