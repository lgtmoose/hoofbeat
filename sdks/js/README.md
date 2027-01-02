# Hoofbeat for JavaScript

Know when a job didn't run, ran too long or failed, and why. Sends to your own [Hoofbeat](https://github.com/lgtmoose/hoofbeat) server. For Node 20 and later, and for [browsers](#browsers), without dependencies.

```bash
npm install hoofbeat
export HOOFBEAT_DSN=https://<key>@hoofbeat.example.com/1 # Hoofbeat's Projects page shows it
```

```ts
import { beat, capture } from "hoofbeat";

// Reports the start, the end, how long it took, and any error. Returns what the job returns.
await beat("payout-report", sendPayouts, { schedule: "0 2 * * *", timezone: "America/New_York" });

// Reports an error that you handle yourself.
try {
  await charge(order);
} catch (error) {
  await capture(error, { "order.id": order.id });
}
```

Each [release](https://github.com/lgtmoose/hoofbeat/releases) also has the package as a file, for when you can't use npm: `npm install https://github.com/lgtmoose/hoofbeat/releases/download/v0.1.0/hoofbeat-0.1.0.tgz`.

`const { beat } = require("hoofbeat");` works too.

- **Your job always runs.** If Hoofbeat is down or not set up, `beat()` runs the job and only prints one warning. A request gets two tries of 2 seconds each. When both fail, it goes on in the background: 15 tries more, 2 seconds apart, as long as the program runs, and for at most 100 reports at once. So errors and the ends of runs outlast a restart of Hoofbeat. Each says how long it had to wait, so a run keeps its real duration. Only the start of a run is dropped after two tries. When it is lost, or arrives after the end, Hoofbeat can't say how long the run took.
- **Errors that nothing catches** are reported from the first call on, and then the process ends as usual. Call `init()` when the program starts to have this from the beginning, or `init({ uncaught: false })` to turn it off.
- **With OpenTelemetry in the same app,** errors and runs say which [trace](https://github.com/lgtmoose/hoofbeat#traces) they are in, and Hoofbeat links them. There is nothing to set up. It works with every 1.x of `@opentelemetry/api`. `beat()` joins a trace, such as that of the request that starts the job, but starts none.
- **Before `process.exit()`,** call `await flush()`.
- **For a job that can't be wrapped,** send the signals yourself: `await ping("import", { state: "ok" })`.

| Option of `beat()` | Meaning                                             |
| ------------------ | --------------------------------------------------- |
| `schedule`         | Five cron fields, or `every 5 minutes`              |
| `timezone`         | The schedule's timezone, such as `Europe/Amsterdam` |
| `grace`            | Seconds that a run may start late (300)             |
| `limit`            | Seconds that a run may take (a day)                 |
| `failures`         | Bad results in a row before you hear about it (1)   |
| `rules`            | What the numbers of a run must be                   |
| `numbers`          | Makes those numbers from the result                 |

A job can also report numbers. Hoofbeat draws them, and alerts when a run breaks one of the [rules](https://github.com/lgtmoose/hoofbeat#numbers-of-a-run). `numbers` gets what the job returned:

```ts
await beat("import", importRows, {
  rules: "rows > 0, duration < 600",
  numbers: (rows) => ({ rows: rows.length }),
});
```

If `numbers` throws, the run still counts as finished, without numbers. By hand it is `await ping("import", { state: "ok", numbers: { rows: 5 } })`. The wrappers for job libraries can't send numbers yet.

| Setting for `init()` | Variable           | Default                    |
| -------------------- | ------------------ | -------------------------- |
| `dsn`                | `HOOFBEAT_DSN`     | None: nothing is sent      |
| `env`                | `HOOFBEAT_ENV`     | `NODE_ENV` or `production` |
| `release`            | `HOOFBEAT_RELEASE` | None                       |
| `service`            | `HOOFBEAT_SERVICE` | None                       |

## What was going on

```ts
import { addStep, setTag, setUser } from "hoofbeat";

setUser(user.id); // Only an ID, never the whole user.
setTag("plan", "pro"); // 50 at most.
addStep("asked the price list"); // The last 30 are sent, with 200 characters each.
```

All of it goes along with the errors that follow in the same request or job, and never with those of another one that runs at the same time. The web frameworks and job libraries below give each request and job its own context, and so does `beat()`. For anything else there is `withContext(work)`.

Outside a request or job, it belongs to the whole program. The program's tags also go with the errors of each request and job, but its user and steps don't. If a library loses Node's own [`AsyncLocalStorage`](https://nodejs.org/api/async_context.html), such as an old one with callbacks, what you set after it also counts as the program's.

## Web frameworks

An error carries the pattern of its route (`/orders/:id`), the method and the status. It never carries the address, body, cookies, query or header values. Answers stay as they are.

```ts
import { watch } from "hoofbeat/express"; // or hoofbeat/fastify, hoofbeat/nestjs

watch(app);
```

| Framework | Where `watch(app)` goes                          | Tested with      |
| --------- | ------------------------------------------------ | ---------------- |
| Express   | After all routes, before your own error handlers | 4.22 and 5.3     |
| Fastify   | Before `listen()`                                | 4 and 5          |
| NestJS    | In `main.ts`, before `init()` and `listen()`     | 10, 11 and 12    |
| Next.js   | Not used: see below                              | 16.5 (Turbopack) |

- **Errors that the client caused** (400 to 499) aren't reported. The status that was really sent decides, so an error that your own handler turns into a 404 doesn't count either.
- **Not seen:** an error that you catch and answer yourself, and in Express one that a router's own error handler answers. Use `capture()` there.
- **Express:** a router that is mounted on a regular expression without groups has no pattern, so there the route has the part of the address that matched.
- **Fastify:** hooks that were there before `watch(app)` also run in the request's context. That uses an internal part of Fastify. If a new version changes it, you get a warning, and then `watch(app)` must come before your own `onRequest` hooks. Otherwise a user or tag that they set belongs to the whole program.
- **NestJS** runs on Express or Fastify. It has no public place where all errors pass, so this uses an internal one. If a new version changes it, you get a warning and no reports.

**Next.js:** make `instrumentation.ts` with one line. Pages, route handlers and the `pages` folder are covered.

```ts
export { onRequestError } from "hoofbeat/next";
```

On the edge runtime, only what you `capture()` yourself has the user, tags and steps. An error that nothing catches arrives there without them.

Next.js doesn't say when a request starts. So `setUser()`, `setTag()` and `addStep()` only work in a route handler that you wrap: `export const GET = watch(async (request) => { ... })`, with `watch` from `hoofbeat/next`. It doesn't tell the status either, so that is missing. Use the variables below and not `init()`, because Next.js can load this package more than once.

## Cloudflare Workers

`capture()`, `beat()` and `withContext()` work in Workers with the `nodejs_compat` flag. Call `init({ dsn })` first, wrap each request in `withContext()`, and await what you send. Errors that nothing catches aren't reported there. Tried with `wrangler dev`, not on Cloudflare itself.

## Job libraries

One line watches the jobs, with the schedule and timezone that the library already knows.

```ts
import nodeCron from "node-cron";
import { watch } from "hoofbeat/node-cron";

const cron = watch(nodeCron);
cron.schedule("0 2 * * *", sendPayouts, { name: "payout-report" });
```

| Library       | The line                                                                    | Tested with |
| ------------- | --------------------------------------------------------------------------- | ----------- |
| node-cron     | `const cron = watch(nodeCron)`                                              | 4           |
| node-schedule | `const schedule = watch(nodeSchedule)`, from `hoofbeat/node-schedule`       | 2.1         |
| BullMQ        | `new Worker("mail", watch(async (job) => { ... }))`, from `hoofbeat/bullmq` | 6.9         |
| Agenda        | `watch(agenda)` before `agenda.start()`, from `hoofbeat/agenda`             | 6.2         |

- **A job needs a name** in node-cron (`name`) and node-schedule (the first argument). Without one it runs as usual, and you get a warning.
- **Hoofbeat knows a job from its first run on.** One that has never run can't be late.
- **Schedules that can't be used** are those with more than one run a minute, Agenda's `repeatAt` and long texts such as `3 days and 4 hours`, rules with a year or with both kinds of day, a few rare cron forms such as `*/90` or `22-2/2`, and any schedule that ends or skips days. You get a warning, and then only hear about a job that fails or takes too long. A schedule that you set for such a job on its page in Hoofbeat is taken away by its next run.
- **node-cron's `maxRandomDelay`** is added to the usual 300 seconds that a run may start late. With both kinds of day, node-cron runs only when both are right, so Hoofbeat shows the second one with a `+`: `0 2 1 * +1`.
- **BullMQ and Agenda jobs without a schedule,** such as an email to send, aren't watched as jobs. Their errors are reported, each try separately. In BullMQ a job is called after its queue and its scheduler: `mail/nightly`.
- **A BullMQ job that is put back,** because it was delayed, rate limited or waits for others, stays one open run until it is really done. The time counts from its first start.
- **Agenda jobs that share a definition** but repeat separately, such as one for each customer, are one job in Hoofbeat. If only one of them stops, you don't hear about it. Give each its own `define()` for that.
- **Not covered:** BullMQ workers in a file of their own, Agenda jobs that run in a process of their own, node-cron tasks in a file, and `new Job()` in node-schedule.

## Browsers

```ts
import { init } from "hoofbeat/browser";

init({ dsn: "https://<key>@hoofbeat.example.com/1", release: "1.2.3" });
```

This reports errors and promise rejections that nothing catches, with the steps before them:

- **Clicks,** by the name of the element (`button#pay`), never its text or what was typed. The name is its `id`, `name` or `data-testid`, so keep personal data out of those.
- **Pages,** by path without the query. Each error also says which page it was on.
- **Failed `fetch` requests,** by method, path without the query, and status. `XMLHttpRequest`, which axios uses, isn't covered.

`capture()`, `setUser()`, `setTag()` and `addStep()` are there too. In React, wrap a part of the page to report what goes wrong in it:

```tsx
import * as React from "react";
import { errorBoundary } from "hoofbeat/browser";

const Boundary = errorBoundary(React);
<Boundary fallback={<p>Something went wrong.</p>}>...</Boundary>;
```

It also measures [how fast each page was](https://github.com/lgtmoose/hoofbeat#page-speed) for its visitor: LCP, INP and CLS. They are sent once, in one small request, when the page is first hidden or left, with its path, the kind of device, `env` and `release`. What the browser can't tell is left out: a page that was in the background while it loaded has no LCP, and one that nobody touched has no INP. Safari and Firefox may not know all three, depending on their version.

| Setting for `init()` | Meaning                                                                              |
| -------------------- | ------------------------------------------------------------------------------------ |
| `vitals`             | The share of page loads that is measured, from 0 to 1 (1). `0` turns it off          |
| `page`               | Names the page from its path: `(path) => path.replace(/^\/blog\/.+/, "/blog/:post")` |
| `path`               | Changes each path before anything is sent, see below                                 |

**If an address of your site has a secret in its path,** such as `/reset/<token>`, leave it out with `path`, or errors on that page say it:

```ts
init({ dsn, path: (path) => path.replace(/^\/reset\/.+/, "/reset/:token") });
```

It changes each path before anything is sent: that of the page, also for its speed and for `page`, and those of failed `fetch` requests, also to other hosts. Set it in the first call of `init()`, which calls it at once. When it throws or returns no text, `/(hidden)` is sent. [Rules](https://github.com/lgtmoose/hoofbeat#errors-you-dont-want) for an `address` see what it returns. Not covered: an address inside the text or the stack trace of an error, such as that of a script in the page itself.

Without `page`, or when it throws or returns nothing or the path as it was, the server names the page: [each part of the path that doesn't read like a name becomes `:id`](https://github.com/lgtmoose/hoofbeat#page-speed).

- **Small:** 4.5 KB, minified and gzipped. 1 KB of that measures the speed of pages.
- **Sessions:** with `release` set, it also counts page loads and how many of them had an error that nothing caught, for the Releases page.
- **Private:** no cookies, no storage and no visitor ID. The key in the page can only send.
- **Limited:** at most 20 errors a minute, and the same error at most 5 times until the page is loaded again. Errors from browser extensions are dropped.
- **Errors while the page is left** still arrive.
- **On an older server** than this package, the speed of pages is refused, and nothing else changes.
- **If your site has a content security policy,** add Hoofbeat's address to `connect-src`.

Tested in Chromium only, with React 19. Firefox and Safari haven't been tried. How the speed of a page that is prerendered or hidden from the start is measured was tried only with a stand-in for the browser. To read errors in minified code, set `release` and [send its source maps](https://github.com/lgtmoose/hoofbeat#source-maps).

## The server

Alerts, the dashboard and what is removed from errors before they are stored: see the [server's README](https://github.com/lgtmoose/hoofbeat#readme).

## Licence

[Apache-2.0](LICENSE)
