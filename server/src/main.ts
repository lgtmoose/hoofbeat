import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { Alerts, channelsFrom } from "./alerts.ts";
import { heartbeat } from "./health.ts";
import { serve } from "./http.ts";
import { alertKey } from "./web.ts";
import { Store } from "./store.ts";

const port = Number(process.env["PORT"] ?? 4417);
const url = new URL(process.env["HOOFBEAT_URL"] ?? `http://localhost:${port}`);
const names = (setting: string) =>
  process.env[setting]?.split(",").map((name) => name.trim()) ?? [];
const store = await Store.open(join(process.env["HOOFBEAT_DATA"] ?? "data", "default"), {
  remove: names("HOOFBEAT_REMOVE_FIELDS"),
  keep: names("HOOFBEAT_KEEP_FIELDS"),
});

const keepDays = Number(process.env["HOOFBEAT_KEEP_DAYS"] ?? 90);
if (!(keepDays >= 1)) throw new Error("HOOFBEAT_KEEP_DAYS must be a number of days, 1 or more.");

const token = await store.write(() => {
  const saved = process.env["HOOFBEAT_TOKEN"] ?? store.meta("token");
  if (!store.projects().length) store.addProject("default");
  if (saved) return saved;
  const created = randomBytes(24).toString("hex");
  store.meta("token", created);
  console.log(`Admin token, shown once: ${created}`);
  return created;
});

const alerts = new Alerts(store, channelsFrom(process.env), {
  link: (id) => `${url.origin}/alerts/${id}?key=${alertKey(token, id)}`,
  quiet: (process.env["HOOFBEAT_QUIET_ENVS"] ?? "development,test")
    .split(",")
    .map((env) => env.trim()),
  remindMs: Number(process.env["HOOFBEAT_REMIND_HOURS"] ?? 4) * 3_600_000,
});
const server = serve(store, alerts, token, url).listen(port, () => {
  console.log(`Hoofbeat is ready: ${url.origin}`);
  for (const { id, name, keys } of store.projects())
    for (const { key } of keys)
      console.log(`HOOFBEAT_DSN=${url.protocol}//${key}@${url.host}/${id}  (project: ${name})`);
});

const report = (error: unknown) => console.error("The job check failed:", error);
const timer = setInterval(() => {
  store.write(() => store.tick(Date.now())).catch(report);
  store.write(() => alerts.group(Date.now())).catch(report);
  void store.flush();
  alerts.deliver(Date.now()).catch(report);
}, 1000);
const prune = () =>
  void store
    .prune(keepDays, Date.now())
    .catch((error: unknown) => console.error("Old data can't be deleted:", error));
prune();
const cleaner = setInterval(prune, 3_600_000);
const watcher = process.env["HOOFBEAT_HEARTBEAT_URL"];
if (watcher) setInterval(() => void heartbeat(watcher, store, alerts), 60_000).unref();
if (!alerts.channels.length) console.log("No alerts are set up yet. See the README's settings.");

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    clearInterval(timer);
    clearInterval(cleaner);
    server.close(() => void store.close().then(() => process.exit(0)));
    server.closeIdleConnections();
  });
