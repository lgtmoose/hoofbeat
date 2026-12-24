import "reflect-metadata";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { request as call } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { setTimeout as sleep } from "node:timers/promises";
import * as nest from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import express5 from "express";
import express4 from "express4";
import fastify from "fastify";
import { addStep, capture, setTag, setUser } from "../src/index.ts";
import { watch as watchExpress } from "../src/express.ts";
import { watch as watchFastify } from "../src/fastify.ts";
import { watch as watchNest } from "../src/nestjs.ts";
import { onRequestError, watch as watchNext } from "../src/next.ts";
import { errors, requests } from "./receiver.ts";

const closers: (() => unknown)[] = [];
afterEach(() => closers.splice(0).map((close) => close()));

const secrets = { authorization: "Bearer hidden-1", cookie: "a=hidden-2" };
const failed = (id: string, status?: number) =>
  Object.assign(new Error(`failed ${id}`), status && { status, statusCode: status });
const what = (error: Record<string, any> | undefined) => [
  error?.["http.request.method"],
  error?.["http.route"],
  error?.["http.response.status_code"],
];

/** Sends 100 requests at once, each with a body, and each failing in its own context. */
async function isKeptApart(url: (id: number) => string) {
  const ids = Array.from({ length: 100 }, (_, index) => index + 1000);
  await Promise.all(
    ids.map((id) =>
      fetch(url(id), {
        method: "POST",
        headers: { ...secrets, "content-type": "application/json" },
        body: JSON.stringify({ user: id, secret: "hidden-3".repeat(id % 7 ? 1 : 10_000) }),
      }).then((response) => response.text()),
    ),
  );
  const all = await errors();
  assert.equal(all.length, ids.length);
  for (const error of all) {
    const id = error["exception.message"].split(" ")[1];
    assert.equal(error["user.id"], id);
    assert.equal(error["hoofbeat.steps"].length, 1);
    assert.match(error["hoofbeat.steps"][0], new RegExp(`step ${id}$`));
  }
  assert.doesNotMatch(JSON.stringify(requests), /hidden/, "no body, cookie, query or header");
  return all;
}

for (const [name, express] of [
  ["Express 4", express4],
  ["Express 5", express5],
] as const) {
  const start = (prepare: (app: any) => void, after?: (app: any) => void) => {
    const app = (express as any)();
    app.set("env", "test"); // Express prints errors otherwise.
    app.use((express as any).json());
    prepare(app);
    watchExpress(app);
    after?.(app);
    const server = app.listen(0);
    closers.push(() => (server.closeAllConnections(), server.close()));
    return `http://localhost:${(server.address() as AddressInfo).port}`;
  };

  test(`${name}: each request has its own context, and errors carry the route's pattern`, async () => {
    const base = start((app) => {
      const orders = (express as any).Router();
      orders.post("/orders/:order", async (request: any, _response: any, next: any) => {
        setUser(request.body.user);
        await sleep(Math.random() * 20);
        addStep(`step ${request.body.user}`);
        await sleep(Math.random() * 20);
        next(failed(request.body.user));
      });
      const shops = (express as any).Router();
      shops.use("/shops/:shop", orders);
      app.use("/:locale", (_request: any, _response: any, next: any) => next());
      app.use("/api", shops);
    });
    const all = await isKeptApart((id) => `${base}/api/shops/${id}/orders/${id + 1}?q=hidden`);
    for (const error of all)
      assert.deepEqual(what(error), ["POST", "/api/shops/:shop/orders/:order", "500"]);
  });

  test(`${name}: the answer is the same as without Hoofbeat`, async () => {
    const answers = [];
    for (const isWatched of [true, false]) {
      const app = (express as any)();
      app.set("env", "test");
      app.get("/a", () => {
        throw new Error("boom");
      });
      app.get("/b", (_request: any, _response: any, next: any) => next(failed("b", 503)));
      if (isWatched) watchExpress(app);
      const server = app.listen(0);
      const base = `http://localhost:${(server.address() as AddressInfo).port}`;
      for (const path of ["/a", "/b", "/none"]) {
        const response = await fetch(base + path);
        const text = (await response.text()).replaceAll(/ at .*/g, "");
        const headers = [...response.headers].filter(([key]) => !/date|etag|length/.test(key));
        answers.push([response.status, text, headers]);
      }
      server.closeAllConnections();
      server.close();
    }
    assert.deepEqual(answers.slice(0, 3), answers.slice(3));
    assert.deepEqual((await errors()).map(what), [
      ["GET", "/a", "500"],
      ["GET", "/b", "503"],
    ]);
  });

  test(`${name}: errors that the client caused are not reported, whoever says so`, async () => {
    class NotThere extends Error {}
    const base = start(
      (app) => {
        app.get("/status", (_request: any, _response: any, next: any) => next(failed("x", 404)));
        app.get("/handler", (_request: any, _response: any, next: any) => next(new NotThere()));
        app.get("/late", (_request: any, response: any, next: any) => {
          response.write("started");
          next(failed("late"));
        });
        const files = (express as any).Router();
        files.get("/", (_request: any, _response: any, next: any) => next(failed("mount")));
        app.use("/from-:from/:name", files);
        app.get("/twice", (_request: any, _response: any, next: any) => {
          const error = failed("twice");
          void capture(error);
          next(error);
        });
      },
      (app) =>
        app.use((error: unknown, _request: any, response: any, next: any) => {
          if (error instanceof NotThere) response.status(404).end();
          else next(error);
        }),
    );
    for (const path of ["/status", "/handler", "/late", "/from-jane/a%2fb%c3%a9", "/twice", "/%"])
      await fetch(base + path).then((response) => response.text().catch(() => {}));
    const all = await errors();
    assert.deepEqual(
      all.map((error) => error["exception.message"]),
      ["failed late", "failed mount", "failed twice"],
    );
    assert.deepEqual(what(all[0]), ["GET", "/late", "200"]);
    assert.equal(all[1]?.["http.route"], "/from-:from/:name");
  });

  test(`${name}: an error is reported when the client has gone`, async () => {
    let gone = () => {};
    const left = new Promise<void>((resolve) => (gone = resolve));
    const base = start((app) =>
      app.get("/slow", (request: any, response: any, next: any) => {
        response.on("close", () => setTimeout(() => next(failed("slow")), 10));
        client.destroy();
        request.on("close", gone);
      }),
    );
    const client = call(`${base}/slow`).on("error", () => {});
    client.end();
    await left;
    assert.deepEqual((await errors()).map(what), [["GET", "/slow", "500"]]);
  });

  test(`${name}: one error object counts for each request, but once if the app reported it`, async () => {
    const shared = failed("shared");
    const foreign = runInNewContext("new Error('from another realm')");
    const base = start((app) => {
      app.get("/shared", (_request: any, _response: any, next: any) => next(shared));
      app.get("/foreign", (_request: any, _response: any, next: any) => {
        void capture(foreign);
        next(foreign);
      });
    });
    for (const path of ["/shared", "/shared", "/shared", "/foreign"])
      await fetch(base + path).then((response) => response.text());
    assert.deepEqual(
      (await errors()).map((error) => error["exception.message"]),
      ["failed shared", "failed shared", "failed shared", "from another realm"],
    );
  });
}

test("Fastify: each request has its own context, also after its body is read", async () => {
  const app = fastify();
  app.register(
    async (inner) => {
      inner.post("/orders/:order", async (request) => {
        const { user } = request.body as { user: number };
        setUser(user);
        await sleep(Math.random() * 20);
        addStep(`step ${user}`);
        throw failed(String(user));
      });
    },
    { prefix: "/shops/:shop" },
  );
  watchFastify(app);
  const base = await app.listen({ port: 0 });
  const all = await isKeptApart((id) => `${base}/shops/${id}/orders/${id}?q=hidden`);
  for (const error of all)
    assert.deepEqual(what(error), ["POST", "/shops/:shop/orders/:order", "500"]);
  await app.close();
});

test("Fastify: answers stay the same, and errors of the client are not reported", async () => {
  const answers = [];
  for (const isWatched of [true, false]) {
    const app = fastify();
    if (isWatched) watchFastify(app);
    app.get("/a", async () => Promise.reject(new Error("boom")));
    app.get("/b", (_request, reply) => void reply.send(failed("b", 404)));
    const schema = { querystring: { type: "object", required: ["q"] } };
    app.get("/c", { schema }, async () => "fine");
    app.get("/d", async () => Promise.reject(new RangeError("d")));
    app.setErrorHandler((error, _request, reply) =>
      error instanceof RangeError ? reply.code(410).send("gone") : reply.send(error),
    );
    for (const url of ["/a", "/b", "/c", "/d", "/none"]) {
      const { statusCode, body } = await app.inject(url);
      answers.push([statusCode, body]);
    }
    await app.close();
  }
  assert.deepEqual(answers.slice(0, 5), answers.slice(5));
  assert.deepEqual((await errors()).map(what), [["GET", "/a", "500"]]);
});

test("Fastify: hooks that were added earlier run in the request's context too", async () => {
  const app = fastify();
  const mark = (name: string) => (request: any, _reply: unknown, done: () => void) => {
    setUser(request.query.user);
    setTag(name, request.query.user);
    done();
  };
  app.addHook("onRequest", mark("early"));
  app.register(async (inner) => {
    inner.addHook("onRequest", mark("inner"));
    inner.get("/inner", () => Promise.reject(new Error("inner")));
  });
  await app.after();
  watchFastify(app);
  app.addHook("onRequest", mark("late"));
  app.get("/outer", () => Promise.reject(new Error("outer")));
  for (const [path, user] of [
    ["/inner", 1],
    ["/outer", 2],
  ])
    await app.inject(`${path}?user=${user}`);
  await capture(new Error("outside"));
  await app.close();
  const found = (await errors()).map((error) =>
    ["user.id", "early", "inner", "late"].map((name) => error[name]),
  );
  assert.deepEqual(found, [
    ["1", "1", "1", "1"],
    ["2", "2", undefined, "2"],
    [undefined, undefined, undefined, undefined],
  ]);
});

/** Node runs these tests without a compiler, so decorators are called by hand. */
function decorate(target: any, method: string, decorators: any[], params: any[] = []) {
  params.forEach((param, index) => param(target.prototype, method, index));
  const descriptor = Object.getOwnPropertyDescriptor(target.prototype, method);
  for (const one of decorators) one(target.prototype, method, descriptor);
}

for (const [name, adapter] of [
  ["Express", () => new ExpressAdapter()],
  ["Fastify", () => new FastifyAdapter()],
] as const)
  test(`NestJS on ${name}: reports handlers, guards and middleware, and keeps the app's filters`, async (t) => {
    class Orders {
      async fail(body: { user: number }) {
        setUser(body.user);
        await sleep(Math.random() * 20);
        addStep(`step ${body.user}`);
        throw failed(String(body.user));
      }
      guarded() {}
      missing() {
        throw new nest.NotFoundException();
      }
      filtered() {
        throw new RangeError("filtered");
      }
    }
    decorate(Orders, "fail", [nest.Post("orders/:order")], [nest.Body()]);
    const guard = {
      canActivate: () => {
        throw new Error("no database");
      },
    };
    decorate(Orders, "guarded", [nest.Get("guarded/:id"), nest.UseGuards(guard)]);
    decorate(Orders, "missing", [nest.Get("missing")]);
    decorate(Orders, "filtered", [nest.Get("filtered")]);
    nest.Controller("shops/:shop")(Orders);
    class Module {
      configure(consumer: any) {
        const middleware = (_request: unknown, _response: unknown, next: any) =>
          next(new Error("in middleware"));
        consumer.apply(middleware).forRoutes("shops/:shop/middleware");
      }
    }
    nest.Module({ controllers: [Orders] })(Module);
    const app = await NestFactory.create(Module, adapter() as any, { logger: false });
    watchNest(app);
    class Filter {
      catch(error: unknown, host: any) {
        const response = host.switchToHttp().getResponse();
        const other = error instanceof nest.HttpException ? error.getStatus() : 500;
        void response.status(error instanceof RangeError ? 418 : other).send("the app's own");
      }
    }
    app.useGlobalFilters(new Filter());
    t.after(() => app.close());
    await app.listen(0);
    const { port } = app.getHttpServer().address() as AddressInfo;
    const base = `http://localhost:${port}/shops`;
    const all = await isKeptApart((id) => `${base}/${id}/orders/${id}?q=hidden`);
    for (const error of all)
      assert.deepEqual(what(error), ["POST", "/shops/:shop/orders/:order", "500"]);

    requests.length = 0;
    const statuses = [];
    for (const path of ["guarded/1", "missing", "filtered", "middleware", "nothing"])
      statuses.push((await fetch(`${base}/7/${path}`)).status);
    assert.deepEqual(statuses, [500, 404, 418, 500, 404]);
    const rest = await errors();
    assert.deepEqual(
      rest.map((error) => error["exception.message"]),
      ["no database", "in middleware"],
    );
    assert.equal(rest[0]?.["http.route"], "/shops/:shop/guarded/:id");
    assert.doesNotMatch(String(rest[1]?.["http.route"]), /7/);
  });

test("NestJS: watching an app too late says so", async (t) => {
  // In a process of its own, because a warning like this is shown once.
  const code = `
    import "reflect-metadata";
    import { Module } from "@nestjs/common";
    import { NestFactory } from "@nestjs/core";
    import { watch } from ${JSON.stringify(import.meta.resolve("../src/nestjs.ts"))};
    class App {}
    Module({})(App);
    const app = await NestFactory.create(App, { logger: false });
    if (process.argv[1] === "late") await app.init();
    watch(app);
    await app.listen(0);
    await app.close();`;
  const run = (when: string) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", code, when], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      timeout: 20_000,
    });
  t.diagnostic(run("late").stderr);
  assert.match(run("late").stderr, /watch\(app\) came after app\.init\(\)/);
  assert.doesNotMatch(run("early").stderr, /Hoofbeat/);
});

test("Next.js: the hook sends the route, the method and the handler's own context", async () => {
  await onRequestError(
    new Error("x"),
    { path: "/blog/hidden?q=hidden", method: "GET", headers: secrets } as never,
    { routePath: "/blog/[slug]", routeType: "render" } as never,
  );
  for (const path of ["/on/edge?q=hidden", "/on/route?q=hidden"])
    await onRequestError(new Error("x"), { path, method: "GET" }, { routePath: "/[a]/route" });
  const handler = watchNext(async (user: number) => {
    setUser(user);
    await sleep(Math.random() * 20);
    throw new Error(String(user));
  });
  const users = Array.from({ length: 50 }, (_, index) => index);
  await Promise.all(
    users.map((user) =>
      handler(user).catch((error) => onRequestError(error, { method: "GET" }, { routePath: "/" })),
    ),
  );
  const [first, edge, route, ...rest] = await errors();
  const sent = JSON.stringify(requests);
  requests.length = 0;
  assert.deepEqual(what(first), ["GET", "/blog/[slug]", undefined]);
  assert.deepEqual([edge?.["http.route"], route?.["http.route"]], ["/[a]", "/[a]/route"]);
  assert.equal(rest.length, 50);
  for (const error of rest) assert.equal(error["user.id"], error["exception.message"]);
  assert.doesNotMatch(sent, /hidden/);

  // One error object can fail many requests, and Next.js can say it twice for one of them.
  const shared = new Error("shared");
  const fail = watchNext(async () => {
    setUser(7);
    throw shared;
  });
  await fail().catch(() => {});
  for (const headers of [{}, {}]) {
    await onRequestError(shared, { method: "GET", headers }, { routePath: "/" });
    await onRequestError(shared, { method: "GET", headers }, { routePath: "/" });
  }
  assert.deepEqual(
    (await errors()).map((error) => error["user.id"]),
    ["7", undefined],
    "each request once, and the second without the user of the first",
  );
});
