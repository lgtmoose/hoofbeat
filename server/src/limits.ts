// Against guessing: an address that sent too many wrong secrets has to wait.
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { isAllowed } from "./checks.ts";

const WINDOW = 15 * 60_000;
const MAX_WRONG = 10;
/** The most addresses in memory. Beyond it, the one that would be free again first is forgotten. */
const MAX_ADDRESSES = 10_000;
export const TOO_MANY = "Too many wrong tokens or links came from your address. Wait 15 minutes.";

/**
 * Where a request comes from. Anybody can send x-forwarded-for, so it counts only from a proxy: with
 * HTTPS there must be one, on a private address. It adds what it saw at the end, and what stands
 * before that may be made up. Of IPv6, one customer has at least a /64, so that counts as one.
 */
export function addressOf({ socket, headers }: IncomingMessage, base: URL): string {
  const plain = (address = "") => address.trim().replace(/^::ffff:(?=\d+\.)/i, "");
  const peer = plain(socket.remoteAddress);
  const sent = plain(String(headers["x-forwarded-for"]).split(",").at(-1));
  const isProxy = base.protocol === "https:" && !isAllowed(peer, false);
  const [start = ""] = (isProxy && isIP(sent) ? sent : peer).split("::");
  return start
    .split(":")
    .slice(0, 4)
    .join(":")
    .replace(/(:0)+$/, "");
}

export function guesses(base: URL, clock: () => number) {
  /** In the order in which they end. */
  const wrong = new Map<string, { count: number; until: number }>();
  const isOver = (request: IncomingMessage) => {
    const { count = 0, until = 0 } = wrong.get(addressOf(request, base)) ?? {};
    return until > clock() && count >= MAX_WRONG;
  };

  /** Passes on what a secret opened. If that is nothing, it was a wrong guess. */
  function check<T>(request: IncomingMessage, opened: T | undefined | false): T | undefined {
    if (isOver(request)) return undefined;
    if (opened) return opened;
    const [address, now] = [addressOf(request, base), clock()];
    const old = wrong.get(address);
    const found = old && old.until > now ? old : { count: 0, until: now + WINDOW };
    if (found !== old) wrong.delete(address);
    wrong.set(address, found);
    const [oldest = ""] = wrong.keys();
    if (wrong.size > MAX_ADDRESSES) wrong.delete(oldest);
    found.count++;
    return undefined;
  }
  return { isOver, check };
}
export type Guesses = ReturnType<typeof guesses>;
