// Sends errors, logs and pings to a real server, faster and faster, and says what it did with them.
// Usage: node scripts/load.mjs [cores of the server] [seconds for each step] [events a second ...]
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { Agent, request } from "node:http";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

const [cores = 1, seconds = 20, ...given] = process.argv.slice(2).map(Number);
const rates = given.length ? given : [100, 300, 1000, 3000, 10_000];
const PORT = 24_417;
const TOKEN = "token-of-the-load-test";
const KINDS = 200; // different errors
const JOBS = 200;
const MAX_OPEN = 500; // requests at once

const folder = mkdtempSync(join(tmpdir(), "hoofbeat-load-"));
const main = new URL("../server/src/main.ts", import.meta.url).pathname;
const node = [process.execPath, main];
const own = Math.min(cores, availableParallelism());
const pinned = process.platform === "linux" ? ["taskset", "-c", `0-${own - 1}`, ...node] : node;
// Without your own channels, or they would get its alerts.
const clean = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("HOOFBEAT_")),
);
const server = spawn(pinned[0], pinned.slice(1), {
  env: { ...clean, PORT, HOOFBEAT_DATA: folder, HOOFBEAT_TOKEN: TOKEN },
  stdio: ["ignore", "pipe", "inherit"],
});
let hasStopped = false;
const stopped = new Promise((done) => server.once("exit", done)).then(() => (hasStopped = true));
let printed = "";
server.stdout.on("data", (part) => (printed += part));

for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => server.kill() && process.exit(1));
const agent = new Agent({ keepAlive: true, maxSockets: MAX_OPEN });
/** The status of the answer, or 0 without one, and its text. */
const send = (path, body, headers = {}, by = agent) =>
  new Promise((done) => {
    const options = { port: PORT, path, agent: by, method: body ? "POST" : "GET", headers };
    const call = request(options, (answer) => {
      let text = "";
      answer.setEncoding("utf8").on("data", (part) => (text += part));
      answer.on("end", () => done({ status: answer.statusCode, text }));
    });
    call.on("error", () => done({ status: 0, text: "" })).end(body);
  });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const memory = () =>
  process.platform === "linux"
    ? Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${server.pid}/status`, "utf8"))?.[1]) / 1024
    : NaN;
const disk = (path = folder) =>
  readdirSync(path, { withFileTypes: true }).reduce(
    (sum, entry) =>
      sum +
      (entry.isDirectory() ? disk(join(path, entry.name)) : statSync(join(path, entry.name)).size),
    0,
  );

const hex = () => crypto.randomUUID().replaceAll("-", "");
/** As Sentry's SDKs send an error: about 4 kB. */
function anError(n) {
  const kind = n % KINDS;
  const frames = Array.from({ length: 20 }, (_, i) => ({
    filename: `/app/src/part${i}.js`,
    function: `step${kind}_${i}`,
    lineno: i + 1,
    in_app: i > 10,
    context_line: "  const total = items.reduce((sum, item) => sum + item.price, 0);",
  }));
  const event = {
    event_id: hex(),
    timestamp: Date.now() / 1000,
    platform: "node",
    environment: "production",
    release: "1.2.3",
    exception: {
      values: [
        { type: `Problem${kind}`, value: `Order ${n} has no price`, stacktrace: { frames } },
      ],
    },
    user: { id: String(n % 1000) },
    tags: { region: "eu", server: `web-${n % 10}` },
  };
  return `{}\n{"type":"event"}\n${JSON.stringify(event)}\n`;
}

async function step(key, rate) {
  const tally = { ok: 0, refused: 0, lost: 0, late: 0, errors: 0 };
  const times = [];
  const curls = [];
  let isOver = false;
  // As a job does with curl: one ping on a connection of its own, while the rest goes on.
  const jobs = (async () => {
    while (!isOver && !hasStopped) {
      const start = performance.now();
      const { status } = await send(`/p/${key}/with-curl`, undefined, {}, false);
      if (status !== 202) tally.lost++;
      curls.push(performance.now() - start);
      await wait(100);
    }
  })();
  const began = Date.now();
  let made = 0;
  let open = 0;
  let peak = 0;
  while (Date.now() < began + seconds * 1000) {
    const due = ((Date.now() - began) / 1000) * rate;
    for (; made < due; made++) {
      // One in ten is a ping of a job. A sender that waits for too many answers gives up on more.
      if (open >= MAX_OPEN) {
        tally.late++;
        continue;
      }
      open++;
      const start = performance.now();
      const isPing = made % 10 === 0;
      const path = isPing
        ? `/p/${key}/job-${(made / 10) % JOBS}`
        : `/api/1/envelope/?sentry_key=${key}`;
      void send(path, isPing ? undefined : anError(made)).then(({ status }) => {
        open--;
        times.push(performance.now() - start);
        if (status === 200 && !isPing) tally.errors++;
        if (status >= 200 && status < 300) tally.ok++;
        else tally[status ? "refused" : "lost"]++;
      });
    }

    if (hasStopped) throw new Error("The server stopped. Did it run out of memory?");
    peak = Math.max(peak, memory());
    await wait(5);
  }
  isOver = true;
  while (open) await wait(5);
  await jobs;
  const took = (Date.now() - began) / 1000;
  const at = (all, share) =>
    Math.round(all.toSorted((a, b) => a - b)[Math.floor(all.length * share)] ?? NaN);
  const health = await send("/health");
  return {
    "asked for / s": rate,
    "taken / s": Math.round(tally.ok / took),
    "half within ms": at(times, 0.5),
    "99% within ms": at(times, 0.99),
    "curl: half ms": at(curls, 0.5),
    "slowest ms": at(curls, 0.9999),
    "memory MB": Math.round(peak),
    problems: JSON.parse(health.text).problems.join(" "),
    ...tally,
  };
}

try {
  let key;
  while (!key) {
    if (hasStopped) throw new Error("The server stopped.");
    await wait(100);
    key = /HOOFBEAT_DSN=http:\/\/([^@]+)@/.exec(printed)?.[1];
  }
  const rows = [];
  let [taken, sent] = [0, 0];
  for (const rate of rates) {
    const { ok, errors, late, ...row } = await step(key, rate);
    taken += ok;
    sent += errors;
    rows.push({ ...row, "not sent": late });
  }
  console.table(rows);
  await wait(5000);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const { text } = await send("/api/v1/issues?limit=1000", undefined, headers);
  const counted = JSON.parse(text).issues.reduce((sum, { count }) => sum + count, 0);
  const size = Math.round(disk() / taken);
  console.log(`${own} cores. ${taken} events were taken, with ${size} bytes of disk for each.`);
  console.log(`Of ${sent} errors that were taken, ${counted} are counted.`);
  if (counted !== sent) process.exitCode = 1;
} finally {
  server.kill();
  await stopped;
  rmSync(folder, { recursive: true });
}
