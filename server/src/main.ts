import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { serve } from "./http.ts";
import { Store } from "./store.ts";

const port = Number(process.env["PORT"] ?? 4417);
const url = new URL(process.env["HOOFBEAT_URL"] ?? `http://localhost:${port}`);
const store = await Store.open(join(process.env["HOOFBEAT_DATA"] ?? "data", "default"));

const token = await store.write(() => {
  const saved = process.env["HOOFBEAT_TOKEN"] ?? store.meta("token");
  if (!store.projects().length) store.addProject("default");
  if (saved) return saved;
  const created = randomBytes(24).toString("hex");
  store.meta("token", created);
  console.log(`Admin token, shown once: ${created}`);
  return created;
});

const server = serve(store, token).listen(port, () => {
  console.log(`Hoofbeat is listening on ${url.origin}`);
  for (const { id, name, key } of store.projects())
    console.log(`HOOFBEAT_DSN=${url.protocol}//${key}@${url.host}/${id}  (project: ${name})`);
});

const report = (error: unknown) => console.error("The job check failed:", error);
const timer = setInterval(() => {
  store.write(() => store.tick(Date.now())).catch(report);
  void store.flush();
}, 1000);

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    clearInterval(timer);
    server.close(() => void store.close().then(() => process.exit(0)));
    server.closeIdleConnections();
  });
