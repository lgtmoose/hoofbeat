import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { beat, capture, init, ping } from "../src/index.ts";

let requests: { url: string; body: any }[] = [];
let answer = 202;
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    requests.push({ url: request.url ?? "", body: JSON.parse(body) });
    if (answer) response.writeHead(answer, { location: "/moved" }).end("{}");
  });
}).listen(0);
const dsn = `http://key@localhost:${(server.address() as AddressInfo).port}/1`;
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  requests = [];
  answer = 202;
  init({ dsn, env: "test", uncaught: false });
});

test("beat reports the start and the end, and returns the result", async () => {
  const result = await beat("nightly report", () => 7, { schedule: "0 2 * * *" });
  assert.equal(result, 7);
  assert.deepEqual(
    requests.map((r) => [r.url, r.body.state]),
    [
      ["/p/key/nightly%20report", "run"],
      ["/p/key/nightly%20report", "ok"],
    ],
  );
  assert.equal(requests[0]?.body.schedule, "0 2 * * *");
  assert.equal(requests[0]?.body.run, requests[1]?.body.run);
});

test("beat reports a failure with its error, and throws the same error", async () => {
  const error = new TypeError("no disk", { cause: new Error("root") });
  await assert.rejects(
    beat("job", () => Promise.reject(error)),
    (e) => e === error,
  );
  const failed = requests.find((r) => r.body.state === "fail");
  assert.equal(failed?.body.message, "no disk");
  const record = requests.find((r) => r.url === "/v1/logs")?.body.resourceLogs[0].scopeLogs[0];
  const sent = Object.fromEntries(
    record.logRecords[0].attributes.map((a: any) => [a.key, a.value.stringValue]),
  );
  assert.equal(sent["exception.type"], "TypeError");
  assert.equal(sent["hoofbeat.job"], "job");
  assert.match(sent["exception.stacktrace"], /Caused by: Error: root/);
});

test("a server that fails, hangs or is gone never breaks the job", async () => {
  answer = 500;
  assert.equal(await beat("job", () => 1), 1);
  const states = () => requests.map((r) => r.body.state);
  assert.deepEqual(states(), ["run", "run", "run"], "tried twice, and the end waits behind it");
  await capture(new Error("later"));
  requests = [];
  answer = 202;
  await sleep(2500);
  assert.deepEqual(states(), ["run", "ok", undefined], "in order, once it is back");
  assert.ok(requests[1]?.body.duration < 1, "without the time that it had to wait");
  answer = 0;
  const begin = Date.now();
  assert.equal(await beat("job", () => 2), 2);
  assert.ok(Date.now() - begin < 9000);
  requests = [];
  answer = 202;
  await beat("job", () => 3);
  assert.deepEqual(states(), ["run", "ok", "run", "ok"], "a new report doesn't wait for the pause");
  init({ dsn: "http://key@localhost:1/1", uncaught: false });
  assert.equal(await beat("job", () => 3), 3);
  init({ dsn: "nonsense", uncaught: false });
  assert.equal(await beat("job", () => 4), 4);
});

test("a redirect is not followed: it would turn a failure into a success", async () => {
  answer = 301;
  await ping("job", { state: "fail" });
  assert.deepEqual(
    requests.map((r) => [r.url, r.body.state]),
    [["/p/key/job", "fail"]],
  );
});

test("beat sends numbers that are made from the result", async () => {
  const rows = ["a", "b"];
  const numbers = (result: string[]) => ({ rows: result.length, bytes: 12n });
  assert.equal(await beat("job", async () => rows, { numbers, rules: "rows > 0" }), rows);
  const [start, end] = requests.map((r) => r.body);
  assert.deepEqual([start.rules, start.numbers], ["rows > 0", undefined]);
  assert.deepEqual([end.state, end.rules, end.numbers], ["ok", undefined, { rows: 2, bytes: 12 }]);

  requests = [];
  const work = () => Promise.reject(new Error("no disk"));
  await assert.rejects(beat("job", work, { numbers: () => ({ rows: 1 }) }), /no disk/);
  assert.equal(requests.find((r) => r.body.state === "fail")?.body.numbers, undefined);
});

test("a job whose numbers can't be made has still finished", async () => {
  const numbers = (result: string[] | undefined) => ({ rows: (result as string[]).length });
  assert.equal(await beat("job", () => undefined, { numbers }), undefined);
  assert.deepEqual(
    requests.map((r) => r.body.state),
    ["run", "ok"],
  );
  assert.equal(requests[1]?.body.numbers, undefined);
});

test("odd values never throw", async () => {
  await capture(Object.create(null));
  await capture(undefined);
  await capture(new Error("x"), { query: Object.create(null) });
  await ping("half an emoji \ud83d");
  assert.equal(requests.length, 3);
  assert.equal(await beat("job", () => 5, { grace: 5n as never }), 5);
});

test("an error that nothing catches is sent before the process exits", async () => {
  const code = `import { beat, init } from ${JSON.stringify(import.meta.resolve("../src/index.ts"))};
    init(); await beat("job", () => Promise.reject(new RangeError("lost")));`;
  const { status, stderr } = await new Promise<{ status: unknown; stderr: string }>((resolve) =>
    execFile(
      process.execPath,
      ["--input-type=module", "-e", code],
      { env: { ...process.env, HOOFBEAT_DSN: dsn } },
      (error, _stdout, output) => resolve({ status: error?.code, stderr: output }),
    ),
  );
  assert.equal(status, 1);
  assert.match(stderr, /RangeError: lost/);
  const reports = requests.filter(({ url }) => url === "/v1/logs");
  assert.equal(reports.length, 1, "once, though beat() has reported it too");
  assert.match(JSON.stringify(reports), /RangeError/);
});

test("an error with an odd message is passed on unchanged", async () => {
  const odd = Object.assign(new Error("x"), { message: { code: 1 }, stack: 7 });
  await assert.rejects(
    beat("job", () => {
      throw odd;
    }),
    (error) => error === odd,
  );
  assert.equal(requests.length, 3);
});

test("a ping always says its state", async () => {
  await ping("job", { schedule: "every 1 day", numbers: { rows: 5 } });
  assert.equal(requests[0]?.body.state, "ok");
  assert.deepEqual(requests[0]?.body.numbers, { rows: 5 });
  assert.equal(requests[0]?.body.schedule, "every 1 day");
});
