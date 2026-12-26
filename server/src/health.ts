// Is Hoofbeat itself well? A monitor that is down is worse than none.
import { statfs } from "node:fs/promises";
import type { Alerts } from "./alerts.ts";
import type { Store } from "./store.ts";

/** Set when the image is built. */
export const VERSION = process.env["HOOFBEAT_VERSION"] || "development";
const NO_ROOM = "Old events can't be deleted, so the disk can fill up.";
export const UNDELIVERED = "Alerts can't be delivered.";
/** Below this many bytes the disk counts as nearly full. */
export const MIN_FREE = 200 * 1024 * 1024;

export async function problems(store: Store, alerts: Alerts) {
  const stuck = Date.now() - store.ticked > 30_000;
  const found: string[] = [];
  if (stuck) found.push("Jobs are not being checked.");
  else if (Date.now() - store.saved > 30_000) found.push("Job checks can't be saved.");
  if (store.flushError) found.push("Events can't be moved to the event database.");
  if (store.roomError) found.push(NO_ROOM);
  if (store.dueChecks(Date.now() - 300_000).jobs.length) found.push("Website checks are behind.");
  if (alerts.overdue()) found.push(UNDELIVERED);
  if (alerts.channels.some(({ isBroken }) => isBroken))
    found.push("A channel can't send alerts. The Channels page says why.");
  const disk = await statfs(store.folder);
  if (disk.bavail * disk.bsize < MIN_FREE) found.push("The disk is nearly full.");
  return { stuck, found };
}

/** Tells another monitor that all is well. It says nothing when it isn't. */
export async function heartbeat(url: string, store: Store, alerts: Alerts): Promise<void> {
  try {
    const { found } = await problems(store, alerts);
    // Without room, all else still works, until the disk is nearly full. That is another problem.
    if (found.every((one) => one === NO_ROOM))
      await fetch(url, { signal: AbortSignal.timeout(10_000) });
    else console.error("No heartbeat was sent:", found.join(" "));
  } catch (error) {
    console.error("The heartbeat failed:", String(error));
  }
}
