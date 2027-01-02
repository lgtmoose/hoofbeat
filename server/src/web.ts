// The web pages: plain HTML from the server. They work without a script. `app.js` makes them quicker
// to use, and `passkey.js` is for passkeys, on two pages.
// Job names and errors come from outside, so `html` escapes every value it is given.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { label, title, type Alert, type Alerts, why } from "./alerts.ts";
import { CHARTED, numberCharts, responseTime } from "./charts.ts";
import type { ChannelSetup } from "./channel-setup.ts";
import { asks, restricted, checksPage } from "./checks-page.ts";
import { eventPages, sentWith } from "./events.ts";
import { ownCode, stepsOf, tagIn, whatWas } from "./example.ts";
import {
  carry,
  keep,
  filterOf,
  forget,
  item,
  items,
  menu,
  panel,
  placesOf,
  search,
  sideBar,
  split,
  table,
  tabs,
} from "./frame.ts";
import { problems, UNDELIVERED } from "./health.ts";
import { describe, oneLine } from "./grouping.ts";
import { historyPages, lookOf } from "./history.ts";
import { affectedBy, card, feed, incidentPage, PAST_DAYS, shown } from "./incidents.ts";
import { BadInput } from "./ingest.ts";
import { agentToken } from "./mcp.ts";
import { BUILT_IN, parseFilters } from "./noise.ts";
import { passkeys } from "./passkeys.ts";
import { may, nameIn, type Role, type User, type Ways } from "./people.ts";
import { peoplePages } from "./people-page.ts";
import {
  clock as clockOf,
  duration,
  isBroken,
  maintenanceOf,
  MAX_RULE_TEXT,
  RECENT,
  type JobConfig,
  type Recent,
  type Status,
  type Window,
} from "./rules.ts";
import { learnSchedule, LEARNED } from "./learn.ts";
import type { Relay } from "./relay.ts";
import * as setup from "./setup.ts";
import { same, signIn } from "./sign-in.ts";
import { speedPages } from "./speed-pages.ts";
import { metricPages } from "./metric-pages.ts";
import { isWatched } from "./watch.ts";
import { PAGE_OWNERS } from "./vitals.ts";
import { tracePages } from "./trace-pages.ts";
import {
  STATUS_DAYS,
  type Deploy,
  type Event,
  type Ignored,
  type Issue,
  type IssueStatus,
  type Job,
  type Run,
  type Store,
  crashFree,
  isOwn,
  isIn,
  sameEnv,
  StoreError,
} from "./store.ts";

const DAY = 86_400_000;
/** The most errors that one deploy names. */
const MAX_LINES = 5;
/** How long a job can be paused for on its page, in hours. */
const PAUSES = [1, 4, 24, 168];
/** The most deploys on one page. */
const MAX_DEPLOYS = 50;
/** The longest text to look for among the errors. A tag has 200 characters, and its name can too. */
const MAX_TEXT = 401;
/** The most errors on one page. */
const MAX_ISSUES = 200;
/** The days of the small chart in the list of errors. */
const TREND = 14;
/** The most jobs, and the most errors, that the quick search finds. */
const MAX_QUICK = 8;
const STYLE = readFileSync(new URL("style.css", import.meta.url), "utf8");
const SCRIPT = readFileSync(new URL("passkey.js", import.meta.url), "utf8");
const APP = readFileSync(new URL("app.js", import.meta.url), "utf8");
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0b0d10"/><path d="M4 17h6l3-9 6 16 3-7h6" fill="none" stroke="#c6f432" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** Text that is already safe to send. */
export class Html {
  text: string;
  constructor(text: string) {
    this.text = text;
  }
}
type Value = string | number | Html | false | null | undefined | Value[];

const ENTITIES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
function render(value: Value): string {
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(render).join("");
  if (value === null || value === undefined || value === false) return "";
  return String(value).replace(/[&<>"']/g, (character) => ENTITIES[character] as string);
}
export const html = (parts: TemplateStringsArray, ...values: Value[]) =>
  new Html(parts.map((part, index) => part + render(values[index])).join(""));

export interface Page {
  status: number;
  headers: Record<string, string | string[]>;
  /** Of a page, what is inside its frame until that is drawn. */
  body: string;
  layout?: Layout;
}

const HEADERS = {
  "content-security-policy":
    "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "cache-control": "no-store",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
};

export const redirect = (to: string, headers = {}): Page => ({
  status: 303,
  headers: { ...HEADERS, location: to, ...headers },
  body: "",
});

interface Layout {
  heading: string;
  /** What the tab of the browser says, if not the heading. */
  title?: string | undefined;
  body: Html;
  /** The main buttons of the page, which stay in sight. */
  actions?: Html | false;
  /** Seconds between automatic reloads. Never on a page where someone types. */
  refresh?: number | string;
  /** Only the script keeps it up to date, as it waits for whoever types or chooses. */
  isLive?: boolean;
  user?: User | undefined;
  /** The page of the side bar that this is, or belongs to. */
  at?: string;
  status?: number;
  /** A small page in the middle, for whoever isn't inside yet. */
  isDoor?: boolean;
  /** For passkeys. */
  script?: boolean;
  /** Everybody sees the same page, with no side bar. */
  isPublic?: boolean;
}

/** What a form did, said on the page that comes after it. The address holds only the word. */
const DONE = new Map([
  ["saved", "Saved."],
  ["deleted", "Deleted."],
  ["marked", "Marked."],
  ["merged", "Merged."],
  ["sent", "The test was sent."],
]);

/** What the pages of single things belong to. */
const SECTIONS: Record<string, string> = {
  "/": "Jobs",
  "/errors": "Errors",
  "/endpoints": "Endpoints",
  "/speed": "Page speed",
  "/metrics": "Metrics",
  "/checks": "Checks",
  "/alerts": "Alerts",
  "/events": "Events",
  "/status": "Status page",
};

export function page(layout: Layout): Page {
  const { user, isPublic, status = 200, script } = layout;
  const headers = { ...HEADERS, "content-type": "text/html; charset=utf-8" };
  if (script || (user && !isPublic))
    headers["content-security-policy"] += "; script-src 'self'; connect-src 'self'";
  return { status, headers, body: layout.body.text, layout };
}

/** `side` is the side bar, on the pages for whoever is signed in. */
function draw(layout: Layout, side: Html | false, url: URL, said?: string): string {
  const {
    heading,
    title: name = heading,
    body,
    actions,
    refresh,
    isLive,
    at = "",
    isDoor,
    isPublic,
    script,
  } = layout;
  const section = url.pathname !== at && SECTIONS[at];
  const reload = refresh && html`<meta http-equiv="refresh" content="${refresh}" />`;
  const told = said && html`<p role="status" class="good" data-told>${said}</p>`;
  const main = side
    ? html`<main id="main" ${(isLive || refresh) && html`data-live="${refresh}"`}>
        <div class="bar ${heading.length > 60 && "long"}">
          ${section && html`<a class="up" href="${at}">${section}</a>`}
          <h1>${heading}</h1>
          ${actions}
        </div>
        <div class="content">${told} ${body}</div>
      </main>`
    : html`<main id="main" class="${isDoor ? "door" : "plain"}">
        <a class="home" href="/" aria-label="Hoofbeat">hoofbeat</a>
        <h1>${heading}</h1>
        ${told} ${actions} ${body}
      </main>`;
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        ${reload && (side ? html`<noscript>${reload}</noscript>` : reload)}
        <title>${name.slice(0, 100)} · Hoofbeat</title>
        <link rel="icon" href="/icon.svg" />
        <link rel="stylesheet" href="/style.css" />
        ${isPublic && html`<link rel="alternate" type="application/atom+xml" href="/status.xml" />`}
        ${side && html`<script src="/app.js" defer></script>`}
        ${script && html`<script src="/passkey.js" defer></script>`}
      </head>
      <body>
        <a class="skip" href="#main">Skip to the content</a>
        ${side} ${main}
      </body>
    </html>`.text;
}

export const LOOK: Record<Status, string> = {
  ok: "good",
  late: "bad",
  failing: "bad",
  new: "idle",
  paused: "idle",
};

const STATUSES: IssueStatus[] = ["open", "fixed", "ignored"];
/** What else the buttons of an open error say, besides a status: to ignore it only for a while. */
const WHILES = new Map<string | null, Ignored & { words: string }>([
  ["day", { words: "1 day", ms: DAY }],
  ["week", { words: "1 week", ms: 7 * DAY }],
  ["times", { words: "100 more times", times: 100 }],
]);
/** What a form with those buttons chose. */
const chosenIn = (form: URLSearchParams) => {
  const given = form.get("status");
  const ignored = WHILES.get(given);
  return { to: ignored ? "ignored" : STATUSES.find((name) => name === given), ignored };
};
/** The status that a list of errors is for. */
const statusIn = (params: URLSearchParams) =>
  STATUSES.find((name) => name === params.get("status")) ?? "open";
/** Of a commit's ID, the start is enough. */
export const short = (id: string) => (/^[0-9a-f]{40,}$/.test(id) ? id.slice(0, 7) : id);
const dayOf = (time: number) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" }).format(
    time,
  );
/** The heading is never cut, so what is in it isn't said twice. */
export const isSaid = (text: string | null | undefined, heading: string) =>
  !!text && heading.includes(text);
const times = (count: number) => (count === 1 ? "once" : `${count.toLocaleString("en")} times`);

const planned = (config: JobConfig, { from, until }: Window) =>
  `Planned maintenance from ${clockOf(config, from).slice(3)} until ${clockOf(config, until).slice(3)}.`;

const PUBLIC: Record<Status, string> = {
  ok: "Working",
  late: "Having problems",
  failing: "Having problems",
  new: "Working",
  paused: "Paused",
};
const dayLook = (down: number, known: boolean) => {
  if (down) return "fail";
  return known ? "ok" : "none";
};
const dayWords = (down: number, known: boolean) => {
  if (down) return `problems for ${took(down / 1000)}`;
  return known ? "no problems" : "no data";
};

const asset = (type: string, body: string): Page => ({
  status: 200,
  headers: { "content-type": type, "x-content-type-options": "nosniff" },
  body,
});

export interface WebOptions {
  token: string;
  url: URL;
  clock: () => number;
  ways: Ways;
  channels: ChannelSetup;
  relay: Relay;
  /** The page of an issue tracker that makes a new issue. */
  tracker?: URL | undefined;
}

interface Draft {
  form: URLSearchParams;
  rules?: string[];
  found?: Awaited<ReturnType<typeof setup.wouldDrop>>;
}
const WORDS = { sentryDsn: "The Sentry DSN", drop: "The rules" };

/** A link that lets whoever got the alert acknowledge it, and nothing else. */
export const alertKey = (token: string, alert: number) =>
  createHmac("sha256", token).update(`alert:${alert}`).digest("hex").slice(0, 32);

/** The role that a page or a form needs. A new form is for members until it is named here. */
function roleFor(pathname: string, form: URLSearchParams | undefined): Role {
  if (["/people", "/channels", "/activity"].includes(pathname)) return "admin";
  // Everybody has tokens and sessions of their own.
  if (!form || pathname === "/account") return "reader";
  return pathname === "/projects" || form.get("action") === "delete" ? "admin" : "member";
}

export function web(store: Store, alerts: Alerts, options: WebOptions) {
  const { token, url: base, clock, relay, tracker } = options;
  const keys = passkeys(store, base, clock);
  const { session, answer: signingIn, leave } = signIn(store, options, keys);

  const ago = (time: number, timezone = "UTC", isShort = false) => {
    const seconds = Math.round((clock() - time) / 1000);
    const size = [86_400, 3600, 60].find((unit) => Math.abs(seconds) >= unit * 2) ?? 1;
    const count = Math.floor(Math.abs(seconds) / size);
    const units: Record<number, string> = { 86_400: "d", 3600: "h", 60: "min", 1: "s" };
    const words = isShort ? `${count} ${units[size]}` : duration(count * size);
    const past = seconds < 5 ? "just now" : `${words} ago`;
    const exact = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      dateStyle: "medium",
      timeStyle: "medium",
    }).format(time);
    return html`<time datetime="${new Date(time).toISOString()}" title="${exact} ${timezone}"
      >${seconds < 0 ? `in ${words}` : past}</time
    >`;
  };

  /** For the columns of a table. */
  const soon = (time: number | null, timezone?: string) =>
    time ? ago(time, timezone, true) : html`<span class="muted">–</span>`;

  const answer = (alert: Alert, user: User | undefined, key: string | null) => {
    const action = `/alerts/${alert.id}${key ? `?key=${key}` : ""}`;
    return html`<form method="post" action="${action}" class="actions">
      ${
        !user &&
        html`<label
          >Your name <input name="by" required maxlength="60" autocomplete="name"
        /></label>`
      }
      <button name="hours" value="0">I'm on it</button>
      ${
        // Errors are told once, so there is nothing to put off.
        alert.kind === "job" &&
        menu(
          "Snooze",
          html`<button name="hours" value="4">For 4 hours</button>
            <button name="hours" value="24">For 1 day</button>`,
        )
      }
    </form>`;
  };

  const tags = ({ project, env }: { project: number; env: string }) => {
    const name = store.projectName(project);
    return html`<span class="tag">${name && `${name} · `}${env}</span>`;
  };

  const answered = (alert: Alert) =>
    alert.acked !== null &&
    html`<p>
      <strong>${alert.acked_by}</strong>
      ${alert.remind ? "snoozed this" : `${alert.closed ? "was" : "is"} on it`}
      (${ago(alert.acked)}).
      ${alert.remind && !alert.closed && html`The next reminder is ${ago(alert.remind)}.`}
    </p>`;

  const events = eventPages(store, clock, tags);
  const traces = tracePages(store, clock, base.origin, { ago, soon, rows: events.rows });
  const speed = speedPages(store, clock, base, soon);
  const metrics = metricPages(store, clock, base.origin);
  const history = historyPages(store, alerts, clock, { ago, soon, answered, answer });
  const team = peoplePages(store, options.ways, base.origin, clock, { ago, soon }, keys);

  /** What is wrong with Hoofbeat itself. An alert that can't be sent must be seen here. */
  async function ownProblems(isAdmin: boolean) {
    // Which channel and why is said below.
    const found = (await problems(store, alerts)).found.filter((one) => one !== UNDELIVERED);
    const failing = alerts.failing();
    if (!found.length && !failing.length && alerts.channels.length) return undefined;
    if (!found.length && !failing.length)
      return html`<p class="note">
        No alert channel is set up, so this page is the only place that shows problems.
        ${isAdmin && html`<a href="/channels">Add a channel</a>`}
      </p>`;
    return html`<section class="card" role="alert">
      <strong>Hoofbeat itself needs attention</strong>
      ${found.map((problem) => html`<p>${problem}</p>`)}
      ${failing.map(
        ({ channel, since, error, waiting }) =>
          html`<p>
            <strong>${channel}</strong> refuses alerts since ${ago(since)}: ${error}.
            ${waiting > 0 && `${waiting} ${waiting === 1 ? "message is" : "messages are"} waiting.`}
            <a href="/alerts">See the messages</a>
          </p>`,
      )}
    </section>`;
  }

  async function home(user: User, params: URLSearchParams): Promise<Page> {
    const filter = filterOf(params);
    const fits = isIn(filter);
    const all = store.jobs();
    const jobs = all.filter(fits);
    const broken = jobs.filter((job) => isBroken(job.state.status));
    // An answered error waits on the errors page, or this page would fill up.
    const open = alerts
      .open()
      .filter((alert) => fits(alert) && (alert.kind === "job" || !alert.acked));
    const own = await ownProblems(may(user, "admin"));
    if (!all.length && !open.length) {
      const { key } = store.projects()[0]?.keys[0] ?? { key: "<key>" };
      const body = html`${own}
        <section class="empty">
          <h2>Send the first ping</h2>
          <p>Run this in any shell. The job is here within 10 seconds.</p>
          <pre>curl "${base.origin}/p/${key}/my-first-job?schedule=every+1+day"</pre>
        </section>`;
      return page({ heading: "Waiting for your first job", body, user, at: "/", refresh: 10 });
    }
    const jobIn = ({ project, name }: Job) => `${project} ${name}`;
    const live = all.filter(({ env }) => sameEnv(env) === "production");
    const known = new Set(live.map(jobIn));
    const missing = jobs.filter(
      (job) =>
        !known.has(jobIn(job)) &&
        !alerts.isQuiet(job.env) &&
        live.some(({ project }) => project === job.project),
    );
    const state = broken.length
      ? `${broken.length} of ${jobs.length} jobs ${broken.length === 1 ? "needs" : "need"} attention`
      : `${jobs.length === 1 ? "Your job is" : `All ${jobs.length} jobs are`} fine`;
    const status = params.get("status");
    const text = params.get("text")?.trim().toLowerCase() ?? "";
    const listed = [...broken, ...jobs.filter((job) => !broken.includes(job))].filter(
      ({ name, state: now }) =>
        (!status || now.status === status) && name.toLowerCase().includes(text),
    );
    const places = placesOf(store, filter);
    const line = (job: Job) => {
      const { config, state: now } = job;
      const isOdd = LOOK[now.status] !== "good";
      const runs = now.last ?? [];
      return html`<tr>
        <td>
          <span class="mark ${LOOK[now.status]}" role="img" title="${now.status}"></span>
          <a href="/jobs/${job.id}">${job.name}</a> <small>${places(job)}</small>
          ${isOdd && html`<small class="sub">${now.reason}</small>`}
        </td>
        <td class="code">${config.schedule ?? "–"}</td>
        <td class="chart">${lately(now.last)}</td>
        <td class="when">${soon(now.lastPing, config.timezone)}</td>
        <td class="when more">
          ${soon(now.status === "paused" ? null : now.due, config.timezone)}
        </td>
        <td class="when more">
          ${usually(runs.filter(({ ok }) => ok)) || html`<span class="muted">–</span>`}
        </td>
      </tr>`;
    };
    const changes = store.changes(10, filter) as unknown as {
      job: string;
      reason: string;
      project: number;
      env: string;
      time: number;
      status: Status;
    }[];
    const place = new URLSearchParams(params);
    place.delete("status");
    place.delete("text");
    const count = (one: Status) => jobs.filter((job) => job.state.status === one).length;
    const tab = (one: Status | "", words: string, number: number) => {
      const query = new URLSearchParams(params);
      if (one) query.set("status", one);
      else query.delete("status");
      return { to: `/?${query.toString()}`, words, count: number, here: (status ?? "") === one };
    };
    const tally = (["failing", "late", "ok", "paused", "new"] as Status[]).filter(count);
    const body = html`${own}
    ${
      open.length > 0 &&
      html`<h2>Needs attention</h2>
        ${history.table("Open alerts", open, user, filter)}`
    }
    ${jobs.length > 0 && html`<p class="state ${broken.length ? "bad" : "good"}">${state}</p>`}
    ${!jobs.length && html`<p>No jobs ${all.length ? "here" : "yet"}. Errors are on <a href="/errors">their own page</a>.</p>`}
    ${
      jobs.length > 0 &&
      html`<div class="tools">
        ${search(params, "Search jobs")}
        ${tabs("Status", [tab("", "All", jobs.length), ...tally.map((one) => tab(one, one, count(one)))])}
      </div>`
    }
    ${
      jobs.length > 0 &&
      !listed.length &&
      html`<p>No job is like this. <a href="/?${place.toString()}">Show all of them</a></p>`
    }
    ${
      listed.length > 0 &&
      table(
        "Jobs",
        [
          "Job",
          ["Schedule", "code"],
          ["Last runs", "chart"],
          ["Last run", "when"],
          ["Next run", "when more"],
          ["Usual time", "when more"],
        ],
        listed.map(line),
      )
    }
    ${
      missing.length > 0 &&
      html`<details>
        <summary>Not in production: ${missing.length}</summary>
        <p>Is one of these missing there? Nobody is alerted about this.</p>
        <ul>
          ${missing.map(
            (job) =>
              html`<li>
                <p class="short">
                  <a href="/jobs/${job.id}">${job.name}</a> is in ${job.env} but not in production
                </p>
              </li>`,
          )}
        </ul>
      </details>`
    }
    ${
      changes.length > 0 &&
      html`<h2>What changed</h2>
        ${table(
          "What changed",
          ["Job", ["When", "when"]],
          changes.map(
            ({ job, status: to, reason, time, ...at }) =>
              html`<tr>
                <td class="full">
                  <span class="mark ${LOOK[to]}" role="img" title="${to}"></span> ${job}
                  <small>${places(at)}</small>
                  <small class="sub">${reason}</small>
                </td>
                <td class="when">${soon(time)}</td>
              </tr>`,
          ),
        )}`
    }`;
    return page({
      heading: "Jobs",
      // It is seen while another tab is open, so only when the page also reloads there.
      title: jobs.length && !text ? state : undefined,
      body,
      user,
      at: "/",
      isLive: true,
      ...(!text && { refresh: 30 }),
    });
  }

  async function jobPage(job: Job, user: User, problem?: string): Promise<Page> {
    const { config, state } = job;
    const at = job.site ? "/checks" : "/";
    const charted = await store.runs(job, job.site ? CHARTED : 60);
    const runs = charted.slice(0, 60);
    const canChange = may(user, "member");
    const field = (name: string, words: string, value: string | number, extra = html``) =>
      html`<label
        >${words} <input name="${name}" value="${value}" ${extra} ${!canChange && html`disabled`}
      /></label>`;
    const whole = html`type="number" min="1" required`;
    const button = (action: string, words: string, look = "quiet") =>
      canChange && html`<button name="action" value="${action}" class="${look}">${words}</button>`;
    const [open] = store.rows(
      `SELECT alerts.id FROM changes JOIN alerts ON alerts.id = alert
       WHERE job = ? AND closed IS NULL LIMIT 1`,
      job.id,
    );
    const [newest] = runs;
    // Its next ping, or the next sync of its file, would take a change here away again.
    const lately = runs[9]?.time ?? 0;
    const isKept = (name: string) =>
      (state.brings?.[name] ?? 0) > lately || job.source?.settings.includes(name) || false;
    const isUnplanned = canChange && !config.schedule && runs.length > 2;
    const starts = isUnplanned ? await store.starts(job, LEARNED) : [];
    const learned = learnSchedule(starts, config, clock());
    const odd = Object.entries(state.odd ?? {});
    const isBad = isBroken(state.status);
    const failed = runs.filter(({ level, broke }) => level === "fail" || broke).length;
    const usual = usually(runs.filter(({ level }) => level === "ok"));
    const plan = maintenanceOf(config, clock());
    const running = state.status === "paused" ? [] : state.runs;
    const actions =
      canChange &&
      html`<div class="actions">
        ${job.site && html`<a class="button quiet" href="/checks/${job.id}">Change</a>`}
        <form method="post">
          ${
            state.status === "paused"
              ? button("resume", "Resume", "")
              : html`<input type="hidden" name="action" value="pause" /> ${menu("Pause", [
                    html`<button name="hours" value="">Until I resume it</button>`,
                    ...PAUSES.map(
                      (hours) =>
                        html`<button name="hours" value="${hours}">
                          For ${duration(hours * 3600)}
                        </button>`,
                    ),
                  ])}`
          }
        </form>
      </div>`;
    const about = panel(
      "About this job",
      html`<span class="state ${LOOK[state.status]}">${state.status}</span>
        <p>since ${ago(state.since, config.timezone)}</p>`,
      [
        [usual, "usually"],
        [runs.length > 0 && `${failed} of ${runs.length}`, "runs went wrong"],
      ],
      [
        ...asks(job),
        ["Schedule", html`<code>${config.schedule ?? "none"}</code>`],
        ["Last heard from", state.lastPing ? ago(state.lastPing, config.timezone) : "never"],
        ["Next run", state.due ? ago(state.due, config.timezone) : ""],
        ["Resumes", state.until ? ago(state.until, config.timezone) : ""],
        ["Environment", tags(job)],
        ["Alert", open && html`<a href="/alerts/${Number(open["id"])}">See who is on it</a>`],
        ["Status page", job.public ? `Shown as ${job.public}` : ""],
      ],
    );
    const line = (run: Run) => {
      const isGood = run.level === "ok" && !run.broke;
      const said = run.broke ? `It finished, but ${run.broke}.` : run.message?.split("\n")[0];
      return html`<tr>
        <td class="${run.broke && "full"}">
          <span class="mark ${isGood ? "good" : "bad"}" title="${run.level}"></span>
          <a href="/events/${run.seq}#around">${said?.slice(0, 300) || run.level}</a>
          ${run.numbers.size > 0 && html`<small class="sub">${[...run.numbers].map((one) => one.join(": ")).join(", ")}</small>`}
        </td>
        <td class="when">${took(run.seconds) || "–"}</td>
        <td class="when">${soon(run.time, config.timezone)}</td>
      </tr>`;
    };
    const listed = (some: Run[]) =>
      table("Runs", ["Run", ["Took", "when"], ["When", "when"]], some.map(line));
    const first = html`<p class="${isBad && "lead"}">${state.reason}</p>
      ${restricted(job)}
      ${
        canChange &&
        odd.length > 0 &&
        html`<form method="post" class="note">
          <p>
            Is ${odd.map(([name, value]) => `${name} ${value}`).join(", ")} fine? Then it counts as
            usual from now on.
          </p>
          <input type="hidden" name="numbers" value="${JSON.stringify(state.odd)}" />
          ${button("accept", "This is fine")}
        </form>`
      }
      ${
        learned &&
        html`<form method="post" class="note">
          <p>
            Its last ${learned.runs} runs, since ${ago(learned.since, config.timezone)}, fit the
            schedule <code>${learned.schedule}</code> (${config.timezone}). With a schedule,
            Hoofbeat tells you when a run doesn't start.
          </p>
          ${
            isKept("schedule")
              ? html`<p>Set it in the code or the file that sets up this job.</p>`
              : html`<input type="hidden" name="schedule" value="${learned.schedule}" />
                  ${button("settings", "Use this schedule")}`
          }
        </form>`
      }
      ${plan && html`<p>${planned(config, plan)}</p>`}
      ${running.map((run) => html`<p>Running since ${ago(run.at, config.timezone)}.</p>`)}`;
    const rest = html`${
        newest?.message &&
        isBad &&
        !state.reason.includes(newest.message.trim()) &&
        html`<h2>Output of the last run</h2>
          <pre>${newest.message}</pre>`
      }
      <h2>Last ${runs.length} runs <small>Taller bars took longer. Newest on the right.</small></h2>
      ${runs.length > 0 && bars(runs)}
      ${job.site && !isWatched(job.site.kind) ? responseTime(charted) : numberCharts(job, runs, canChange && !job.site && !isKept("rules"))}
      ${
        runs.length > 0 &&
        html`<h2>Runs</h2>
          ${listed(runs.slice(0, 10))}`
      }
      ${
        runs.length > 10 &&
        html`<details>
          <summary>Show ${runs.length - 10} more</summary>
          ${listed(runs.slice(10))}
        </details>`
      }
      <h2>Settings</h2>
      <details class="part" ${problem && html`open`}>
        <summary>Schedule, limits and rules</summary>
        ${
          job.source &&
          html`<p class="muted">
            The file of “${job.source.name}” keeps this. The next <code>hoofbeat sync</code> puts
            back what you change here, if it is in that file.
          </p>`
        }
        ${
          !job.site &&
          html`<p class="muted">
            A schedule or rules sent with a ping, such as by beat(), replace what you set here.
          </p>`
        }
        <form method="post" class="fields">
          ${field("schedule", "Schedule", config.schedule ?? "", html`placeholder="0 2 * * * or every 5 minutes" ${job.site && html`required`}`)}
          ${field("timezone", "Time zone", config.timezone, html`required`)}
          ${
            !job.site &&
            html`${field("grace", "May start late by (seconds)", config.grace, html`type="number" min="0" required`)}
            ${field("limit", "May run for (seconds)", config.limit, whole)}`
          }
          ${field("failures", "Bad runs before an alert", config.failures, whole)}
          ${field("recoveries", "Good runs to recover", config.recoveries, whole)}
          <div class="all">
            ${field("maintenance", "Planned maintenance, such as: 0 2 * * 0 for 2 hours; 2026-01-31T22:00 for 90 minutes", (config.maintenance ?? "").replace(/\s*\n\s*/g, "; "), html`maxlength="1000"`)}
          </div>
          ${
            !job.site &&
            html`<div class="all">
              ${field("rules", "Rules for the numbers of a run, such as: rows > 0, duration < 600", (config.rules ?? "").trim().replace(/\s*\n\s*/g, ", "), html`maxlength="${MAX_RULE_TEXT}"`)}
            </div>`
          }
          ${button("settings", "Save", "")}
        </form>
      </details>
      <details class="part">
        <summary>Status page: ${job.public ? `shown as ${job.public}` : "not shown"}</summary>
        <form method="post" class="fields">
          ${field("public", "Public name (empty hides the job)", job.public ?? "", html`maxlength="100"`)}
          ${button("publish", "Save", "")}
        </form>
      </details>
      ${
        may(user, "admin") &&
        html`<details class="part">
          <summary>Delete this job</summary>
          ${!job.site && html`<p>It comes back if it sends another ping.</p>`}
          <form method="post">${button("delete", "Delete", "danger")}</form>
        </details>`
      }`;
    const body = html`${problem && html`<p role="alert" class="bad">${problem}</p>`}
    ${split(first, about, rest)}`;
    return page({ heading: job.name, body, actions, user, at, status: problem ? 400 : 200 });
  }

  async function changeJob(
    job: Job,
    form: URLSearchParams,
    user: User,
    params: URLSearchParams,
  ): Promise<Page> {
    const { id } = job;
    const kind = job.site ? "check" : "job";
    const who = { by: user.name, now: clock() };
    const action = form.get("action");
    try {
      if (action === "delete") {
        await setup.removeJob(store, kind, id, who);
        forget(store, params, job.project, job.env);
        return redirect("/");
      }
      if (action === "pause") {
        const hours = Number(form.get("hours"));
        await setup.pauseJob(store, kind, id, who, hours ? who.now + hours * 3_600_000 : undefined);
      }
      if (action === "resume") await setup.resumeJob(store, kind, id, who);
      if (action === "accept") await setup.acceptNumbers(store, id, form.get("numbers"), who);
      if (action === "learn")
        await setup.save(store, kind, {}, who, { id, usual: form.get("number") ?? undefined });
      if (action === "settings" || action === "publish") {
        const shape = setup.SHAPES[kind];
        const given = setup.check(shape, [], setup.fromText(shape, form));
        await setup.save(store, kind, given, who, { id });
      }
    } catch (error) {
      return jobPage(job, user, setup.refusal(error));
    }
    return redirect(
      `/jobs/${id}${action === "settings" || action === "publish" ? "?done=saved" : ""}`,
    );
  }

  function alertPage(alert: Alert, user: User | undefined, key: string | null): Page {
    const jobs = alerts.changes(alert.id, true);
    const all = alerts.changes(alert.id);
    const errors = alert.kind === "job" ? alerts.errors(alert.id) : [];
    const canAnswer = !alert.closed && !!(key || may(user, "member"));
    const line = (change: (typeof all)[number]) =>
      html`<tr>
        <td class="full">
          <span class="mark ${LOOK[change.status]}" role="img" title="${change.status}"></span>
          ${user && change.issue ? html`<a href="/errors/${change.issue}">${label(change)}</a>` : html`<b>${label(change)}</b>`}
          ${why(change) && html`<small class="sub">${why(change)}</small>`}
        </td>
        <td class="when">${soon(change.time)}</td>
      </tr>`;
    const when = ["When", "when"] as [string, string];
    // Errors come with the open ones first, and changes with the oldest.
    const happened = html`<h2>What happened</h2>
      ${table("What happened", ["What", when], (alert.kind === "error" ? all : all.toReversed()).map(line))}`;
    const isOpen = alert.closed === null;
    const about = panel(
      "About this alert",
      html`<span class="state ${lookOf(alert)}">${isOpen ? "Open" : "Over"}</span>
        ${answered(alert) || (isOpen && html`<p>Nobody has answered yet.</p>`)}`,
      [],
      [
        ["Opened", ago(alert.opened)],
        ["Over", alert.closed !== null && ago(alert.closed)],
        ["Environment", tags(alert)],
        [
          "Status page",
          may(user, "member") &&
            affectedBy(store, alert.id).length > 0 &&
            html`<a href="/incidents?alert=${alert.id}">Write an incident</a>`,
        ],
      ],
    );
    const rest = html`${happened}
    ${
      errors.length > 0 &&
      html`<h2>Errors</h2>
        ${table(
          "Errors",
          ["Error", when],
          errors.map((error) => line({ ...error, reason: "" })),
        )}`
    }
    ${
      // Whoever has only the link sees nothing about the channels.
      user &&
      html`<h2>Messages</h2>
        ${history.messages(alert)}`
    }`;
    const body = split(false, about, rest);
    const actions = canAnswer && answer(alert, user, key);
    return page({
      heading: title(jobs),
      body,
      actions,
      user,
      at: "/alerts",
    });
  }

  async function errors(user: User, params: URLSearchParams, refused?: string): Promise<Page> {
    const status = statusIn(params);
    const text = params.get("text")?.trim().slice(0, MAX_TEXT) ?? "";
    const filter = filterOf(params);
    const tag = tagIn(text);
    let isPart = false;
    let having: number[] = [];
    if (tag)
      try {
        having = await store.issuesWith(tag.name, tag.value, clock() - 30 * DAY, filter.project);
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        isPart = true;
      }
    const issues = store.issues(status, { ...filter, text }, MAX_ISSUES, having);
    const ids = issues.map(({ id }) => id);
    const trends = await store.trends(ids, TREND, clock());
    const tab = (name: IssueStatus) => {
      const query = new URLSearchParams(params);
      query.set("status", name);
      const count = store.countIssues(filter, name);
      return { to: `/errors?${query.toString()}`, words: name, count, here: name === status };
    };
    const canChange = may(user, "member");
    const places = placesOf(store, filter);
    const line = (issue: Issue) => {
      const release = (JSON.parse(issue.releases) as string[]).at(-1);
      const isNew = clock() - issue.first < DAY && "new";
      const mark = issue.reason.startsWith("Came back") ? "back" : isNew;
      const from = [places(issue), issue.place, issue.service].filter(Boolean).join(" · ");
      return html`<tr>
        ${
          canChange &&
          html`<td class="pick">
            <input
              type="checkbox"
              name="id"
              value="${issue.id}"
              aria-label="Choose ${issue.title}"
            />
          </td>`
        }
        <td>
          <a href="/errors/${issue.id}"><strong>${issue.title}</strong></a>
          <small class="sub">${mark && html`<span class="flag">${mark}</span>`} ${from}</small>
        </td>
        <td class="chart more">${trend(trends.get(issue.id), TREND)}</td>
        <td class="num">${issue.count.toLocaleString("en")}</td>
        <td class="when">${soon(issue.last)}</td>
        <td class="when more">${soon(issue.first)}</td>
        <td class="release more">${release && short(release)}</td>
      </tr>`;
    };
    const none = text
      ? html`<p>No ${status} error has this text, tag or person.</p>`
      : html`<p>
          No ${status} errors.
          ${status === "open" && html`New ones are here as soon as your apps send them. <a href="/projects">How to send them</a>`}
        </p>`;
    const body = html`${refused && html`<p role="alert" class="bad" data-told>${refused}</p>`}
      <div class="tools">
        ${search(
          params,
          "Search, or a tag such as route:/checkout",
          html`<p>
            This looks in titles, places and services. A tag such as <code>route:/checkout</code>,
            or a person such as <code>user:42</code>, finds the errors of the last 30 days that have
            it.
          </p>`,
        )}
        ${tabs("Status", STATUSES.map(tab))}
      </div>
      ${
        isPart &&
        html`<p role="alert" class="bad">
          There is too much to look for ${text} in every error. Try again, or choose one project.
        </p>`
      }
      ${issues.length === MAX_ISSUES && html`<p class="muted">These are the latest ${MAX_ISSUES}.</p>`}
      ${!issues.length && !isPart && html`<section class="empty">${none}</section>`}
      ${
        issues.length > 0 &&
        html`<form method="post">
          ${table(
            "Errors",
            [
              canChange && [
                html`<input type="checkbox" data-all aria-label="Choose all" />`,
                "pick",
              ],
              "Error",
              [`Last ${TREND} days`, "chart more"],
              ["Events", "num"],
              ["Last seen", "when"],
              ["First seen", "when more"],
              ["Release", "release more"],
            ],
            issues.map(line),
          )}
          ${
            canChange &&
            html`<div class="bulk" role="group" aria-label="What to do with the chosen ones">
              ${marks(status)}
              ${status === "open" && issues.length > 1 && html`<button name="action" value="merge" class="quiet">Merge</button>`}
            </div>`
          }
        </form>`
      }`;
    return page({
      heading: "Errors",
      body,
      user,
      at: "/errors",
      // A tag is looked for in every error, which is too much for every 30 seconds.
      isLive: !tag,
      status: refused ? 400 : 200,
    });
  }

  /** The buttons that change errors with this status. */
  const marks = (status: IssueStatus, canWait = true) => {
    const button = (to: string, words: string, look = "") =>
      html`<button name="status" value="${to}" class="${look}">${words}</button>`;
    if (status !== "open") return button("open", "Open again", "quiet");
    return html`${button("fixed", "Mark fixed")}
    ${
      canWait
        ? menu("Ignore", [
            button("ignored", "For good"),
            ...[...WHILES].map(([to, { words }]) => button(String(to), `For ${words}`)),
          ])
        : button("ignored", "Ignore", "quiet")
    }`;
  };

  /** The page of a tracker that makes an issue, already filled in. */
  const newIssue = (tracker: URL, issue: Issue, hit: string) => {
    const link = new URL(tracker);
    const release = (JSON.parse(issue.releases) as string[]).at(-1);
    const day = (time: number) => new Date(time).toISOString().slice(0, 10);
    const lines = [
      issue.place && `Place: ${issue.place}`,
      `Environment: ${issue.env}`,
      `Seen: ${times(issue.count)}, first on ${day(issue.first)}, last on ${day(issue.last)}`,
      hit && `Hit in the last 30 days: ${hit}`,
      release && `Release: ${release}`,
      `${base.origin}/errors/${issue.id}`,
    ];
    link.searchParams.set("title", issue.title);
    // GitHub and most others call it the body.
    const name = tracker.hostname === "linear.app" ? "description" : "body";
    link.searchParams.set(name, lines.flatMap((line) => (line ? oneLine(line) : [])).join("\n\n"));
    return link.href;
  };

  /** What was merged into an error, and whether its messages go apart. */
  function groups(issue: Issue, samples: Event[], user: User) {
    const parts = store.parts(issue.id);
    const canChange = may(user, "member");
    const isMixed = samples.some(({ message }) => message !== samples[0]?.message);
    const whole = new Set([issue, ...parts].flatMap(({ split, hash }) => (split ? [] : hash)));
    // As they are grouped when they arrive, and only those that a split would change.
    const all =
      canChange && isMixed && issue.status === "open" && !isOwn(issue)
        ? samples
            .map((one) => store.maps.resolve(issue.project, one).event)
            .filter((one) => whole.has(describe(one).hash))
        : [];
    // Is there one whose events say different things?
    const kinds = (isSplit: boolean) => new Set(all.map((one) => describe(one, isSplit).hash)).size;
    return html`${
      parts.length > 0 &&
      html`<h2>Merged into this</h2>
        ${items(
          parts.map((part) =>
            item(
              part.title,
              html`${[tags(part), part.place, times(part.count)].filter(Boolean).flatMap((one, index) => (index ? [" · ", one] : [one]))}`,
              canChange &&
                html`<form method="post">
                  <button name="part" value="${part.id}" class="quiet">Take out again</button>
                </form>`,
            ),
          ),
        )}`
    }
    ${issue.split && html`<p class="muted">This was split. What happens now is grouped by its message too.</p>`}
    ${
      kinds(true) > kinds(false) &&
      html`<form method="post" class="actions">
        <button name="action" value="split" class="quiet">Split by message</button>
        <span class="muted"
          >From then on, each message is an error of its own. This can't be undone.</span
        >
      </form>`
    }`;
  }

  async function errorPage(issue: Issue, user: User): Promise<Page> {
    const now = clock();
    const month = Math.floor(now / DAY) * DAY - 29 * DAY;
    // Of a new error, days would be one bar.
    const isNew = now - issue.first < 2 * DAY;
    const [size, bars] = isNew ? [DAY / 24, 48] : [DAY, 30];
    const since = (Math.floor(now / size) - bars + 1) * size;
    const span = `Last ${bars} ${isNew ? "hours" : "days"}`;
    const [samples, counts] = await Promise.all([
      store.samples(issue.id, 10),
      store.query(
        `SELECT (epoch_ms(time) // ${size})::INTEGER AS bar, count(*)::INTEGER AS n
         FROM events WHERE issue IN (${store.family(issue.id)}) AND time >= epoch_ms($1::BIGINT)
         GROUP BY 1`,
        [since],
      ),
    ]);
    // Not at the same time: together they could take more memory than there is.
    const people = await store.people(issue.id, month);
    const [kept] = await store.keptTraces(samples);
    const perBar = new Map(counts.map((row) => [Number(row["bar"]), Number(row["n"])]));
    const most = Math.max(1, ...perBar.values());
    const marked = Array.from({ length: bars }, (_, index) => {
      const n = perBar.get(since / size + index) ?? 0;
      const iso = new Date(since + index * size).toISOString();
      const date = isNew ? `${iso.slice(0, 13).replace("T", " ")}:00 UTC` : iso.slice(0, 10);
      return { look: n ? "fail" : "none", height: n / most, words: `${date}: ${times(n)}` };
    });
    const until = store.cutUntil(issue.project);
    const isPart = until >= Math.max(issue.first, since);
    const releases = JSON.parse(issue.releases) as string[];
    const [newest] = samples;
    const owner = -Number(issue.owner);
    const code = newest && ownCode(newest.readable);
    const hit =
      typeof people === "number" && people
        ? `${people.toLocaleString("en")} ${people === 1 ? "person" : "people"}`
        : "";
    const { until: end, more, changed } = issue;
    const lasts = [
      end && `for ${duration((end - (changed ?? 0)) / 1000)}`,
      more && `until it happens ${more === 1 ? "once more" : `${more} more times`}`,
    ].filter(Boolean);
    const count = [...perBar.values()].reduce((sum, n) => sum + n, 0);
    const [deploy] = issue.deploy
      ? store.rows("SELECT release, by, time FROM deploys WHERE id = ?", issue.deploy)
      : [];
    const says = html`<span class="state ${issue.status === "open" ? "bad" : "idle"}"
        >${issue.status}</span
      >
      <p>
        ${issue.status === "open" ? `${issue.reason}.` : html`by ${issue.changed_by} ${issue.changed && ago(issue.changed)}${lasts.length > 0 && `, ${lasts.join(" or ")}`}`}
      </p>`;
    const about = panel(
      "About this error",
      html`${says}${typeof people === "string" && html`<p>${people}</p>`}`,
      [
        [issue.count.toLocaleString("en"), issue.count === 1 ? "event" : "events"],
        [
          typeof people === "number" && people > 0 && people.toLocaleString("en"),
          people === 1 ? "person" : "people",
          "In the last 30 days",
        ],
      ],
      [
        ["Last seen", ago(issue.last)],
        ["First seen", ago(issue.first)],
        ["Environment", tags(issue)],
        ["Service", issue.service ?? ""],
        [releases.length === 1 ? "Release" : "Releases", releases.slice(-5).map(short).join(", ")],
        [
          "Came with",
          deploy &&
            html`<a href="/releases">${short(String(deploy["release"]))}</a
              >${deploy["by"] !== null && ` by ${String(deploy["by"])}`},
              ${ago(Number(deploy["time"]))}`,
        ],
        [
          owner > PAGE_OWNERS ? "Page" : "Endpoint",
          owner > 0 &&
            html`<a
              href="${owner > PAGE_OWNERS ? `/speed/${owner - PAGE_OWNERS}` : `/endpoints/${owner}`}"
              >See its numbers</a
            >`,
        ],
        ["Trace", !!kept && html`<a href="/traces/${kept}">What happened when</a>`],
        ["Alert", !!issue.alert && html`<a href="/alerts/${issue.alert}">See its alert</a>`],
        [
          "Tracker",
          tracker && html`<a href="${newIssue(tracker, issue, hit)}">Create an issue</a>`,
        ],
      ],
    );
    const first =
      newest &&
      html`${!isSaid(newest.message, issue.title) && html`<p class="lead">${newest.message}</p>`}
        <p class="muted">
          ${[issue.place, newest.service, newest.release && short(newest.release)].filter(Boolean).join(" · ")}
          · ${ago(newest.time)} · <a href="/events/${newest.seq}#around">Around this</a>
        </p>`;
    const rest = html`${groups(issue, samples, user)}
      <h2>${span} <small>${times(count)}</small></h2>
      ${strip(`Errors in the ${span.toLowerCase()}`, marked)}
      <p class="row ends">
        <small>${isNew ? "2 days ago" : dayOf(since)}</small
        ><small>${isNew ? "now" : "today"}</small>
      </p>
      ${isPart && html`<p class="muted">Older errors were deleted, so days up to ${new Date(until).toISOString().slice(0, 10)} can be missing.</p>`}
      ${
        newest?.stack &&
        html`<h2>Stack trace</h2>
          ${
            code
              ? html`${code.shown}
                  <details>
                    <summary>The whole stack trace, with ${code.others} of libraries</summary>
                    <pre>${newest.stack}</pre>
                  </details>`
              : html`<pre>${newest.stack}</pre>`
          }`
      }
      ${
        newest?.missing &&
        html`<p class="muted">
          This is minified, and
          ${
            newest.release
              ? `no source map of ${newest.missing} was sent for release ${newest.release}`
              : "the error doesn't say its release"
          }.
          <code>hoofbeat sourcemaps</code> sends the maps of a release.
        </p>`
      }
      ${
        newest &&
        html`${stepsOf(newest.data)} ${whatWas(newest.data, issue.status)}
          <details>
            <summary>Everything that was sent</summary>
            ${sentWith(newest.data)}
          </details>`
      }
      ${
        samples.length > 1 &&
        html`<h2>The ones before</h2>
          ${table(
            "The ones before",
            ["Message", ["Release", "release"], ["When", "when"]],
            samples.slice(1).map(
              (row) =>
                html`<tr>
                  <td>
                    <a href="/events/${row.seq}#around">${row.message || "No message"}</a>
                    <small>${row.service}</small>
                  </td>
                  <td class="release">${row.release && short(row.release)}</td>
                  <td class="when">${soon(row.time)}</td>
                </tr>`,
            ),
          )}`
      }`;
    const body = split(first ?? false, about, rest);
    const actions =
      may(user, "member") &&
      html`<form method="post" class="actions">${marks(issue.status, !isOwn(issue))}</form>`;
    return page({ heading: issue.title, body, actions, user, at: "/errors" });
  }

  function releasesPage(user: User, params: URLSearchParams): Page {
    const filter = filterOf(params);
    const found = store.deploys(MAX_DEPLOYS + 1, filter);
    const commits = ({ commits: all, repo, base: from, head }: Deploy) => {
      const compare = repo && from && `${repo}/compare/${encodeURIComponent(`${from}...${head}`)}`;
      const link = compare && html`<a href="${compare}">Compare</a>`;
      if (!all) return html`<p class="muted">Its commits aren't known. ${link}</p>`;
      if (!all.length) return html`<p class="muted">No new commits.</p>`;
      return html`<details>
        <summary>${all.length} ${all.length === 1 ? "commit" : "commits"}</summary>
        <ul>
          ${all.map(
            ({ id, author, message }) =>
              html`<li>
                ${
                  repo
                    ? html`<a href="${repo}/commit/${encodeURIComponent(id)}">${short(id)}</a>`
                    : short(id)
                }
                ${message} <small>${author}</small>
              </li>`,
          )}
        </ul>
        ${link}
      </details>`;
    };
    const atMost = (count: number) => (count > 100 ? "more than 100" : count);
    const sessions = (deploy: Deploy) => {
      const before = store.sessionsBefore(deploy);
      return html`<p class="muted">
        ${crashFree(deploy)}% of ${deploy.sessions.toLocaleString("en")}
        ${deploy.sessions === 1 ? "session" : "sessions"} without a
        crash${before && html`, and ${crashFree(before)}% with ${short(before.release)}`}
      </p>`;
    };
    const line = (deploy: Deploy) => {
      const { release, service, time, by, url } = deploy;
      const errors = store.brought(deploy.id);
      const open = errors.filter((issue) => issue.status === "open").length;
      return html`<li>
        <div>
          <strong>${short(release)}</strong>
          <small class="block">${ago(time)}${by && ` by ${by}`}</small>
          <small class="block">${tags(deploy)} ${service}</small>
        </div>
        <div>
          ${url && html`<a href="${url}">See the deploy</a>`} ${commits(deploy)}
          ${deploy.sessions > 0 && sessions(deploy)}
          ${
            errors.length > 0 &&
            html`<p class="${open > 0 ? "bad" : "good"}">
                ${atMost(errors.length)} new or returned
                ${errors.length === 1 ? "error" : "errors"}, ${atMost(open)} still open
              </p>
              ${errors
                .slice(0, MAX_LINES)
                .map(
                  ({ id, title: name, status }) =>
                    html`<p class="short">
                      <a href="/errors/${id}">${name}</a> <small>${status}</small>
                    </p>`,
                )}`
          }
        </div>
      </li>`;
    };
    const all = store.projects();
    const project = filter.project ? all.find(({ id }) => id === filter.project) : all[0];
    // Only those who may change something get to see the secret.
    const own = may(user, "member") && project?.keys.at(-1)?.key;
    const key = own ? store.deployKey(own) : "<deploy key>";
    const { protocol, host } = base;
    const body = html`<ul class="log">
        ${found.slice(0, MAX_DEPLOYS).map(line)}
      </ul>
      ${found.length > MAX_DEPLOYS && html`<p class="muted">These are the newest ${MAX_DEPLOYS}.</p>`}
      ${
        !found.length &&
        html`<section class="empty">
          <h2>No deploys yet</h2>
          <p>Here you will see what each deploy changed, and which errors came with it.</p>
        </section>`
      }
      <details class="part" ${!found.length && "open"}>
        <summary>How to report deploys${project && ` of ${project.name}`}</summary>
        <p>
          At the end of each deploy, run <code>hoofbeat deploy</code> with this address, which is a
          secret:
        </p>
        <pre>HOOFBEAT_DEPLOY_DSN=${protocol}//${key}@${host}/${project?.id}</pre>
        <p>Or give GitHub this address for a webhook with "Deployment statuses":</p>
        <pre>${base.origin}/deploy/${key}</pre>
      </details>`;
    return page({ heading: "Releases", body, user, at: "/releases", refresh: 60 });
  }

  /** `draft` is what was typed and isn't saved yet, and what it would do. */
  function projectsPage(user: User, problem?: string, draft?: Draft): Page {
    const projects = store.projects();
    const jobs = store.jobs();
    const isAdmin = may(user, "admin");
    const button = (action: string, words: string, look = "quiet") =>
      isAdmin && html`<button name="action" value="${action}" class="${look}">${words}</button>`;
    const relayTo = (id: number, dsn: string | null) => {
      const { passed, failed, dropped, reason, at } = relay.counts(id, dsn) ?? {};
      return html`<details class="part" ${dsn && "open"}>
        <summary>Copies to Sentry${!dsn && ": off"}</summary>
        <form method="post" class="fields">
          <input type="hidden" name="id" value="${id}" />
          <label
            >DSN of your project in Sentry
            <input
              name="sentryDsn"
              value="${dsn ?? ""}"
              maxlength="500"
              autocomplete="off"
              ${!isAdmin && "readonly"}
          /></label>
          ${button("relay", "Save")}
        </form>
        ${
          dsn &&
          html`<p>
            Since the last start or change: ${passed} passed on, ${failed} failed, ${dropped}
            dropped.${at && html` The last problem, ${ago(at)}: ${reason}.`}
          </p>`
        }
        <small>
          The envelopes that Sentry's SDKs send to this project also go there, as your apps sent
          them. Hoofbeat doesn't remove personal data from this copy. Empty turns it off.
        </small>
      </details>`;
    };
    const noiseOf = (id: number) => {
      const all = store.filters(id);
      const { form, found, rules: next = [] } = Number(draft?.form.get("id")) === id ? draft! : {};
      const rules = form?.get("drop") ?? setup.rulesOf(store, id).join("\n");
      const total = all.reduce((sum, { dropped }) => sum + dropped, 0);
      return html`<details class="part" ${form && "open"}>
        <summary>Errors to drop: ${total} so far</summary>
        ${items(
          all.map(({ rule, off, dropped, last }) =>
            item(
              BUILT_IN[rule as keyof typeof BUILT_IN] ?? html`<code>${rule}</code>`,
              html`${off ? "Kept, " : ""}${dropped}
              dropped${last && html`, last ${ago(last)}`}${
                rule === "extensions" &&
                html`. Keep these if this project is a browser extension, or its own errors are
                lost. Our browser SDK never sends them.`
              }`,
              rule in BUILT_IN &&
                isAdmin &&
                html`<form method="post">
                  <input type="hidden" name="id" value="${id}" />
                  <input type="hidden" name="${rule}" value="${off ? "drop" : "keep"}" />
                  ${button("usual", off ? "Drop them" : "Keep them")}
                </form>`,
            ),
          ),
        )}
        ${found && wouldDrop(found)}
        ${form && problem && html`<p role="alert" class="bad">${problem}</p>`}
        ${
          isAdmin &&
          html`<form method="post" class="fields">
            <input type="hidden" name="id" value="${id}" />
            ${
              found &&
              html`<input type="hidden" name="seen" value="${setup.stampOf(store, id, next)}" />`
            }
            <label class="all"
              >Your own rules, one on each line
              <textarea
                name="drop"
                rows="4"
                spellcheck="false"
                placeholder="message: *is not defined*"
                ${form && "autofocus"}
              >
${rules}</textarea>
            </label>
            ${button("noise", found ? "Save" : "Check", found ? "" : "quiet")}
          </form>`
        }
        <small>
          A rule begins with message, type, release, env or address, and * is any text. What is
          dropped isn't stored and alerts nobody. Copies to Sentry still have it.
        </small>
      </details>`;
    };
    const wouldDrop = ({ looked, issues }: NonNullable<Draft["found"]>) =>
      html`<div role="status">
        <p>
          Not saved yet. Your own rules will be those below, in place of those above. Of the last
          ${looked} errors, these rules would have dropped
          ${issues.reduce((sum, { errors }) => sum + errors, 0)}, from
          ${new Set(issues.map(({ issue }) => issue)).size} issues.
        </p>
        ${
          issues.length > 0 &&
          table(
            "What these rules would have dropped",
            ["Issue", "Rule", ["Errors", "num"]],
            issues.slice(0, 20).map(
              ({ issue, title, errors, rule }) =>
                html`<tr>
                  <td class="full"><a href="/errors/${issue}">${title}</a></td>
                  <td class="full"><code>${rule}</code></td>
                  <td class="num">${errors}</td>
                </tr>`,
            ),
          )
        }
        ${issues.length > 20 && html`<p>And ${issues.length - 20} more.</p>`}
      </div>`;
    // Whoever saw the shared tokens could still use them after being removed.
    const forAdmins = html`<h2 id="new">New project</h2>
      <form method="post" class="fields">
        <label>Name <input name="name" required maxlength="60" /></label>
        ${button("add", "Add", "")}
      </form>
      <h2>Coding agents</h2>
      <p>
        An agent connects to <code>${base.origin}/mcp</code> with one of these bearer tokens. None
        of them can sign in or change projects. Keep them secret.
      </p>
      <details>
        <summary>Show the tokens</summary>
        <p>Does all of the below, and also adds, changes and pauses jobs and website checks:</p>
        <pre>${agentToken(token, "setup")}</pre>
        <p>Reads problems, acknowledges alerts and marks issues as fixed:</p>
        <pre>${agentToken(token, "write")}</pre>
        <p>Only reads:</p>
        <pre>${agentToken(token, "read")}</pre>
      </details>`;
    // What is wrong with the rules of a project is said next to them.
    const isBeside = projects.some(({ id }) => id === Number(draft?.form.get("id")));
    const body = html`${problem && !isBeside && html`<p role="alert" class="bad">${problem}</p>`}
      <p class="muted">
        A key only sends data, so it may be public. To replace one, add a second key, change your
        apps, and delete the old one when it is no longer used.
      </p>
      ${projects.map(
        ({ id, name, keys, sentryDsn }) =>
          html`<section>
            <div class="row">
              <h2>${name}</h2>
              <small>
                <a href="/?project=${id}"
                  >Jobs: ${jobs.filter(({ project }) => project === id).length}</a
                >,
                <a href="/errors?project=${id}"
                  >open errors: ${store.countIssues({ project: id })}</a
                >
              </small>
            </div>
            ${items(
              keys.map(({ key, created, used }) =>
                item(
                  html`<code>HOOFBEAT_DSN=${setup.dsnOf(store, base, id, key)}</code>`,
                  html`Added ${ago(created)}, ${used ? html`last used ${ago(used)}` : "never used"}`,
                  isAdmin &&
                    html`<form method="post">
                      <input type="hidden" name="id" value="${id}" />
                      <input type="hidden" name="key" value="${key}" />
                      ${button("delete-key", "Delete key", "danger")}
                    </form>`,
                  html`<details>
                    <summary>Send the first ping of a job from any shell</summary>
                    <pre>curl "${base.origin}/p/${key}/my-first-job?schedule=every+1+day"</pre>
                  </details>`,
                ),
              ),
            )}
            ${!keys.length && html`<p>This project has no key, so nothing can send to it.</p>`}
            ${(isAdmin || sentryDsn) && relayTo(id, sentryDsn)} ${noiseOf(id)}
            ${
              isAdmin &&
              html`<details class="part">
                <summary>Rename it, add a key, or delete it or an environment</summary>
                <form method="post" class="actions">
                  <input type="hidden" name="id" value="${id}" />
                  <label>Name <input name="name" value="${name}" maxlength="60" /></label>
                  ${button("rename", "Rename")} ${button("add-key", "Add a key")}
                </form>
                <form method="post" class="fields">
                  <input type="hidden" name="id" value="${id}" />
                  <label
                    >Type ${name} to delete it and all of its data
                    <input name="name" autocomplete="off"
                  /></label>
                  ${button("delete", "Delete", "danger")}
                </form>
                <form method="post" class="fields">
                  <input type="hidden" name="id" value="${id}" />
                  <label
                    >Type an environment to delete it and all of its data
                    <input name="name" autocomplete="off"
                  /></label>
                  ${button("delete-environment", "Delete", "danger")}
                </form>
                <small>
                  Environments: ${store.environments(id).join(", ") || "none"}. One comes back when
                  something is sent to it again, so first change the apps that do. Resolve its open
                  PagerDuty incidents by hand.
                </small>
              </details>`
            }
          </section>`,
      )}
      ${isAdmin && forAdmins}`;
    const actions = isAdmin && html`<a class="button" href="#new">New project</a>`;
    const status = problem ? 400 : 200;
    return page({ heading: "Projects", body, actions, user, at: "/projects", status });
  }

  async function changeProject(
    form: URLSearchParams,
    user: User,
    params: URLSearchParams,
  ): Promise<Page> {
    const action = form.get("action");
    const id = Number(form.get("id"));
    try {
      if (action === "noise") {
        const { drop } = setup.fromText({ drop: setup.DROP }, form);
        const given = setup.check({ drop: setup.DROP }, [], { drop }, WORDS);
        const rules = parseFilters((given["drop"] ?? []) as string[]);
        if (!(await setup.saveRules(store, id, rules, form.get("seen"))))
          return projectsPage(user, undefined, {
            form,
            rules,
            found: await setup.wouldDrop(store, id, rules),
          });
      }
      if (["add", "rename", "relay", "usual"].includes(action ?? "")) {
        const needed = action === "add" || action === "rename" ? ["name"] : [];
        const sent = setup.fromText(setup.PROJECT, form);
        const given = setup.check(setup.PROJECT, needed, sent, WORDS);
        await setup.saveProject(store, relay, given, action === "add" ? undefined : id);
      }
      if (action === "add-key") await setup.addKey(store, id);
      if (action === "delete-key") await setup.removeKey(store, id, form.get("key") ?? "");
      if (action === "delete-environment") {
        const env = form.get("name") ?? "";
        await setup.removeEnvironment(store, id, env);
        forget(store, params, id, env);
      }
      if (action === "delete") {
        if (form.get("name")?.trim() !== setup.projectById(store, id).name)
          return projectsPage(user, "The name you typed is different.");
        await store.removeProject(id);
        forget(store, params, id);
      }
    } catch (error) {
      return projectsPage(user, setup.refusal(error), action === "noise" ? { form } : undefined);
    }
    return redirect(`/projects?done=${action?.startsWith("delete") ? "deleted" : "saved"}`);
  }

  /** Public. It shows only the names chosen for it and what people wrote: no reasons, errors or
   * environments. */
  function status(user: User | undefined): Page {
    const now = clock();
    const jobs = store.jobs().filter((job) => job.public);
    const broken = jobs.filter((job) => isBroken(job.state.status)).length;
    const today = Math.floor(now / DAY) * DAY;
    const { open, past } = shown(store, now);
    const canWrite = may(user, "member");
    const cards = (all: typeof open) => all.map((one) => card(one, ago, canWrite));
    const uptime = html`${
      !jobs.length &&
      html`<p>
        ${user ? "Give a job a public name on its page to show it here." : "Nothing is shown here yet."}
      </p>`
    }
    ${jobs.map((job) => {
      const outages = store.outages(job, now);
      const days = Array.from({ length: STATUS_DAYS }, (_, index) => {
        const start = today - (STATUS_DAYS - 1 - index) * DAY;
        const down = outages.reduce(
          (sum, [from, to]) => sum + Math.max(0, Math.min(to, start + DAY) - Math.max(from, start)),
          0,
        );
        return { start, down, known: start + DAY > job.created };
      });
      const known = now - Math.max(job.created, today - (STATUS_DAYS - 1) * DAY);
      const down = days.reduce((sum, day) => sum + day.down, 0);
      const plan = maintenanceOf(job.config, now);
      const isOpen = plan && plan.from <= now;
      const share = known > 0 ? Math.floor((1 - down / known) * 10_000) / 100 : 100;
      const span = Math.max(1, Math.min(STATUS_DAYS, Math.ceil(known / DAY)));
      return html`<section>
        <div class="row">
          <h2>${job.public}</h2>
          <span class="${LOOK[job.state.status]}"
            >${isOpen ? "Maintenance" : PUBLIC[job.state.status]}</span
          >
        </div>
        ${plan && plan.from < now + 7 * DAY && html`<p>${planned(job.config, plan)}</p>`}
        ${strip(
          `${job.public}, last ${STATUS_DAYS} days`,
          days.map(({ start, down: time, known: seen }) => ({
            look: dayLook(time, seen),
            height: 1,
            words: `${new Date(start).toISOString().slice(0, 10)}: ${dayWords(time, seen)}`,
          })),
        )}
        <small>${share}% without problems in the last ${span === 1 ? "day" : `${span} days`}</small>
      </section>`;
    })}`;
    const body = html`${canWrite && html`<a href="/incidents">Write an incident</a>`} ${cards(open)}
      ${uptime} ${past.length > 0 && html`<h2>Resolved in the last ${PAST_DAYS} days</h2>`}
      ${cards(past)}
      <p><a href="/status.xml">Feed of incidents</a></p>`;
    let heading = jobs.length ? "Everything is working" : "Status";
    if (open.length)
      heading = open.length > 1 ? `${open.length} open incidents` : "An open incident";
    if (broken) heading = `${broken} of ${jobs.length} having problems`;
    return page({
      heading,
      body,
      user,
      isPublic: true,
      // With its address, as the feed links to a #fragment, and a browser doesn't load that again.
      refresh: "60; url=/status",
    });
  }

  /** A form of another site must not act for whoever is signed in, or sign them in as somebody. */
  function refuseOthers({ headers }: IncomingMessage) {
    const { "sec-fetch-site": from, origin = "", host } = headers;
    // Browsers say `from` only over HTTPS. A proxy may have changed the host.
    const isOwn = from
      ? from === "same-origin"
      : !origin || [host, base.host].includes(origin.replace(/^\w+:\/\//, ""));
    if (!isOwn) throw new BadInput("This form was sent from another site.", 403);
  }

  const notFound = (user: User) =>
    page({
      heading: "Not found",
      body: html`<p>It may have been deleted, or the address is wrong.</p>`,
      user,
      status: 404,
    });

  /** Answers a request for a page. `undefined` means that it is not one. `isLost` is an address that
   * nothing answers, which is a page for whoever is signed in. */
  return async (
    request: IncomingMessage,
    url: URL,
    read: () => Promise<Buffer>,
    isLost = false,
  ) => {
    const words = DONE.get(url.searchParams.get("done") ?? "");
    // The links and forms of the page don't take it along.
    const own = new URL(url);
    own.searchParams.delete("done");
    const user = isLost && session(request);
    const found = isLost ? user && notFound(user) : await respond(request, own, read);
    if (!found) return undefined;
    if (!found.layout) {
      const { location } = found.headers;
      if (typeof location !== "string") return found;
      return {
        ...found,
        headers: { ...found.headers, location: keep(location, own.searchParams) },
      };
    }
    const { user: reader, at = "", isPublic } = found.layout;
    const side = !!reader && !isPublic && sideBar(store, reader, at, own);
    // A refused form is sent to the same address.
    const said = request.method === "POST" || found.status !== 200 ? undefined : words;
    const body = draw(found.layout, side, own, said);
    return { ...found, body: reader ? carry(body, own.searchParams) : body };
  };

  async function respond(
    request: IncomingMessage,
    url: URL,
    read: () => Promise<Buffer>,
  ): Promise<Page | undefined> {
    const { pathname, searchParams } = url;
    const post = request.method === "POST";
    if (!post && request.method !== "GET" && request.method !== "HEAD") return undefined;
    if (pathname === "/style.css") return asset("text/css; charset=utf-8", STYLE);
    if (pathname === "/icon.svg") return asset("image/svg+xml", ICON);
    if (pathname === "/app.js") return asset("text/javascript; charset=utf-8", APP);
    if (pathname === "/passkey.js") return asset("text/javascript; charset=utf-8", SCRIPT);
    if (pathname === "/status.xml")
      return asset("application/atom+xml; charset=utf-8", feed(store, base, clock()));
    const [, kind, id] =
      /^\/(jobs|alerts|errors|endpoints|speed|metrics|events|checks|incidents)\/(\d{1,15})$/.exec(
        pathname,
      ) ??
      /^\/(traces)\/([0-9a-f]{32})$/.exec(pathname) ??
      [];
    if (
      !kind &&
      ![
        "/",
        "/find",
        "/login",
        "/login/email",
        "/login/link",
        "/login/passkey",
        "/login/github",
        "/login/github/callback",
        "/logout",
        "/people",
        "/activity",
        "/channels",
        "/account",
        "/errors",
        "/endpoints",
        "/speed",
        "/metrics",
        "/checks",
        "/alerts",
        "/events",
        "/projects",
        "/releases",
        "/status",
        "/incidents",
      ].includes(pathname)
    )
      return undefined;

    if (post) refuseOthers(request);
    const form = post ? new URLSearchParams((await read()).toString()) : undefined;
    const user = session(request);
    if (pathname === "/status") return status(user);
    if (pathname.startsWith("/login")) return signingIn(request, url, form);
    if (user) store.actAs(nameIn(user));
    // A link on another site must not sign anybody out.
    if (pathname === "/logout") return form ? leave(request) : redirect("/");

    // The link in an alert is enough to see it and to answer, whoever is signed in.
    const given = kind === "alerts" ? searchParams.get("key") : null;
    const key = given && same(given, alertKey(token, Number(id))) ? given : null;
    // The only place that says no. The pages just leave out what somebody can't do.
    if (!key && user && !may(user, roleFor(pathname, form))) {
      const body = html`<p>Your role is ${user.role}. Ask an admin of Hoofbeat for more.</p>`;
      return page({ heading: "You can't do this", body, user, status: 403 });
    }
    const alert = kind === "alerts" && (key || user) ? alerts.get(Number(id)) : undefined;
    if (alert && form) {
      const by = user?.name ?? (form.get("by")?.trim().slice(0, 60) || "Someone");
      const hours = Math.min(Number(form.get("hours")) || 0, 168);
      await store.write(() => alerts.acknowledge(alert.id, by, Math.max(hours, 0), clock()));
      return redirect(pathname + (key ? url.search : ""));
    }
    if (alert) return alertPage(alert, user, key);
    if (!user) return redirect(`/login?next=${encodeURIComponent(pathname + url.search)}`);
    if (pathname === "/") return home(user, searchParams);
    if (pathname === "/find") {
      const found = JSON.stringify(quick(searchParams));
      return {
        status: 200,
        headers: { ...HEADERS, "content-type": "application/json" },
        body: found,
      };
    }
    if (pathname === "/people") return team.people(user, form);
    if (pathname === "/activity") return team.activity(user, searchParams);
    if (pathname === "/channels") return options.channels.answer(user, searchParams, form);
    if (pathname === "/account") return team.account(user, request, form);
    if (pathname === "/projects")
      return form ? changeProject(form, user, searchParams) : projectsPage(user);
    if (pathname === "/errors" && form) {
      const { to, ignored } = chosenIn(form);
      const ids = form.getAll("id").slice(0, MAX_ISSUES).map(Number);
      const isMerge = form.get("action") === "merge";
      const from = statusIn(searchParams);
      // Somebody else may have marked one since the list was shown.
      const mark = () => {
        if (isMerge) return store.merge(ids, clock());
        const left = ids.filter((one) => store.issue(one)?.status === from);
        for (const one of left) if (to) store.resolve(one, to, user.name, clock(), ignored);
        return left.length;
      };
      try {
        if ((isMerge || to) && (await store.write(mark))) searchParams.set("done", "marked");
      } catch (error) {
        return errors(user, searchParams, setup.refusal(error));
      }
      if (isMerge) searchParams.set("done", "merged");
      return redirect(`/errors?${searchParams.toString()}`);
    }
    if (pathname === "/errors") return errors(user, searchParams);
    if (kind === "checks" || pathname === "/checks") {
      const found = await checksPage(store, user, Number(id), form, clock(), searchParams);
      if (found) return found;
    }
    if (kind === "incidents" || pathname === "/incidents") {
      const cause = Number(searchParams.get("alert"));
      const found = await incidentPage(
        store,
        user,
        id ? Number(id) : undefined,
        cause,
        form,
        clock(),
      );
      if (found) return found;
    }
    if (pathname === "/alerts") return history.list(user, searchParams);
    if (pathname === "/releases") return releasesPage(user, searchParams);
    if (pathname === "/endpoints") return traces.list(user, searchParams);
    if (pathname === "/speed") return speed.list(user, searchParams);
    if (pathname === "/metrics") return metrics.list(user, searchParams);
    const slow =
      (kind === "endpoints" && (await traces.one(user, Number(id), searchParams))) ||
      (kind === "speed" && (await speed.one(user, Number(id), searchParams))) ||
      (kind === "metrics" && (await metrics.one(user, Number(id), searchParams))) ||
      (kind === "traces" && (await traces.trace(user, id ?? "")));
    if (slow) return slow;
    if (pathname === "/events") return events.list(user, searchParams);
    const event = kind === "events" && (await events.one(user, Number(id)));
    if (event) return event;
    const issue = kind === "errors" ? store.issue(Number(id)) : undefined;
    if (issue && form) {
      const { to, ignored } = chosenIn(form);
      await store.write(() => {
        if (to) store.resolve(issue.id, to, user.name, clock(), ignored);
        else if (form.has("part")) store.takeOut(issue.id, Number(form.get("part")));
        else if (form.get("action") === "split") store.split(issue.id);
      });
      return redirect(pathname);
    }
    if (issue) return errorPage(issue, user);
    const job = kind === "jobs" ? store.job(Number(id)) : undefined;
    if (job) return form ? changeJob(job, form, user, searchParams) : jobPage(job, user);
    return notFound(user);
  }

  /** What the quick search finds in the chosen project and environment: jobs and open errors. */
  function quick(params: URLSearchParams) {
    const wanted = oneLine(params.get("text") ?? "")
      .slice(0, 100)
      .toLowerCase();
    const filter = filterOf(params);
    const jobs = store
      .jobs()
      .filter((job) => isIn(filter)(job) && oneLine(job.name).toLowerCase().includes(wanted));
    const note = (what: string, { project, env }: Job | Issue, place = "") =>
      [what, store.projectName(project), env, place].filter(Boolean).join(" · ");
    return [
      ...jobs.slice(0, MAX_QUICK).map((job) => ({
        to: keep(`/jobs/${job.id}`, params),
        words: job.name,
        note: note("Job", job),
      })),
      ...store.issues("open", { ...filter, text: wanted }, MAX_QUICK).map((issue) => ({
        to: keep(`/errors/${issue.id}`, params),
        words: issue.title,
        note: note("Error", issue, issue.place),
      })),
    ];
  }
}

export const took = (seconds: number | null) => {
  if (seconds === null) return "";
  return seconds < 1 ? `${Math.round(seconds * 1000)} ms` : duration(Math.round(seconds));
};

/** The time in the middle, in whole minutes once there are some. */
export function usually(runs: { seconds: number | null }[]): string {
  const times = runs.flatMap(({ seconds }) => seconds ?? []).toSorted((a, b) => a - b);
  const seconds = times[times.length >> 1] ?? null;
  return took(seconds && seconds >= 120 ? Math.round(seconds / 60) * 60 : seconds);
}

interface Mark {
  look: string;
  /** From 0 to 1. */
  height: number;
  words: string;
}

/** A row of bars. Each has a tooltip. */
function strip(name: string, marks: Mark[]): Html {
  const width = 960 / marks.length;
  return html`<svg viewBox="0 0 960 56" preserveAspectRatio="none" role="img" aria-label="${name}">
    ${marks.map(({ look, height, words }, index) => {
      const tall = Math.max(8, height * 56);
      const x = (index * width + 1).toFixed(1);
      const size = (width - 2).toFixed(1);
      return html`<g>
        <title>${words}</title>
        <rect
          x="${x}"
          y="${(56 - tall).toFixed(1)}"
          width="${size}"
          height="${tall.toFixed(1)}"
          rx="2"
          class="${look}"
        />
      </g>`;
    })}
  </svg>`;
}

/** A small chart for a list. There can be a thousand lists on a page, so each kind of bar is one shape. */
export function spark(
  words: string,
  marks: { look: "none" | "ok" | "fail"; height: number }[],
): Html {
  const shapes = { none: "", ok: "", fail: "" };
  const width = 960 / marks.length;
  marks.forEach(({ look, height }, index) => {
    const tall = look === "none" ? 4 : Math.max(8, Math.round(height * 56));
    shapes[look] +=
      `M${Math.round(index * width) + 4} 56v-${tall}h${Math.round(width) - 8}v${tall}z`;
  });
  return html`<svg viewBox="0 0 960 56" preserveAspectRatio="none" role="img" aria-label="${words}">
    <title>${words}</title>
    ${Object.entries(shapes).map(([look, d]) => d && html`<path class="${look}" d="${d}" />`)}
  </svg>`;
}

/** The latest runs of a job, newest on the right. */
export function lately(runs: Recent[] = []): Html {
  const most = Math.max(...runs.map(({ seconds }) => seconds ?? 0));
  const failed = runs.filter(({ ok }) => !ok).length;
  const marks = Array.from({ length: RECENT }, (_, index) => {
    const run = runs[RECENT - 1 - index];
    const height = run && most ? (run.seconds ?? 0) / most : 0.5;
    if (!run) return { look: "none" as const, height };
    return { look: run.ok ? ("ok" as const) : ("fail" as const), height };
  });
  return spark(`${failed} of the last ${runs.length} finished runs failed`, marks);
}

/** How often an error happened on each of the last days. Nothing while that isn't known. */
function trend(counts: number[] | undefined, days: number) {
  const most = Math.max(...(counts ?? []));
  const all = counts?.reduce((sum, n) => sum + n, 0) ?? 0;
  return (
    counts &&
    spark(
      `${times(all)} in the last ${days} days`,
      counts.map((n) => ({ look: n ? "ok" : "none", height: n / most })),
    )
  );
}

function bars(runs: Run[]): Html {
  const longest = Math.max(...runs.map((run) => run.seconds ?? 0));
  const empty = Array.from({ length: 60 - runs.length }, () => ({
    look: "none",
    height: 0,
    words: "No run",
  }));
  const marks = runs.toReversed().map((run) => ({
    look: run.broke ? "fail" : run.level,
    height: longest ? (run.seconds ?? 0) / longest : 0.5,
    words: `${new Date(run.time).toISOString().slice(0, 16).replace("T", " ")} UTC: ${run.level} ${took(run.seconds)}`,
  }));
  return strip(`Last ${runs.length} runs`, [...empty, ...marks]);
}
