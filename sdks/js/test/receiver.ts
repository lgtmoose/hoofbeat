// A Hoofbeat server's stand-in that keeps what it gets.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, beforeEach } from "node:test";
import { flush, init } from "../src/index.ts";

export const requests: { url: string; body: any }[] = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    requests.push({ url: request.url ?? "", body: JSON.parse(body) });
    response.writeHead(202).end("{}");
  });
}).listen(0);
export const dsn = `http://key@localhost:${(server.address() as AddressInfo).port}/1`;
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  requests.length = 0;
  init({ dsn, env: "test", uncaught: false });
});

const plain = ({ stringValue, arrayValue }: any) =>
  stringValue ?? arrayValue.values.map((one: any) => one.stringValue);

/** The attributes of each error that arrived. */
export async function errors(): Promise<Record<string, any>[]> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  await flush();
  return requests
    .filter(({ url }) => url === "/v1/logs")
    .map(({ body }) =>
      Object.fromEntries(
        body.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.map((one: any) => [
          one.key,
          plain(one.value),
        ]),
      ),
    );
}

/** What was sent about jobs. */
export async function pings(): Promise<any[]> {
  await flush();
  return requests
    .filter(({ url }) => url.startsWith("/p/"))
    .map(({ url, body }) => ({ job: decodeURIComponent(url.slice("/p/key/".length)), ...body }));
}

export async function until(isDone: () => boolean): Promise<void> {
  for (let tries = 0; !isDone(); tries++) {
    if (tries > 1000) throw new Error("This took too long.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
