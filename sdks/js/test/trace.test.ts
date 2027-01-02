import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { beat, capture, flush } from "../src/index.ts";
import { requests } from "./receiver.ts";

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

test("something else under OpenTelemetry's name changes nothing", async () => {
  for (const odd of [1, {}, { context: {} }, { context: { active: () => null } }]) {
    all[key] = odd;
    await capture(new Error("odd"));
  }
  assert.equal((await sent()).length, 4);
});
