// Website checks, and those of TCP ports, DNS and MCP servers. A check is a job whose pings Hoofbeat makes itself, so everything that works for
// a job works for a check. The person who adds one chooses the address, and the site chooses where
// it leads, so no address is connected to before it is known to be public.
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { lookup as askSystem, Resolver } from "node:dns/promises";
import { once } from "node:events";
import {
  type Agent,
  request as httpRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect, isIP, isIPv4, isIPv6, type Socket } from "node:net";
import { pipeline } from "node:stream";
import { setTimeout as pause } from "node:timers/promises";
import { connect as connectTls, TLSSocket } from "node:tls";
import { createGunzip } from "node:zlib";
import type { Init } from "./channels.ts";
import { VERSION } from "./health.ts";
import { duration, isQuiet, nextDue } from "./rules.ts";
import type { Event, Job, Store } from "./store.ts";
import { countEvents, measure } from "./watch.ts";

export type Rule = "equals" | "contains" | "exists";
/** What a check asks for and expects. How often it runs is its job's schedule. The fields are
 * checked in setup.ts and check-fields.ts. Everybody in the team sees them. */
export interface Site {
  /** Without it, "http", which is a web page or an API. */
  kind?: "http" | "mcp" | "tcp" | "dns" | "events" | "metric";
  /** Also tcp://host:port, dns://name, events:?text=checkout and metric:?name=queue.size */
  url: string;
  /** Without it, GET. */
  method?: string;
  /** Only the names, and that there is a body. The rest is in `Secrets`. */
  headers?: string[];
  body?: true;
  /** Seconds that one attempt may take. */
  timeout: number;
  /** The only status that is right. Without it, any 2xx is. */
  status?: number;
  contains?: string;
  /** Seconds. A right answer that took longer is a failure. */
  slowest?: number;
  /** Days before its certificate expires to say so. 0 is never. */
  certificateDays: number;
  /** The same for its domain name. Without it, 14. */
  domainDays?: number;
  /** A value in a JSON answer, such as data.items[0].state */
  jsonPath?: string;
  jsonIs?: Rule;
  jsonValue?: string;
  /** A header of the answer. */
  headerName?: string;
  headerIs?: Rule;
  headerValue?: string;
  /** For DNS: the type of the record, and what one of them must be. */
  record?: string;
  recordValue?: string;
  /** For events and metrics: how many minutes count, and what is right. Without it, "some". */
  minutes?: number;
  expect?: "some" | "usual" | "limits";
  least?: number;
  most?: number;
  /** Set by an agent, so it never asks a private address, whatever the settings say. */
  publicOnly?: true;
}
/** What a check sends that is never shown, logged or kept with its runs. */
export interface Secrets {
  headers?: Record<string, string>;
  body?: string;
}

const DAY = 86_400_000;
/** How long the date of a domain name counts when its registry doesn't answer. After a longer pause,
 * it may be from before the name was renewed. */
const KNOWN = 2 * DAY;
const MAX_REDIRECTS = 5;
/** The most of an answer that is read, after it is unpacked. */
const MAX_PAGE = 1024 * 1024;
const MAX_OUTPUT = 2000;
/** The most hosts that one check warns about. A site can lead to a new one each time. */
const MAX_WARNINGS = 10;
const MAX_RUNNING = 50;
/** Checks that took this many seconds share half of the places, so they can't take all of them. */
const SLOW = 3;
/** Even if all checks are due at once, starting them takes this many seconds. */
const SPREAD = 20;
const MAX_TOOLS = 1000;
/** Which registry answers for which domain names, from IANA. */
const REGISTRIES = "https://data.iana.org/rdap/dns.json";

function addresses(ranges: string): BlockList {
  const list = new BlockList();
  for (const [address = "", bits] of ranges.split(/\s+/).map((range) => range.split("/")))
    list.addSubnet(address, Number(bits), isIPv4(address) ? "ipv4" : "ipv6");
  return list;
}
const PRIVATE = addresses(
  "10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 172.16.0.0/12 192.168.0.0/16 ::1/128 fc00::/7",
);
/**
 * Never a website. First where clouds keep a server's own keys: AWS (also Google, Azure and most
 * others), Azure, Alibaba, AWS, Google, Oracle, Scaleway, Linode, Alibaba. Then what is reserved.
 */
const NEVER = addresses(
  `169.254.0.0/16 168.63.129.16/32 100.100.100.200/32 fd00:ec2::/32 fd20:ce::254/128
   fd00:c1::a9fe:a9fe/128 fd00:42::42/128 fd00:a9fe:a9fe::1/128 fd00:100::100:200/128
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
class Failed extends Error {
  output: unknown;
  constructor(message: string, output?: unknown) {
    super(message);
    this.output = output;
  }
}

export type Lookup = (host: string) => Promise<string[]>;

/** Not dns.lookup(): it has four places for the whole process, and alerts need them too.
 * A new resolver each time, because one keeps the name servers it started with. */
const dns = () => new Resolver({ timeout: 2000, tries: 2 });
/** `from` is another resolver in tests. */
export async function lookUp(host: string, from: Pick<Resolver, "resolve4" | "resolve6"> = dns()) {
  const found: string[] = [];
  const add = async (answer: Promise<string[]>) => void found.push(...(await answer));
  const four = add(from.resolve4(host));
  const all = Promise.allSettled([four, add(from.resolve6(host))]);
  // Some name servers never answer questions about IPv6.
  await Promise.race([all, four.then(() => pause(300)).catch(() => all)]);
  if (found.length) return found;
  const isMissing = !/"code":"(?!ENOTFOUND|ENODATA)/.test(JSON.stringify(await all));
  throw new Failed(isMissing ? `The name ${host} was not found` : `Looking up ${host} failed`);
}

const AGENT = "Hoofbeat (+https://github.com/lgtmoose/hoofbeat)";

/** As fetch() does it, so it also knows /etc/hosts. */
export const ofSystem: Lookup = async (host) =>
  (await askSystem(host, { all: true })).map(({ address }) => address);

/** Like fetch(), but it never connects to an address that isn't allowed, wherever a name leads. */
export const safeFetch =
  (allowPrivate: boolean, lookup: Lookup = ofSystem, agent: Agent | false = false) =>
  async (
    address: string,
    { headers, body, signal, method }: Omit<Init, "body"> & { body: string | Buffer },
  ): Promise<Response> => {
    const url = new URL(address);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const lost = (cause: unknown): never => {
      signal.throwIfAborted();
      throw new Error("It can't be reached", { cause });
    };
    const list = (isIP(host) ? [host] : await lookup(host).catch(lost))
      .filter((one) => isAllowed(one, allowPrivate))
      .map((one) => ({ address: one, family: isIP(one) }));
    if (!list.length) {
      const reason = "a private address, which HOOFBEAT_CHECK_PRIVATE=true allows";
      throw new Error(`This leads to ${reason}`, { cause: { code: reason } });
    }
    const ask = async (by: Agent | false): Promise<IncomingMessage> => {
      const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
        method,
        headers: { "user-agent": AGENT, ...headers, "content-length": Buffer.byteLength(body) },
        signal,
        agent: by,
        autoSelectFamily: true,
        // Usually Node gives up after 250 ms, which is too short for another continent.
        autoSelectFamilyAttemptTimeout: 2000,
        lookup: (_host: string, _options: unknown, done: (...all: any[]) => void) =>
          done(null, list),
      } as RequestOptions);
      // Also for what goes wrong after the answer began, which would otherwise stop Hoofbeat.
      request.on("error", () => undefined).end(body);
      // Not every end of a request is an error, such as an answer that wants another protocol.
      try {
        return ((await once(request, "response", { signal })) as [IncomingMessage])[0];
      } catch (error) {
        // The other side can close an open connection just when it is used again.
        return request.reusedSocket && !signal.aborted ? ask(false) : lost(error);
      }
    };
    const response = await ask(agent);
    // Its status is known, so an answer that breaks off is no reason to send it again.
    const text = await readPage(response).catch(() => "");
    const { statusCode: status = 500, headers: got } = response;
    const wait = got["retry-after"];
    // Response refuses these, which must not make a message that arrived look refused.
    if (status < 200 || status > 599)
      throw new Error(`It answered ${status}`, { cause: { code: `status ${status}` } });
    const isEmpty = !text || [204, 205, 304].includes(status);
    return new Response(isEmpty ? null : text, {
      status,
      headers: wait ? { "retry-after": wait } : {},
    });
  };

const WORDS = new Map([
  ["ECONNREFUSED", "The connection was refused"],
  ["ECONNRESET", "The connection was closed before the answer was complete"],
  ["HPE_HEADER_OVERFLOW", "The answer has more than 256 KB of headers"],
  ["CERT_NOT_YET_VALID", "The certificate is not valid yet"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "The certificate is self-signed"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "The certificate is signed by an unknown authority"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "The certificate is signed by an unknown authority"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "The server doesn't send the whole certificate chain"],
  ["CERT_HAS_EXPIRED", "A certificate that signs the site's own has expired"],
]);
export function words(error: unknown): string {
  if (error instanceof Failed) return error.message;
  if (error instanceof RangeError) return "The answer is nested too deeply";
  const { code = "unknown" } = error as NodeJS.ErrnoException;
  if (code.startsWith("HPE_")) return WORDS.get(code) ?? "The answer is not valid HTTP";
  if (/UNREACH|^ETIMEDOUT/.test(code)) return "The server can't be reached";
  if (code.startsWith("Z_")) return "The answer could not be unpacked";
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

/** The start of an answer. Unpacked piece by piece, so a small one can't fill the memory. */
async function* pieces(response: IncomingMessage): AsyncGenerator<Buffer> {
  const unpack = response.headers["content-encoding"] === "gzip" ? createGunzip() : undefined;
  const stream = unpack ? pipeline(response, unpack, () => undefined) : response;
  let isEmpty = true;
  response.once("data", () => (isEmpty = false));
  let left = MAX_PAGE;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      yield chunk.subarray(0, left);
      left -= chunk.length;
      if (left <= 0) return;
    }
  } catch (error) {
    // An empty page may still be called gzip.
    if (!isEmpty || !response.complete) throw error;
  }
}
async function readPage(response: IncomingMessage): Promise<string> {
  const all: Buffer[] = [];
  for await (const piece of pieces(response)) all.push(piece);
  return Buffer.concat(all).toString();
}

type Fields = Record<string, unknown>;
/** The answer to a call of an MCP server, as JSON or as a stream of events that may never end. */
async function readReply(response: IncomingMessage, id: number): Promise<Fields | undefined> {
  const find = (text: string) => {
    try {
      const all = [JSON.parse(text)].flat() as Fields[];
      return all.find((one) => one["id"] === id && ("result" in one || "error" in one));
    } catch {
      return undefined;
    }
  };
  if (!/^text\/event-stream/i.test(response.headers["content-type"] ?? ""))
    return find(await readPage(response));
  const decoder = new TextDecoder();
  let [rest, data] = ["", ""];
  for await (const chunk of pieces(response)) {
    rest += decoder.decode(chunk, { stream: true });
    // Without a new line, there is nothing to look for. Looking each time could take minutes.
    if (!chunk.includes(10)) continue;
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("data:")) data += line.slice(5);
      if (line.trim()) continue;
      const found = find(data);
      if (found) return found;
      data = "";
    }
  }
  return undefined;
}

/** The value at a path such as data.items[0].state */
function valueAt(value: unknown, path: string): unknown {
  for (const key of path
    .replace(/\[(\d+)\]/g, ".$1")
    .replace(/^\./, "")
    .split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
    value = (value as Fields)[key];
  }
  return value;
}

/** What is wrong with a value, as the end of a sentence. */
function broken(value: unknown, is: Rule = "exists", wanted = ""): string | undefined {
  if (value === undefined) return "is missing";
  // Numbers, true and null are compared as they are written.
  const plain = (one: unknown) => (typeof one === "object" && one ? undefined : String(one));
  if (is === "equals" && plain(value) !== wanted) return `is not '${wanted}'`;
  const has = Array.isArray(value)
    ? value.some((one) => plain(one) === wanted)
    : plain(value)?.includes(wanted);
  return is === "contains" && !has ? `doesn't contain '${wanted}'` : undefined;
}

/** Changes when the value does, but not with the order of its fields. */
const digest = (value: unknown) => {
  const sorted = JSON.stringify(value, (_, one: unknown) =>
    typeof one === "object" && one && !Array.isArray(one)
      ? Object.fromEntries(Object.entries(one).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : one,
  );
  return createHash("sha256")
    .update(sorted ?? "")
    .digest("base64url")
    .slice(0, 16);
};

/** Methods that change nothing, so they can be tried again and sent on to another site. */
const SAFE = ["GET", "HEAD", "OPTIONS"];
/** An order must not be placed twice. */
export const canRepeat = ({ method = "GET" }: Site) => SAFE.includes(method);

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
  /** The good certificates on the way. The host has its port: each can have its own. */
  certificates: { host: string; expires: number }[];
  /** Something reached the site, so trying again could do it twice. */
  hasSent: boolean;
  /** Each tool of an MCP server, with a digest of its input. */
  tools?: [string, string][];
  /** What was counted, instead of the time that it took. */
  metrics?: Record<string, number>;
  /** When it can have begun to fail, for what only shows later. */
  broke?: number;
  /** What was wrong is over, but something else is wrong now. */
  isOther?: true;
  /** Something else can be the reason, so this says nothing. It is when to count again. */
  again?: number | null;
}

export interface CheckOptions {
  allowPrivate?: boolean;
  lookup?: Lookup;
  /** Another resolver, and another list of the registries of domain names, in tests. */
  resolver?: Resolver;
  registries?: string;
}

interface Asked {
  method: string;
  headers: Record<string, string>;
  body?: string | undefined;
}

/** Tries a site once, and always says how that went. */
export async function attempt(
  site: Site,
  options: CheckOptions = {},
  secrets: Secrets = {},
  /** Gets the page of a right answer. */
  use?: (page: string) => void,
): Promise<Result> {
  const { lookup = lookUp } = options;
  const allowPrivate = Boolean(options.allowPrivate && !site.publicOnly);
  const started = performance.now();
  let isOver = false;
  let socket: Socket | undefined;
  let hasSent = false;
  let tools: Result["tools"];
  /** Ends the session with an MCP server. */
  let leave: (() => Promise<unknown>) | undefined;
  /** Where the last right answer came from. */
  let last = new URL(site.url);
  const certificates: Result["certificates"] = [];
  /** An answer may repeat what it was sent, whole or in part, so then it isn't kept. */
  const keep = (page: string) => (site.headers || site.body ? undefined : startOf(page));
  /** What is wrong if nothing more arrives. */
  let stuck = `No answer in ${duration(site.timeout)}`;

  async function open(url: URL): Promise<Socket> {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const found = isIP(host) ? [host] : await lookup(host);
    const usable = (family: number) =>
      found.filter((one) => isIP(one) === family && isAllowed(one, allowPrivate)).slice(0, 2);
    // IPv4 first, and two of each: more would leave each too little time.
    const list = [...usable(4), ...usable(6)].map((address) => ({
      address,
      family: isIP(address),
    }));
    if (isOver) throw new Failed(stuck);
    if (!list.length)
      // Not the address itself: its last part would be removed, which is confusing here.
      throw new Failed(`${isIP(host) ? "This" : host} is a private address, which is not checked`);
    const share = (site.timeout * 1000) / (list.length + 1);
    const secure = url.protocol === "https:";
    const to = {
      host,
      port: Number(url.port) || (secure ? 443 : 80),
      autoSelectFamily: true,
      // Time for each address, and as much for the answer. Usually Node gives up after 250 ms.
      autoSelectFamilyAttemptTimeout: Math.max(1000, Math.ceil(share)),
      // It connects to the addresses that were just checked, and never asks for them again.
      lookup: (_host: string, _options: unknown, done: (...all: any[]) => void) => done(null, list),
    };
    socket?.destroy();
    // An untrusted certificate is refused below, where its dates can still be read.
    const server = isIP(host) ? {} : { servername: host };
    const trust = { ...server, rejectUnauthorized: false };
    const opened = secure ? connectTls({ ...to, ...trust }) : connect(to);
    socket = opened;
    opened.on("error", () => undefined);
    await once(opened, secure ? "secureConnect" : "connect");
    if (opened instanceof TLSSocket) {
      const expires = checkCertificate(opened, host);
      if (!certificates.some((one) => one.host === url.host && one.expires === expires))
        certificates.push({ host: url.host, expires });
    }
    return opened;
  }

  async function ask(url: URL, { method, headers, body }: Asked): Promise<IncomingMessage> {
    const opened = await open(url);
    hasSent = true;
    const all: Record<string, string | number> = {
      host: url.host,
      "user-agent": AGENT,
      accept: "*/*",
      "accept-encoding": "gzip",
    };
    for (const [name, value] of Object.entries(headers)) all[name.toLowerCase()] = value;
    // Node leaves it out for some methods, and then the body is lost.
    if (body !== undefined || !["GET", "HEAD", "OPTIONS", "DELETE"].includes(method))
      all["content-length"] = Buffer.byteLength(body ?? "");
    const how = { createConnection: () => opened, headers: all, maxHeaderSize: 256 * 1024 };
    const request = httpRequest({ ...how, method, path: url.pathname + url.search });
    request.on("error", () => undefined).end(body);
    return (await once(request, "response"))[0] as IncomingMessage;
  }

  /** The right answer, after redirects. */
  async function follow(sent: Asked): Promise<IncomingMessage> {
    let { method, headers, body } = sent;
    let url = new URL(site.url);
    for (let redirects = 0; ; redirects++) {
      const response = await ask(url, { method, headers, body });
      const { statusCode: status = 0, headers: got } = response;
      const isRight = site.status ? status === site.status : status >= 200 && status < 300;
      if (!isRight && got.location && [301, 302, 303, 307, 308].includes(status)) {
        socket?.destroy();
        if (redirects === MAX_REDIRECTS)
          throw new Failed(`Redirected more than ${MAX_REDIRECTS} times`);
        // Node reads headers as Latin-1, and many sites send UTF-8.
        const raw = Buffer.from(got.location, "latin1");
        const to = isUtf8(raw) ? raw.toString() : got.location;
        const next = URL.canParse(to, url.href) ? new URL(to, url) : undefined;
        if (!next || !/^https?:$/.test(next.protocol))
          throw new Failed("Redirected to something that is not a web address");
        // As browsers do it.
        if (status === 303 ? method !== "HEAD" : status < 303 && method === "POST") {
          [method, body] = ["GET", undefined];
          const rest = Object.entries(headers).filter(([name]) => !/^content-/i.test(name));
          headers = Object.fromEntries(rest);
        }
        if (next.origin !== url.origin) {
          if (!SAFE.includes(method))
            throw new Failed(`Redirected to another site, where a ${method} is not sent on`);
          [headers, body] = [{}, undefined];
        }
        url = next;
        continue;
      }
      if (isRight) {
        stuck = `The answer did not finish in ${duration(site.timeout)}`;
        last = url;
        return response;
      }
      stuck = `Answered ${status}, expected ${site.status ?? "200 to 299"}`;
      throw new Failed(stuck, keep(await readPage(response).catch(() => "")));
    }
  }

  async function load() {
    const { headers = {}, body } = secrets;
    const response = await follow({ method: site.method ?? "GET", headers, body });
    const page = await readPage(response);
    const fail = (problem: string) => {
      throw new Failed(problem, keep(page));
    };
    const { contains, jsonPath, headerName } = site;
    if (contains && !page.includes(contains)) fail(`The page doesn't contain '${contains}'`);
    if (headerName) {
      const value = [response.headers[headerName.toLowerCase()]].flat().join(", ");
      const wrong = broken(value || undefined, site.headerIs, site.headerValue);
      if (wrong) fail(`The header '${headerName}' ${wrong}`);
    }
    if (jsonPath) {
      let json: unknown;
      try {
        json = JSON.parse(page);
      } catch {
        fail(page.length < MAX_PAGE ? "The answer is not JSON" : "The answer is over 1 MB of JSON");
      }
      const wrong = broken(valueAt(json, jsonPath), site.jsonIs, site.jsonValue);
      if (wrong) fail(`The JSON value '${jsonPath}' ${wrong}`);
    }
    use?.(page);
  }

  /** Connects to an MCP server over streamable HTTP, as an agent does, and lists its tools. */
  async function listTools() {
    let id = 0;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(secrets.headers ?? {}))
      headers[name.toLowerCase()] = value;
    headers["content-type"] = "application/json";
    headers["accept"] = "application/json, text/event-stream";
    const call = async (method: string, params?: Fields): Promise<Fields> => {
      stuck = `No answer to ${method} in ${duration(site.timeout)}`;
      const call = { jsonrpc: "2.0", ...(params && { id: ++id }), method, params };
      const response = await follow({ method: "POST", headers, body: JSON.stringify(call) });
      const session = response.headers["mcp-session-id"];
      if (method === "initialize" && typeof session === "string") {
        headers["mcp-session-id"] = session;
        const from = last;
        // Another site may have answered a GET, and must not get the headers.
        if (from.origin === new URL(site.url).origin)
          leave = () => ask(from, { method: "DELETE", headers });
      }
      if (!params) return {};
      const reply = await readReply(response, id);
      if (!reply) throw new Failed(`The answer to ${method} is not from an MCP server`);
      const { result, error } = reply;
      if (typeof result === "object" && result) return result as Fields;
      throw new Failed(`The MCP server refused ${method}`, keep(JSON.stringify(error ?? null)));
    };
    const clientInfo = { name: "Hoofbeat", version: VERSION };
    const wanted = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo };
    const { protocolVersion, capabilities } = await call("initialize", wanted);
    if (typeof protocolVersion !== "string" || !/^[\w.-]{1,40}$/.test(protocolVersion))
      throw new Failed("The answer to initialize is not from an MCP server");
    headers["mcp-protocol-version"] = protocolVersion;
    await call("notifications/initialized");
    const found = new Map<string, string>();
    // A server may have only resources or prompts.
    const hasTools = Boolean((capabilities as Fields | null | undefined)?.["tools"]);
    let cursor: unknown;
    while (hasTools) {
      const list = await call("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(list["tools"])) throw new Failed("The MCP server didn't list its tools");
      for (const tool of list["tools"] as (Fields | null)[])
        if (typeof tool?.["name"] === "string")
          found.set(tool["name"].slice(0, 128), digest(tool["inputSchema"]));
      if (found.size > MAX_TOOLS)
        throw new Failed(`The MCP server has more than ${MAX_TOOLS} tools`);
      cursor = list["nextCursor"];
      if (!cursor) break;
    }
    tools = [...found];
  }

  async function resolve() {
    const { record = "A", recordValue } = site;
    const { hostname } = new URL(site.url);
    const resolver = options.resolver ?? dns();
    const found = (await resolver.resolve(hostname, record).catch(({ code }: { code: unknown }) => {
      if (code === "ENOTFOUND") throw new Failed(`The name ${hostname} was not found`);
      if (code === "ENODATA") throw new Failed(`${hostname} has no ${record} record`);
      throw new Failed(`Looking up ${hostname} failed`);
    })) as (string | string[] | { priority: number; exchange: string })[];
    // Long texts come in parts, and a mail server with its priority.
    const values = found.map((one) => {
      if (typeof one === "string") return one;
      return Array.isArray(one) ? one.join("") : `${one.priority} ${one.exchange}`;
    });
    if (/^A+$/.test(record) && !values.every((one) => isAllowed(one, allowPrivate)))
      throw new Failed(`${hostname} is a private address, which is not checked`);
    if (!recordValue) return;
    const plain = (one: string) => {
      if (record === "TXT") return one;
      return isIPv6(one) ? new URL(`http://[${one}]`).host : one.toLowerCase().replace(/\.$/, "");
    };
    const isRight = (one: string) =>
      plain(one) === plain(recordValue) ||
      (record === "MX" && plain(one.replace(/^\d+ /, "")) === plain(recordValue));
    // Not the value: the last part of an address would be removed, which is confusing here.
    if (!values.some(isRight))
      throw new Failed(`No ${record} record of ${hostname} has the expected value`);
  }

  const kinds = { http: load, mcp: listTools, tcp: () => open(new URL(site.url)), dns: resolve };
  const { kind = "http" } = site;
  async function run(): Promise<Pick<Result, "problem" | "output">> {
    if (kind !== "events" && kind !== "metric") await kinds[kind]();
    const seconds = (performance.now() - started) / 1000;
    if (site.slowest && seconds > site.slowest)
      return { problem: `Answered in ${seconds.toFixed(1)} s, slower than ${site.slowest} s` };
    return {};
  }

  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Failed(stuck)), site.timeout * 1000);
  let isLate = false;
  void late.promise.catch(() => (isLate = true));
  const answer = await Promise.race([run(), late.promise]).catch((error: unknown) => ({
    problem: words(error),
    output: error instanceof Failed ? error.output : undefined,
  }));
  clearTimeout(timer);
  const seconds = Math.round(performance.now() - started) / 1000;
  // Without this, each run would leave a session behind. It isn't a part of the check.
  if (leave && !isLate) await Promise.race([leave().catch(() => undefined), pause(1000)]);
  isOver = true;
  socket?.destroy();
  return { ...answer, seconds, certificates, hasSent, ...(tools && { tools }) };
}

/** The names that may be registered for a site, the shortest first, as no rule says where a
 * registry's own part ends: example.com, but example.co.uk. */
export function domainsOf({ url, domainDays }: Site): string[] {
  const { protocol, hostname } = new URL(url);
  const labels = hostname.replace(/\.$/, "").split(".");
  if (protocol !== "https:" || domainDays === 0 || isIP(hostname)) return [];
  return [2, 3, 4]
    .filter((count) => count <= labels.length)
    .map((count) => labels.slice(-count).join("."));
}

type Registries = { services: [ends: string[], urls: string[]][] };

/** Runs the checks that are due. Each waits on its own, so none holds up another, or the jobs. */
export class Checker {
  #store: Store;
  #options: CheckOptions;
  /** The checks that are running, and whether each is known to be slow. */
  #running = new Map<number, boolean>();
  #slow = new Set<number>();
  /** Events are counted for one check at a time, and those that wait take no place. */
  #isCounting = false;
  #interrupted = new Map<number, [number, number]>();
  /** Set when Hoofbeat stops. Results that come after that are dropped. */
  isStopped = false;
  #registries: Registries | undefined;
  #listed = 0;
  /** When domain names are looked up again. */
  #next = 0;

  constructor(store: Store, options: CheckOptions = {}) {
    this.#store = store;
    this.#options = options;
  }

  /**
   * Called every second. Starts a few at a time, so that a restart causes no burst. After one that
   * counted events, `isNext` starts only the next one that does.
   */
  async run(now: number, isNext = false) {
    if (now >= this.#next) {
      this.#next = Infinity;
      void this.#lookUpDomains()
        .catch((error: unknown) => console.error("Can't look up domain names:", error))
        .finally(() => (this.#next = Date.now() + 60_000));
    }
    const due = this.#store.dueChecks(now);
    let left = Math.ceil(due.total / SPREAD);
    let slow = [...this.#running.values()].filter(Boolean).length;
    for (const job of due.jobs) {
      if (!left || this.#running.size >= MAX_RUNNING) return;
      const isSlow = this.#slow.has(job.id);
      const isEvents = job.site?.kind === "events";
      if (isEvents ? this.#isCounting : isNext) continue;
      if (this.#running.has(job.id) || (isSlow && slow >= MAX_RUNNING / 2)) continue;
      this.#running.set(job.id, isSlow);
      if (isSlow) slow++;
      left--;
      void this.#check(job).finally(() => {
        this.#running.delete(job.id);
        // Without waiting for the second to end, or many of them would fall behind. If it fails, that
        // second tells.
        if (isEvents && !this.isStopped) this.run(Date.now(), true).catch(() => undefined);
      });
    }
  }

  async #check(job: Job) {
    try {
      const site = job.site as Site;
      const secrets = this.#store.secrets(job.id);
      let began = Date.now();
      const ask = () => {
        if (site.kind === "metric") return measure(this.#store, job);
        if (site.kind !== "events") return attempt(site, this.#options, secrets);
        this.#isCounting = true;
        return countEvents(this.#store, job, this.#interrupted).finally(
          () => (this.#isCounting = false),
        );
      };
      let result = await ask();
      // One lost packet must not wake anybody.
      if (result.problem && (canRepeat(site) || !result.hasSent)) {
        began = Date.now();
        result = await ask();
      }
      if (result.seconds > SLOW) this.#slow.add(job.id);
      else this.#slow.delete(job.id);
      if (!this.isStopped) await this.#store.write(() => this.#record(job, secrets, result, began));
    } catch (error) {
      console.error(`Can't store the result of the check "${job.name}":`, error);
      // It is still due. Without this, it would ask the site again every second.
      await pause(30_000, undefined, { ref: false });
    }
  }

  /** Looks up when domain names expire: one at a time, and each once a day. */
  async #lookUpDomains() {
    const store = this.#store;
    for (const { site, state } of store.jobs()) {
      for (const name of site && state.due !== null ? domainsOf(site) : []) {
        if (this.isStopped) return;
        let known = store.domain(name);
        if (!known || Math.abs(Date.now() - known.asked) > DAY) {
          const expires = await this.#expiry(name);
          if (this.isStopped) return;
          await store.write(() =>
            store.run(
              `INSERT INTO domains VALUES (?1, ?2, ?3) ON CONFLICT DO UPDATE
               SET asked = ?2, expires = coalesce(?3, iif(?2 - asked < ${KNOWN}, expires, NULL))`,
              name,
              Date.now(),
              expires,
            ),
          );
          known = store.domain(name);
          // Registries refuse those who ask too fast.
          await pause(500, undefined, { ref: false });
        }
        if (known?.expires) break;
      }
    }
  }

  /** Not every registry can be asked, and some don't say it. That is never a problem. */
  async #expiry(name: string): Promise<number | null> {
    const get = async (url: string) => {
      let page = "";
      const site = { url, timeout: 10, certificateDays: 0 };
      await attempt(site, this.#options, {}, (found) => (page = found));
      return JSON.parse(page) as unknown;
    };
    try {
      if (Math.abs(Date.now() - this.#listed) > DAY) {
        this.#registries = (await get(this.#options.registries ?? REGISTRIES)) as Registries;
        this.#listed = Date.now();
      }
      const end = name.split(".").at(-1) as string;
      const urls = this.#registries?.services.find(([ends]) => ends.includes(end))?.[1];
      const server = urls?.find((url) => url.startsWith("https://"));
      if (!server) return null;
      const { events } = (await get(new URL(`domain/${name}`, server).href)) as {
        events: { eventAction: string; eventDate: string }[];
      };
      const date = events.find(({ eventAction }) => eventAction === "expiration")?.eventDate;
      return Date.parse(date ?? "") || null;
    } catch {
      return null;
    }
  }

  /** Tells something about a check that works, as an error. Returns its issue. */
  #warn({ id, project, env }: Job, now: number, message: string, fingerprint: string) {
    // As it is, the numbers in it could be taken for a card's and removed.
    const data = { format: "check", fingerprint: [digest(fingerprint)] };
    const event: Event = { time: now, kind: "error", env, level: "warning", message, data };
    const [issue] = this.#store.addEvents(project, [event], { isOwn: true });
    this.#store.run("UPDATE issues SET owner = ? WHERE id = ?", id, issue ?? 0);
    return this.#store.issue(issue ?? 0);
  }

  /** Tells once when tools of an MCP server are gone, or want another input. */
  #compare(job: Job, url: string, tools: [string, string][], now: number) {
    const [row] = this.#store.rows("SELECT tools FROM check_state WHERE job = ?", job.id);
    const before = JSON.parse(String(row?.["tools"] ?? "[]")) as [string, string][];
    const after = new Map(tools);
    const gone = before.filter(([name]) => !after.has(name));
    const changed = tools.filter(([name, input]) =>
      before.some(([one, was]) => one === name && was !== input),
    );
    const names = (list: [string, string][]) =>
      list
        .slice(0, 5)
        .map(([name]) => `'${name}'`)
        .join(", ") + (list.length > 5 ? ` and ${list.length - 5} more` : "");
    if (gone.length || changed.length) {
      const what = [
        gone.length && `no longer has ${names(gone)}`,
        changed.length && `changed the input of ${names(changed)}`,
      ];
      const message = `The MCP server ${new URL(url).host} ${what.filter(Boolean).join(" and ")}`;
      const print = `${job.id} ${job.created} tools ${digest([gone, changed])}`;
      // It stays closed for an hour after it was fixed. Until then, this is tried again.
      if (this.#warn(job, now, message, print)?.status === "fixed") return;
    }
    const sql = "UPDATE check_state SET tools = ? WHERE job = ?";
    this.#store.run(sql, JSON.stringify(tools), job.id);
  }

  #record({ id, created, site: asked, config }: Job, sent: Secrets, result: Result, began: number) {
    const { problem, broke, output, seconds, metrics, certificates, tools, hasSent } = result;
    const now = Date.now();
    const store = this.#store;
    const job = store.job(id);
    // It was deleted, paused or changed while it ran.
    if (!job?.site || job.state.due === null) return;
    const isSame = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    if (job.created !== created || !isSame(job.site, asked) || !isSame(store.secrets(id), sent))
      return;
    if (result.again !== undefined) {
      const next = nextDue(job.config, now);
      const due = next && Math.min(next, Math.max(now + 1000, result.again ?? next));
      return store.update(job, job.config, { ...job.state, due }, now);
    }
    const { project, name, env, site } = job;
    const how = problem ? { state: "fail" as const, why: problem } : { state: "ok" as const };
    // Under the setting that it began with too: the work may have been cut short since.
    const wasQuiet = isQuiet(config, began) || isQuiet(job.config, began);
    const isOver = wasQuiet && !isQuiet(job.config, now);
    // It is still due, so it runs again at once.
    if (isOver && (canRepeat(site) || !hasSent)) return;
    const told = {
      output,
      ...(metrics ? { metrics } : { duration: seconds }),
      isCheck: true as const,
      broke,
    };
    const isExcused = isOver && Boolean(problem);
    const saved = store.ping(project, { job: name, env, ...how, ...told, isExcused }, now);
    // A moment later, so that the alert that is over closes first. It was never right in between.
    const { lastGood } = job.state;
    const other = { ...saved.state, lastGood, bad: config.failures - 1, due: now + 5000 };
    delete other.broke;
    if (result.isOther) store.update(saved, saved.config, other, now);
    // Planned work may change what follows, and it is seen again after it.
    if (wasQuiet || isQuiet(job.config, now)) return;
    if (tools) this.#compare(job, site.url, tools, now);
    const ends = certificates.map(({ host, expires }) => ({
      host,
      expires,
      days: site.certificateDays,
      what: `The certificate of ${host}`,
    }));
    const known = (name: string) => {
      const { asked = 0, expires = null } = store.domain(name) ?? {};
      return now - asked < KNOWN ? Number(expires) : 0;
    };
    const domain = domainsOf(site).find(known);
    if (domain) {
      const expires = known(domain);
      const [host, what] = [`domain ${domain}`, `The domain name ${domain}`];
      ends.push({ host, expires, days: site.domainDays ?? 14, what });
    }
    for (const { host, expires, days, what } of ends) {
      const [said] = store.warnings(id, host);
      // Another server of the same site may still have the old one, or be down.
      if (said && !problem && expires > said.expires) store.closeWarnings(id, now, host);
      if (expires - now >= days * DAY || store.warnings(id, host).length) continue;
      if (store.warnings(id).length >= MAX_WARNINGS) continue;
      // An error is told once, and doesn't make a site that works look broken.
      const date = new Date(expires).toISOString().slice(0, 10);
      const when = expires < now ? "expired" : `expires in ${span(expires - now)},`;
      const issue = this.#warn(
        job,
        now,
        `${what} ${when} on ${date}`,
        `${id} ${created} ${host} ${date}`,
      );
      // It stays closed for an hour after it was fixed. Until then, this is tried again.
      if (issue?.status === "open")
        store.run(
          "INSERT OR REPLACE INTO warnings VALUES (?, ?, ?, ?)",
          issue.id,
          id,
          host,
          expires,
        );
    }
  }
}
