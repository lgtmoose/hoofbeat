import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { Alerts, channelsFrom } from "./alerts.ts";
import { channelSetup } from "./channel-setup.ts";
import { Checker, safeFetch } from "./checks.ts";
import { heartbeat, VERSION } from "./health.ts";
import { serve } from "./http.ts";
import { waysFrom } from "./people.ts";
import { compareEndpoints } from "./slower.ts";
import { compareDeploys } from "./worse.ts";
import { dsnOf } from "./setup.ts";
import { alertKey } from "./web.ts";
import { Store } from "./store.ts";

/** An empty setting is one that isn't set: compose files pass those on. */
const setting = (name: string) => process.env[name]?.trim() || undefined;
const atLeast = (least: number, name: string, usual: number) => {
  const value = Number(setting(name) ?? usual);
  if (!(value >= least)) throw new Error(`${name} must be a number, ${least} or more.`);
  return value;
};
const port = atLeast(0, "PORT", 4417);
const url = new URL(setting("HOOFBEAT_URL") ?? `http://localhost:${port}`);
if (!/^https?:$/.test(url.protocol))
  throw new Error("HOOFBEAT_URL must start with https:// or http://.");
const tracker = setting("HOOFBEAT_TRACKER");
if (tracker && !/^https?:$/.test(URL.parse(tracker)?.protocol ?? ""))
  throw new Error("HOOFBEAT_TRACKER must be an address that starts with https:// or http://.");
const names = (name: string) => setting(name)?.split(",") ?? [];
// Anybody can try tokens at the sign-in page, so a short one would be found. This and what follows is
// checked before the data is changed, so the version before can still run.
const given = setting("HOOFBEAT_TOKEN");
if (given && given.length < 16)
  throw new Error("HOOFBEAT_TOKEN must have 16 characters or more, and be random.");
const configured = channelsFrom(process.env);
const ways = waysFrom(process.env);
const store = await Store.open(join(setting("HOOFBEAT_DATA") ?? "data", "default"), {
  remove: names("HOOFBEAT_REMOVE_FIELDS"),
  keep: names("HOOFBEAT_KEEP_FIELDS"),
});

const keepDays = atLeast(1, "HOOFBEAT_KEEP_DAYS", 90);
const isLimited = setting("HOOFBEAT_MAX_GB");
const most = isLimited ? atLeast(0.1, "HOOFBEAT_MAX_GB", 0) * 1e9 : undefined;

const token = await store.write(() => {
  const saved = given ?? store.meta("token");
  if (!store.projects().length) store.addProject("default");
  if (saved) return saved;
  const created = randomBytes(24).toString("hex");
  store.meta("token", created);
  console.log(`Admin token, shown once: ${created}`);
  return created;
});

const alerts = new Alerts(store, configured, {
  link: (id) => `${url.origin}/alerts/${id}?key=${alertKey(token, id)}`,
  quiet: (process.env["HOOFBEAT_QUIET_ENVS"] ?? "development,test")
    .split(",")
    .map((env) => env.trim()),
  remindMs: atLeast(0, "HOOFBEAT_REMIND_HOURS", 4) * 3_600_000,
});
const report = (error: unknown) => console.error("The job check failed:", error);
// Before the first ping: it notices that Hoofbeat was down, and which runs that makes unsure.
await store.write(() => store.tick(Date.now())).catch(report);
const allowPrivate = setting("HOOFBEAT_CHECK_PRIVATE") === "true";
const checker = new Checker(store, { allowPrivate });
const channels = channelSetup(store, alerts, process.env, safeFetch(allowPrivate));
const page = tracker ? new URL(tracker) : undefined;
const server = serve(
  store,
  alerts,
  token,
  url,
  Date.now,
  allowPrivate,
  ways,
  channels,
  page,
).listen(port, () => {
  console.log(`Hoofbeat ${VERSION} is ready: ${url.origin}`);
  for (const { id, name, keys } of store.projects())
    for (const { key } of keys)
      console.log(`HOOFBEAT_DSN=${dsnOf(store, url, id, key)}  (project: ${name})`);
});

/** By then, every report that waited for the start has come. Our SDKs try every 2 seconds. */
store.isWaiting = true;
setTimeout(() => (store.isWaiting = false), 5000);
const timer = setInterval(() => {
  // The time before they wait in line, or a ping that came in time and waits behind them is late.
  const now = Date.now();
  Promise.all([
    store.isWaiting || store.write(() => store.tick(now)),
    store.write(() => alerts.group(Date.now())),
  ]).then(() => (store.saved = Date.now()), report);
  void store.flush();
  checker.run(Date.now()).catch(report);
  alerts.deliver(Date.now()).catch(report);
}, 1000);
const prune = () =>
  void store
    .prune(keepDays, Date.now())
    .catch((error: unknown) => console.error("Old data can't be deleted:", error));
prune();
const cleaner = setInterval(prune, 3_600_000);
let isMaking = false;
const maker = setInterval(() => {
  if (isMaking) return;
  isMaking = true;
  void store
    .makeRoom(Date.now(), most)
    .catch((error: unknown) => console.error("No room can be made on the disk:", error))
    .finally(() => (isMaking = false));
}, 10_000);
let comparing: Promise<void> | undefined;
const comparer = setInterval(() => {
  comparing ??= compareDeploys(store, Date.now())
    .catch((error: unknown) => console.error("The last deploys can't be compared:", error))
    .then(() => compareEndpoints(store, Date.now()))
    .catch((error: unknown) => console.error("The endpoints can't be compared:", error))
    .finally(() => (comparing = undefined));
}, 60_000);
const watcher = setting("HOOFBEAT_HEARTBEAT_URL");
if (watcher) setInterval(() => void heartbeat(watcher, store, alerts), 60_000).unref();
if (!alerts.channels.length)
  console.log("No alerts are set up yet. Add a channel on the Channels page.");

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    clearInterval(timer);
    clearInterval(cleaner);
    clearInterval(maker);
    clearInterval(comparer);
    checker.isStopped = true;
    store.stop();
    const end = async () => {
      await comparing;
      await store.close();
      process.exit(0);
    };
    server.close(() => void end());
    server.closeIdleConnections();
  });
