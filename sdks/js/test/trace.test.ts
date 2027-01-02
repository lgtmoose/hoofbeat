import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import express from "express";
import { beat, capture, flush } from "../src/index.ts";
import { watch } from "../src/express.ts";
import { onRequestError, watch as watchRoute } from "../src/next.ts";
import { requests, until } from "./receiver.ts";

/** What OpenTelemetry's API leaves for its other copies, from 1.0 to 1.10. */
const key = Symbol.for("opentelemetry.js.api.1");
const all = globalThis as Record<symbol, unknown>;
const spans = new AsyncLocalStorage<object>();
const getValue = (name: symbol) =>
  name === Symbol.for("OpenTelemetry Context Key SPAN") ? spans.getStore() : undefined;
const useOpenTelemetry = () => (all[key] = { context: { active: () => ({ getValue }) } });
const inTrace = <T>(traceId: string, work: () => T) =>
  spans.run({ spanContext: () => ({ traceId, spanId: "b".repeat(16) }) }, work);
after(() => delete all[key]);

const sent = async () => {
  await flush();
  return requests.map(({ url, body }) => {
    const record = body.resourceLogs?.[0].scopeLogs[0].logRecords[0];
    return record ? `${record.traceId} ${record.spanId}` : url.split("/").pop();
  });
};

test("errors and runs say which trace of OpenTelemetry they are in", async () => {
  useOpenTelemetry();
  const [one, two] = ["1".repeat(32), "2".repeat(32)];
  await Promise.all(
    [one, two].map((trace) =>
      inTrace(trace, async () => {
        await sleep(5);
        await capture(new Error(trace));
      }),
    ),
  );
  await capture(new Error("in none"));
  const span = "b".repeat(16);
  assert.deepEqual(
    new Set(await sent()),
    new Set([`${one} ${span}`, `${two} ${span}`, "undefined undefined"]),
  );

  requests.length = 0;
  await inTrace(one, () => beat("import", () => sleep(5)));
  await beat("alone", () => {});
  const run = `import?trace=${one}`;
  assert.deepEqual(await sent(), [run, run, "alone", "alone"]);
});

test("an error that is reported when its request is over has the trace of its request", async (t) => {
  useOpenTelemetry();
  const [one, two, three] = ["1", "2", "3"].map((digit) => digit.repeat(32)) as [
    string,
    string,
    string,
  ];
  let failed = () => {};
  const app = express();
  // Nothing binds the listeners of a response to its span here.
  app.use((request, _response, next) => inTrace(String(request.query["trace"]), next));
  app.get("/", async () => {
    await sleep(5);
    throw new Error("broken");
  });
  watch(app);
  // It never answers the one whose client leaves.
  app.use((_error: unknown, request: any, response: any, _next: unknown) =>
    request.query.leaves ? failed() : spans.run({}, () => response.status(500).end()),
  );
  const server = app.listen(0);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  await fetch(`${url}/?trace=${one}`);
  const gone = new AbortController();
  failed = () => gone.abort();
  await fetch(`${url}/?trace=${two}&leaves=1`, { signal: gone.signal }).catch(() => {});
  await until(() => requests.length === 2);

  // In Next.js, another part of the app reports it, from wherever that runs.
  const handler = watchRoute(async () => {
    throw new Error("in a route");
  });
  const error = await inTrace(three, () => handler().catch((thrown: unknown) => thrown));
  await inTrace(one, () => onRequestError(error, {}, {}));
  await until(() => requests.length === 3);
  const span = "b".repeat(16);
  assert.deepEqual(await sent(), [`${one} ${span}`, `${two} ${span}`, `${three} ${span}`]);
});

test("something else under OpenTelemetry's name changes nothing", async () => {
  for (const odd of [1, {}, { context: {} }, { context: { active: () => null } }]) {
    all[key] = odd;
    await capture(new Error("odd"));
  }
  assert.equal((await sent()).length, 4);
});
