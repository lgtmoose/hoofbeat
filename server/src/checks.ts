// Website checks. A check is a job whose pings Hoofbeat makes itself, so everything that works for
// a job works for a check. The person who adds one chooses the address, and the site chooses where
// it leads, so no address is connected to before it is known to be public.
import { once } from "node:events";
import { Resolver } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { BlockList, connect, isIP, isIPv4, type Socket } from "node:net";
import { pipeline } from "node:stream";
import { connect as connectTls, type TLSSocket } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { duration } from "./rules.ts";
import type { Job, Store } from "./store.ts";

/** What a check asks for and expects. How often it runs is its job's schedule. */
export interface Site {
  url: string;
  /** Seconds that one attempt may take. */
  timeout: number;
  /** The only status that is right. Without it, any 2xx is. */
  status?: number;
  contains?: string;
  /** Seconds. A right answer that took longer is a failure. */
  slowest?: number;
  /** Days before its certificate expires to say so. 0 is never. */
  certificateDays: number;
  /** When the certificate expires that was warned about, so each is told once. */
  warned?: number;
  /** The issue with that warning, until the certificate is replaced. */
  issue?: number;
}

const DAY = 86_400_000;
const MAX_REDIRECTS = 5;
/** The most of an answer that is read, after it is unpacked. */
const MAX_PAGE = 1024 * 1024;
const MAX_OUTPUT = 2000;
const MAX_RUNNING = 50;
/** Checks that took this many seconds share half of the places, so they can't take all of them. */
const SLOW = 3;
/** Even if all checks are due at once, starting them takes this many seconds. */
const SPREAD = 20;

function addresses(ranges: string): BlockList {
  const list = new BlockList();
  for (const [address = "", bits] of ranges.split(/\s+/).map((range) => range.split("/")))
    list.addSubnet(address, Number(bits), isIPv4(address) ? "ipv4" : "ipv6");
  return list;
}
const PRIVATE = addresses(
  "10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 172.16.0.0/12 192.168.0.0/16 ::1/128 fc00::/7",
);
/** Never a website: a cloud's metadata, which holds its keys, and what is reserved. */
const NEVER = addresses(
  `169.254.0.0/16 168.63.129.16/32 100.100.100.200/32 fd00:ec2::/32
   0.0.0.0/8 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 198.18.0.0/15 198.51.100.0/24
   203.0.113.0/24 224.0.0.0/3 2001::/23 2001:db8::/32 2002::/16 3fff::/20`,
);
/** The only public IPv6 there is. IPv4 inside IPv6, also as NAT64, is outside of it. */
const GLOBAL = addresses("2000::/3");

export function isAllowed(address: string, allowPrivate: boolean): boolean {
  if (!isIP(address) || address.includes("%")) return false;
  const family = isIPv4(address) ? "ipv4" : "ipv6";
  if (NEVER.check(address, family)) return false;
  if (PRIVATE.check(address, family)) return allowPrivate;
  return family === "ipv4" || GLOBAL.check(address, family);
}

/** The message is a whole sentence without its full stop, for people. */
class Failed extends Error {}

export type Lookup = (host: string) => Promise<string[]>;

// Not dns.lookup(): it has four places for the whole process, and alerts need them too.
const dns = new Resolver({ timeout: 2000, tries: 2 });
const lookUp: Lookup = async (host) => {
  const found = await Promise.allSettled([dns.resolve4(host), dns.resolve6(host)]);
  const all = found.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));
  if (all.length) return all;
  const isMissing = found.every(
    (answer) =>
      answer.status === "rejected" &&
      /^(?:ENOTFOUND|ENODATA)$/.test((answer.reason as NodeJS.ErrnoException).code ?? ""),
  );
  throw new Failed(isMissing ? `The name ${host} was not found` : `Looking up ${host} failed`);
};

const WORDS = new Map([
  ["ECONNREFUSED", "The connection was refused"],
  ["ECONNRESET", "The connection was closed before the answer was complete"],
  ["EHOSTUNREACH", "The server can't be reached"],
  ["ENETUNREACH", "The server can't be reached"],
  ["ETIMEDOUT", "The server can't be reached"],
  ["CERT_NOT_YET_VALID", "The certificate is not valid yet"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "The certificate is self-signed"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "The certificate is signed by an unknown authority"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "The certificate is signed by an unknown authority"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "The server doesn't send the whole certificate chain"],
  ["CERT_HAS_EXPIRED", "A certificate that signs the site's own has expired"],
]);
function words(error: unknown): string {
  if (error instanceof Failed) return error.message;
  const { code = "unknown" } = error as NodeJS.ErrnoException;
  if (code.startsWith("HPE_")) return "The answer is not valid HTTP";
  if (code.startsWith("Z_") || code.startsWith("ERR_BROTLI"))
    return "The answer could not be unpacked";
  if (code === "EPROTO" || code.startsWith("ERR_SSL")) return "No secure connection could be made";
  return WORDS.get(code) ?? `The connection failed (${code})`;
}

/** In whole days, hours or minutes. */
function span(ms: number): string {
  const unit = [DAY, 3_600_000].find((size) => ms >= size) ?? 60_000;
  return duration((Math.max(1, Math.floor(ms / unit)) * unit) / 1000);
}

/** When the certificate expires. Throws when a browser would refuse it. */
function checkCertificate(socket: TLSSocket, host: string): number {
  const expires = Date.parse(socket.getPeerCertificate().valid_to);
  if (socket.authorized) return expires;
  // Node gives the code of the error, whatever its types say.
  const code = String(socket.authorizationError);
  if (code === "CERT_HAS_EXPIRED" && expires < Date.now())
    throw new Failed(`The certificate expired ${span(Date.now() - expires)} ago`);
  if (code.includes("ALTNAME")) throw new Failed(`The certificate is not for ${host}`);
  throw new Failed(WORDS.get(code) ?? `The certificate is not trusted (${code})`);
}

const UNPACK = new Map([
  ["gzip", createGunzip],
  ["deflate", createInflate],
  ["br", createBrotliDecompress],
]);
/** The start of an answer. Unpacked piece by piece, so a small one can't fill the memory. */
async function readPage(response: IncomingMessage): Promise<string> {
  const unpack = UNPACK.get(response.headers["content-encoding"] ?? "")?.();
  const stream = unpack ? pipeline(response, unpack, () => undefined) : response;
  const chunks: Buffer[] = [];
  let left = MAX_PAGE;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    chunks.push(chunk.subarray(0, left));
    left -= chunk.length;
    if (left <= 0) break;
  }
  return Buffer.concat(chunks).toString();
}

/** What a failed answer said. JSON as its fields, because their names tell what is secret. */
function startOf(page: string): unknown {
  // Something that isn't text
  if (page.includes("\0")) return undefined;
  // A secret that is cut in half would not be recognised.
  if (page.length > MAX_OUTPUT) return page.slice(0, MAX_OUTPUT).replace(/[^\s,;<>]*$/, "");
  try {
    return JSON.parse(page) as unknown;
  } catch {
    return page;
  }
}

export interface Result {
  /** Why it failed. */
  problem?: string;
  output?: unknown;
  seconds: number;
  /** The certificate that expires first of those on the way, when all were good. */
  certificate?: { host: string; expires: number };
}

export interface CheckOptions {
  allowPrivate?: boolean;
  lookup?: Lookup;
}

/** Tries a site once, and always says how that went. */
export async function attempt(site: Site, options: CheckOptions = {}): Promise<Result> {
  const { allowPrivate = false, lookup = lookUp } = options;
  const started = performance.now();
  let isOver = false;
  let socket: Socket | undefined;
  let certificate: Result["certificate"];
  /** What is wrong if nothing more arrives. */
  let stuck = `No answer in ${duration(site.timeout)}`;

  async function open(url: URL): Promise<Socket> {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const found = (isIP(host) ? [host] : await lookup(host)).filter((address) =>
      isAllowed(address, allowPrivate),
    );
    if (isOver) throw new Failed(stuck);
    if (!found.length)
      // Not the address itself: its last part would be removed, which is confusing here.
      throw new Failed(`${isIP(host) ? "This" : host} is a private address, which is not checked`);
    const secure = url.protocol === "https:";
    const to = {
      host,
      port: Number(url.port) || (secure ? 443 : 80),
      autoSelectFamily: true,
      // It connects to the addresses that were just checked, and never asks for them again.
      lookup: (_host: string, _options: unknown, done: (...found: any[]) => void) =>
        done(
          null,
          found.map((address) => ({ address, family: isIP(address) })),
        ),
    };
    // An untrusted certificate is refused below, where its dates can still be read.
    const server = isIP(host) ? {} : { servername: host };
    const opened = secure
      ? connectTls({ ...to, ...server, rejectUnauthorized: false })
      : connect(to);
    socket = opened;
    opened.on("error", () => undefined);
    await once(opened, secure ? "secureConnect" : "connect");
    if (secure) {
      const expires = checkCertificate(opened as TLSSocket, host);
      if (!certificate || expires < certificate.expires) certificate = { host, expires };
    }
    return opened;
  }

  async function ask(url: URL): Promise<IncomingMessage> {
    const opened = await open(url);
    const headers = {
      host: url.host,
      "user-agent": "Hoofbeat (+https://github.com/lgtmoose/hoofbeat)",
      accept: "*/*",
      "accept-encoding": "gzip",
      connection: "close",
    };
    const path = url.pathname + url.search;
    const request = httpRequest({ createConnection: () => opened, path, headers });
    request.on("error", () => undefined).end();
    const [response] = (await once(request, "response")) as [IncomingMessage];
    return response;
  }

  async function load(): Promise<Pick<Result, "problem" | "output">> {
    let url = new URL(site.url);
    for (let redirects = 0; ; redirects++) {
      const response = await ask(url);
      const { statusCode: status = 0 } = response;
      const { location } = response.headers;
      const isRight = site.status ? status === site.status : status >= 200 && status < 300;
      if (!isRight && location && [301, 302, 303, 307, 308].includes(status)) {
        socket?.destroy();
        if (redirects === MAX_REDIRECTS)
          throw new Failed(`Redirected more than ${MAX_REDIRECTS} times`);
        const next = URL.canParse(location, url.href) ? new URL(location, url) : undefined;
        if (!next || !/^https?:$/.test(next.protocol))
          throw new Failed("Redirected to something that is not a web address");
        url = next;
        continue;
      }
      if (!isRight) stuck = `Answered ${status}, expected ${site.status ?? "200 to 299"}`;
      else stuck = `The answer did not finish in ${duration(site.timeout)}`;
      const page = await readPage(response).catch((error: unknown) => {
        if (isRight) throw error;
        return "";
      });
      if (!isRight) return { problem: stuck, output: startOf(page) };
      if (site.contains && !page.includes(site.contains))
        return { problem: `The page doesn't contain '${site.contains}'`, output: startOf(page) };
      const seconds = (performance.now() - started) / 1000;
      if (site.slowest && seconds > site.slowest)
        return { problem: `Answered in ${seconds.toFixed(1)} s, slower than ${site.slowest} s` };
      return {};
    }
  }

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Failed(stuck)), site.timeout * 1000);
  });
  const answer = await Promise.race([load(), timeout]).catch((error: unknown) => ({
    problem: words(error),
  }));
  isOver = true;
  clearTimeout(timer);
  socket?.destroy();
  const seconds = Math.round(performance.now() - started) / 1000;
  return { ...answer, seconds, ...(certificate && { certificate }) };
}

/** Runs the checks that are due. Each waits on its own, so none holds up another, or the jobs. */
export class Checker {
  #store: Store;
  #options: CheckOptions;
  /** The checks that are running, and whether each is known to be slow. */
  #running = new Map<number, boolean>();
  #slow = new Set<number>();
  #isStopped = false;

  constructor(store: Store, options: CheckOptions = {}) {
    this.#store = store;
    this.#options = options;
  }

  /** Called every second. Starts a few at a time, so that a restart causes no burst. */
  run(now: number) {
    const due = this.#store.dueChecks(now);
    let left = Math.ceil(due.total / SPREAD);
    let slow = [...this.#running.values()].filter(Boolean).length;
    for (const job of due.jobs) {
      if (!left || this.#running.size >= MAX_RUNNING) return;
      const isSlow = this.#slow.has(job.id);
      if (this.#running.has(job.id) || (isSlow && slow >= MAX_RUNNING / 2)) continue;
      this.#running.set(job.id, isSlow);
      if (isSlow) slow++;
      left--;
      void this.#check(job).finally(() => this.#running.delete(job.id));
    }
  }

  stop() {
    this.#isStopped = true;
  }

  async #check(job: Job) {
    try {
      const site = job.site as Site;
      let result = await attempt(site, this.#options);
      // One lost packet must not wake anybody.
      if (result.problem) result = await attempt(site, this.#options);
      if (result.seconds > SLOW) this.#slow.add(job.id);
      else this.#slow.delete(job.id);
      if (!this.#isStopped) await this.#store.write(() => this.#record(job, result));
    } catch (error) {
      console.error(`Can't store the result of the check "${job.name}":`, error);
      // It is still due. Without this, it would ask the site again every second.
      await new Promise((resolve) => setTimeout(resolve, 30_000).unref());
    }
  }

  #record({ id, created, site: asked }: Job, { problem, output, seconds, certificate }: Result) {
    const now = Date.now();
    const job = this.#store.job(id);
    // It was deleted, paused or changed while it ran.
    if (!job?.site || job.state.due === null) return;
    if (job.created !== created || JSON.stringify(job.site) !== JSON.stringify(asked)) return;
    const { project, name, env, site } = job;
    const result = problem ? { state: "fail" as const, why: problem } : { state: "ok" as const };
    this.#store.ping(
      project,
      { job: name, env, ...result, output, duration: seconds, isCheck: true },
      now,
    );
    if (!certificate) return;
    const { host, expires } = certificate;
    const isSoon = expires - now < site.certificateDays * DAY;
    if (isSoon && site.warned !== expires) {
      // An error is told once, and doesn't make a site that works look broken.
      const date = new Date(expires).toISOString().slice(0, 10);
      const message = `The certificate of ${host} expires in ${span(expires - now)}, on ${date}`;
      const data = { format: "check", fingerprint: [`certificate of ${host} until ${date}`] };
      const [issue] = this.#store.addEvents(project, [
        { time: now, kind: "error", env, level: "warning", message, data },
      ]);
      this.#store.setSite(id, { ...site, warned: expires, ...(issue && { issue }) });
    } else if (!isSoon && site.issue) {
      const { issue, ...rest } = site;
      if (this.#store.issue(issue)?.status === "open")
        this.#store.resolve(issue, "fixed", "Hoofbeat", now);
      this.#store.setSite(id, rest);
    }
  }
}
