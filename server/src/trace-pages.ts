// The pages that say what is slow and why: the endpoints, one of them, and one trace as a timeline.
import { draw } from "./charts.ts";
import type { eventPages } from "./events.ts";
import {
  facts,
  filterOf,
  panel,
  placesOf,
  search,
  split,
  table,
  tabs,
  type Choice,
} from "./frame.ts";
import { may, type User } from "./people.ts";
import { StoreError, type Store } from "./store.ts";
import { queryOf, timelineOf, type Example, type Row, type Timeline } from "./timeline.ts";
import {
  cameAt,
  change,
  numbersOf,
  releaseBefore,
  type Course,
  type Endpoint,
  type Numbers,
} from "./traces.ts";
import { html, page, short, spark, took, type Html, type Page } from "./web.ts";

const HOUR = 3_600_000;
const RANGES: Record<string, string> = { 1: "1 hour", 24: "24 hours", 168: "7 days" };
/** What a list of endpoints can begin with, and the number that says so. */
const ORDERS: Record<string, [words: string, of: (one: Numbers) => number]> = {
  time: ["Total time", ({ total }) => total],
  slow: ["Slow", ({ p95 }) => p95 ?? 0],
  failing: ["Failing", ({ failed }) => failed],
  requests: ["Requests", ({ requests }) => requests],
};
const KEPT = { slowest: "Slowest", failed: "Failed", latest: "Latest" };
/** The most endpoints on a page, and the most requests of one whose details were kept. */
const MAX_LISTED = 100;
const MAX_KEPT = 20;
const MAX_RELEASES = 20;
/** The most characters of details in a timeline. */
const MAX_DETAILS = 1_000_000;

const SLOW = "About 95% of the requests were faster";
const TYPICAL = "About half of the requests were faster";

/** 0.4 ms, 91 ms, 1.4 s. */
export const lasted = (ms: number) => {
  if (ms < 1) return `${Number(ms.toPrecision(1))} ms`;
  if (ms < 1000) return `${Number(ms.toPrecision(ms < 100 ? 2 : 3))} ms`;
  return ms < 59_950
    ? `${Number((ms / 1000).toPrecision(ms < 10_000 ? 2 : 3))} s`
    : took(ms / 1000);
};
/** What was counted in steps says no more than it knows. */
export const about = (ms: number | null) => {
  if (ms === null) return "–";
  if (ms < 1) return "< 1 ms";
  return ms > 47_000 ? "> 46 s" : lasted(Number(ms.toPrecision(2)));
};
export const share = ({ failed, requests }: Numbers) => {
  if (!requests) return "–";
  const percent = (100 * failed) / requests;
  if (percent > 0 && percent < 0.1) return "< 0.1%";
  return `${Number(percent.toFixed(percent < 10 ? 1 : 0))}%`;
};
const many = (count: number, one: string, more = `${one}s`) =>
  `${count.toLocaleString("en")} ${count === 1 ? one : more}`;

/** One of some values in the address, or the first. */
export const chosen = <T extends object>(
  params: URLSearchParams,
  name: string,
  all: T,
  usual: string,
) => {
  const given = params.get(name) ?? "";
  return (Object.hasOwn(all, given) ? given : usual) as keyof T & string;
};
/** Links that set one value in the address. */
export const choices = (
  params: URLSearchParams,
  path: string,
  name: string,
  all: Record<string, string>,
  here: string,
  place = "",
): Choice[] =>
  Object.entries(all).map(([value, words]) => {
    const query = new URLSearchParams(params);
    query.set(name, value);
    return { to: `${path}?${query.toString()}${place}`, words, here: value === here };
  });
/** What a number was one week before. `way` is 1 when it got worse, and -1 when it got better. */
export const wasBefore = (way: number, words: string) => {
  const look = ["", "worse", "better"].at(way);
  const sign = ["", "↑ ", "↓ "].at(way);
  const title = way && `${way > 0 ? "Worse" : "Better"} than one week before`;
  return html`<small class="sub ${look}" title="${title || "One week before"}"
    >${sign}was ${words}</small
  >`;
};
/** The part of the whole hours that is over, as those of one week before are. */
export const elapsedOf = (now: number, hours: number) => {
  const whole = Math.floor(now / HOUR) - Math.floor(now / HOUR - hours) + 1;
  return (now / HOUR - Math.floor(now / HOUR - hours)) / whole;
};
/** `since` is the hour in which the counts begin. */
export const sinceOf = (now: number, hours: number, since: number) => {
  const start = Math.floor(now / HOUR - hours);
  const iso = new Date((since < Infinity ? Math.max(start, since) : start) * HOUR).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
};

export function tracePages(
  store: Store,
  clock: () => number,
  origin: string,
  {
    ago,
    soon,
    rows,
  }: {
    ago: (time: number) => Html;
    soon: (time: number) => Html;
    rows: ReturnType<typeof eventPages>["rows"];
  },
) {
  /** What a number was one week before, and whether that is worth a look. */
  const was = (
    now: Numbers,
    before: Numbers | undefined,
    what: "requests" | "failed" | "p50" | "p95",
    words: string,
  ) => {
    if (!before?.requests) return false;
    const way = what === "requests" ? 0 : change(now, before, what);
    return wasBefore(way, words);
  };
  /** The four numbers with those of one week before. The requests then ran for whole hours. */
  const compared = (now: Numbers, before: Numbers | undefined, elapsed: number) => {
    const n = before && Math.round(before.requests * elapsed);
    return {
      requests: html`${now.requests.toLocaleString("en")}
      ${was(now, before, "requests", `about ${(n ?? 0).toLocaleString("en")}`)}`,
      failed: html`${share(now)} ${was(now, before, "failed", before ? share(before) : "")}`,
      p50: html`${about(now.p50)} ${was(now, before, "p50", before ? about(before.p50) : "")}`,
      p95: html`${about(now.p95)} ${was(now, before, "p95", before ? about(before.p95) : "")}`,
    };
  };
  /** How slow an endpoint was over time. */
  function trend(course: Course | undefined, first: number, last: number) {
    const all = Array.from({ length: last - first + 1 }, (_, index) => course?.get(first + index));
    const times = all.flatMap((one) => one?.p95 ?? []);
    const most = Math.max(...times);
    const words = times.length
      ? `95% were faster than about ${about(Math.min(...times))} to ${about(most)}, depending on the hour. Red is where 5% or more failed.`
      : "No requests";
    const lookOf = ({ failed, requests }: Numbers) => (failed / requests >= 0.05 ? "fail" : "ok");
    return spark(
      words,
      all.map((one) =>
        one ? { look: lookOf(one), height: (one.p95 ?? 0) / most } : { look: "none", height: 0 },
      ),
    );
  }

  async function list(user: User, params: URLSearchParams): Promise<Page> {
    const now = clock();
    const filter = filterOf(params);
    const range = chosen(params, "hours", RANGES, "24");
    const by = chosen(params, "by", ORDERS, "time");
    const text = params.get("text")?.trim().slice(0, 200).toLowerCase() ?? "";
    const hours = Number(range);
    const all = await store.traces.endpoints(now - hours * HOUR, filter, now);
    const found = all.filter(({ endpoint, service }) =>
      `${endpoint} ${service ?? ""}`.toLowerCase().includes(text),
    );
    const of = ORDERS[by]![1];
    const listed = found.toSorted((a, b) => of(b) - of(a)).slice(0, MAX_LISTED);
    // One hour is one bar or two, so that has the bars of a day.
    const [charted, size] = [Math.max(hours, 24), hours > 24 ? 6 : 1];
    const from = now - charted * HOUR;
    const courses = await store.traces.courses(
      listed.map(({ id }) => id),
      from,
      size,
    );
    const [first, last] = [from, now].map((time) => Math.floor(Math.floor(time / HOUR) / size));
    const total = all.reduce((sum, one) => sum + one.total, 0) || 1;
    const places = placesOf(store, filter);
    const row = (one: Endpoint) => {
      const numbers = compared(one, one.before, elapsedOf(now, hours));
      const place = one.env ? places({ project: one.project, env: one.env }) : "";
      const part = Math.round((100 * one.total) / total);
      return html`<tr>
        <td>
          <a href="/endpoints/${one.id}?hours=${range}">${one.endpoint}</a>
          <small class="sub">${[place, one.service].filter(Boolean).join(" · ")}</small>
        </td>
        <td class="num more">${part || "< 1"}%</td>
        <td class="num more">${numbers.requests}</td>
        <td class="num">${numbers.failed}</td>
        <td class="num more">${numbers.p50}</td>
        <td class="num">${numbers.p95}</td>
        <td class="chart more">${trend(courses.get(one.id), first!, last!)}</td>
      </tr>`;
    };
    const orders = Object.fromEntries(Object.entries(ORDERS).map(([key, [words]]) => [key, words]));
    const project = store.projects().find(({ id }) => !filter.project || id === filter.project);
    // Only those who may change something get to see it.
    const key = may(user, "member") && project?.keys.at(-1)?.key;
    const isEmpty = !all.length && hours > 1;
    const body = html`<div class="tools">
        ${search(params, "Search by name or service")}
        ${tabs("Time", choices(params, "/endpoints", "hours", RANGES, range))}
        ${tabs("Order", choices(params, "/endpoints", "by", orders, by))}
      </div>
      ${
        listed.length > 0 &&
        html`${table(
            "Endpoints",
            [
              "Endpoint",
              [
                html`<span title="About how much of the time of all requests here it took"
                  >Share</span
                >`,
                "num more",
              ],
              ["Requests", "num more was"],
              ["Failed", "num was"],
              [html`<span title="${TYPICAL}">Typical</span>`, "num more was"],
              [html`<span title="${SLOW}">Slow</span>`, "num was"],
              [`Slow, last ${RANGES[charted]}`, "chart more"],
            ],
            listed.map(row),
          )}
          <p class="muted">
            ${found.length > MAX_LISTED && `These are the first ${MAX_LISTED} of ${found.length.toLocaleString("en")}. Search for the others.`}
            Counted by whole hours, since
            ${sinceOf(now, hours, Math.min(...all.map(({ since }) => since)))}. Small numbers are
            from the same time one week before, where the counts go back that far.
          </p>`
      }
      ${
        !listed.length &&
        html`<section class="empty">
          <h2>${text && all.length ? "Nothing found" : "No requests"}</h2>
          <p>
            ${text && all.length ? `No endpoint has “${text}” in its name or service.` : `Nothing was counted here in the last ${RANGES[range]}. Here you will see which requests are slow or fail, and whether that got worse.`}
          </p>
        </section>`
      }
      <details class="part" ${isEmpty && "open"}>
        <summary>How to send requests${project && ` of ${project.name}`}</summary>
        <p>
          In Node, with OpenTelemetry. An app with <code>import</code> needs other flags, and one
          without a handler for SIGTERM no longer stops on it. For both, and for Python, see
          <a href="https://github.com/lgtmoose/hoofbeat#traces">Traces</a> in the README. A Sentry
          SDK needs only the DSN of the project and <code>tracesSampleRate: 1</code>.
        </p>
        <pre>
npm install @opentelemetry/api @opentelemetry/auto-instrumentations-node
export OTEL_EXPORTER_OTLP_ENDPOINT=${origin}
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20${key || "<project key>"}"
export OTEL_SERVICE_NAME=shop
export OTEL_RESOURCE_ATTRIBUTES=service.version=1.2.3,deployment.environment.name=production
export OTEL_METRICS_EXPORTER=none
node --require @opentelemetry/auto-instrumentations-node/register app.js</pre>
      </details>`;
    // Seven days are a lot to read again and again.
    const isLive = hours <= 24;
    const layout = { heading: "Endpoints", body, user, at: "/endpoints" };
    return page({ ...layout, ...(isLive && { refresh: 60 }) });
  }

  async function one(user: User, id: number, params: URLSearchParams): Promise<Page | undefined> {
    const now = clock();
    const range = chosen(params, "hours", RANGES, "24");
    const order = chosen(params, "kept", KEPT, "slowest");
    const hours = Number(range);
    const found = store.traces.endpoint(id, now - (hours + 168) * HOUR);
    if (!found) return undefined;
    const { rows, place, firsts, deploys, since } = found;
    const [first, last] = [Math.floor(now / HOUR - hours), Math.floor(now / HOUR)];
    const own = rows.filter(({ hour }) => Number(hour) >= first);
    const numbers = numbersOf(own);
    const earlier =
      since < first - 168
        ? numbersOf(
            rows.filter(({ hour }) => Number(hour) >= first - 168 && Number(hour) <= last - 168),
          )
        : undefined;
    const kept = await store.traces.kept(place, first * HOUR, order, MAX_KEPT);

    // One hour is one point or two, so that has the points of a day.
    const charted = Math.max(hours, 24);
    const perHour = Map.groupBy(rows, ({ hour }) => Number(hour));
    const points = Array.from({ length: charted + 1 }, (_, index) => {
      const hour = last - index;
      const some = numbersOf(perHour.get(hour) ?? []);
      return { time: hour * HOUR, level: "ok", ...some };
    });
    const chart = (what: "requests" | "failed" | "p50" | "p95", name: string, note: string) => {
      const isTime = what === "p50" || what === "p95";
      return html`<section>
        <h3>${name}</h3>
        <small>${note}</small>
        ${draw({
          words: `${name} in each of the last ${charted} hours`,
          runs: points,
          valueOf: (point) => {
            // Before the counts begin, nobody knows.
            if (!isTime) return point.time < since * HOUR ? undefined : point[what];
            const ms = point[what];
            return ms === null ? undefined : ms / 1000;
          },
          isTime,
          ...(isTime && { say: (seconds) => about(seconds * 1000) }),
        })}
      </section>`;
    };

    const byRelease = [...Map.groupBy(own, ({ release }) => String(release))].map(
      ([release, some]) => ({
        release,
        hour: firsts.get(release) ?? last,
        deploy: deploys.get(release),
        ...numbersOf(some),
      }),
    );
    const releases = byRelease.sort((a, b) => cameAt(b) - cameAt(a));
    const compare = (index: number) => {
      const here = releases[index]!;
      const before = releaseBefore(here, releases, firsts, deploys);
      if (!before) return false;
      const than = `than ${short(before.release)}`;
      return [
        change(here, before, "p95") > 0 && html`<span class="flag worse">slower ${than}</span>`,
        change(here, before, "p95") < 0 && html`<span class="flag">faster ${than}</span>`,
        change(here, before, "failed") > 0 &&
          html`<span class="flag worse">fails more ${than}</span>`,
      ];
    };
    const { requests, failed, p50, p95 } = compared(numbers, earlier, elapsedOf(now, hours));
    const none =
      order === "failed" && numbers.requests && !numbers.failed
        ? "None of the counted requests failed in this time."
        : "None are listed here. Either no details were kept, or they are listed with another request that came in the same message, or in a longer time, as they came late.";
    const path = `/endpoints/${id}`;
    const body = html`<div class="tools">
        ${tabs("Time", choices(params, path, "hours", RANGES, range))}
        <small class="muted"
          >${[place.env && placesOf(store, {})({ project: place.project, env: place.env }), place.service].filter(Boolean).join(" · ")}</small
        >
      </div>
      <div class="numbers wide">
        ${[
          ["Slow", p95, SLOW],
          ["Typical", p50, TYPICAL],
          ["Failed", failed, "Answered with 500 or more"],
          ["Requests", requests, ""],
        ].map(
          ([words, value, title]) =>
            html`<div title="${title}">${words} <strong>${value}</strong></div>`,
        )}
      </div>
      ${
        numbers.requests || rows.length
          ? html`<div class="plots">
                ${chart("p95", "Slow", SLOW)} ${chart("p50", "Typical", TYPICAL)}
                ${chart("failed", "Failed", "How many failed in each hour. The last one isn't over")}
                ${chart("requests", "Requests", "How many came in each hour. The last one isn't over")}
              </div>
              <p class="muted">Counted by whole hours, since ${sinceOf(now, hours, since)}.</p>`
          : html`<p class="muted">Nothing was counted in this time.</p>`
      }
      ${
        releases.length > 0 &&
        html`<h2>By release</h2>
          ${table(
            "Releases",
            [
              "Release",
              ["First counted", "when more"],
              ["Requests", "num more"],
              ["Failed", "num"],
              ["Typical", "num more"],
              ["Slow", "num was"],
            ],
            releases.slice(0, MAX_RELEASES).map(
              (one, index) =>
                html`<tr>
                  <td class="full">
                    <b title="${one.release}">${short(one.release) || "Not said"}</b>
                    ${compare(index)}
                  </td>
                  <td class="when more">${soon(one.hour * HOUR)}</td>
                  <td class="num more">${one.requests.toLocaleString("en")}</td>
                  <td class="num">${share(one)}</td>
                  <td class="num more">${about(one.p50)}</td>
                  <td class="num">${about(one.p95)}</td>
                </tr>`,
            ),
          )}
          ${releases.length > MAX_RELEASES && html`<p class="muted">These are ${MAX_RELEASES} of ${releases.length}.</p>`}`
      }
      <div class="row" id="kept">
        <h2>Requests with details</h2>
        ${tabs("Which", choices(params, path, "kept", KEPT, order, "#kept"))}
      </div>
      ${
        kept.length
          ? table(
              "Requests with details",
              ["Request", ["Took", "num"], ["Release", "release"], ["When", "when"]],
              kept.map(
                (one) =>
                  html`<tr>
                    <td>
                      <span
                        class="mark ${one.failed ? "bad" : "good"}"
                        role="img"
                        title="${one.failed ? "Failed" : "Fine"}"
                      ></span>
                      <a href="/traces/${one.trace}">${one.trace.slice(0, 8)}</a>
                      ${one.failed && html`<small>failed</small>`}
                    </td>
                    <td class="num">${one.ms === null ? "–" : lasted(one.ms)}</td>
                    <td class="release">${short(one.release)}</td>
                    <td class="when">${soon(one.time)}</td>
                  </tr>`,
              ),
            )
          : html`<p>${none}</p>`
      }
      <p class="muted">
        Details are kept only of some slow and failed requests and a few others, so these may not be
        all.
      </p>`;
    return page({ heading: place.endpoint, body, user, at: "/endpoints" });
  }

  async function trace(user: User, id: string): Promise<Page | undefined> {
    let found: Awaited<ReturnType<Store["trace"]>>;
    try {
      found = await store.trace(id);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      const body = html`<p role="alert" class="bad">${error.message}</p>`;
      return page({ heading: "A trace", body, user, at: "/endpoints", status: 503 });
    }
    const { spans, cut } = found;
    if (!spans.length) return undefined;
    const all = timelineOf(spans);
    const came = await store.belongingTo(id, spans);
    const [root] = all.rows;
    const servicesOf = (what: "service" | "release" | "env") =>
      someOf(spans.flatMap((span) => span[what] ?? []));
    const length = all.to - all.from;
    const { begins, outermost, main } = all;
    // Any part of a trace can be missing, so this is only about the one that it names.
    const parent = main?.span.parent;
    const isAlone = parent && !spans.some((span) => span.id === parent);
    let [look, words] = main ? ["idle", "Didn't fail"] : ["idle", "Not known"];
    const isWhole = !cut && !all.lost && !begins.some(({ failed }) => failed);
    if (main && isWhole) [look, words] = ["good", "Fine"];
    if (main?.span.failed) [look, words] = ["bad", "Failed"];
    const aside = panel(
      "About what is here",
      html`<span class="state ${look}">${words}</span>
        ${main && html`<p>That is about ${linkTo(main, main.span.name)}.${isAlone && " What called it isn't here."}</p>`}`,
      [
        [lasted(length), "from the first to the last here"],
        [all.count.toLocaleString("en"), all.count === 1 ? "span here" : "spans here"],
      ],
      [
        ["First here", ago(all.from)],
        [
          "Project",
          someOf(
            [...new Set(spans.map(({ project }) => project))].flatMap(
              (project) => store.projectName(project) ?? [],
            ),
          ),
        ],
        ["Environment", servicesOf("env")],
        ["Services", servicesOf("service")],
        ["Release", servicesOf("release")],
        ["Trace ID", html`<code>${id}</code>`],
      ],
    );
    const first = html`${findings(all, length)}
    ${
      came.errors.length > 0 &&
      html`<h2>Errors in it</h2>
        ${table(
          "Errors",
          ["Error", ["Last seen", "when"]],
          came.errors.map(
            (issue) =>
              html`<tr>
                <td class="full"><a href="/errors/${issue.id}">${issue.title}</a></td>
                <td class="when">${soon(issue.last)}</td>
              </tr>`,
          ),
        )}
        ${came.hasMoreErrors && html`<p class="muted">There can be more.</p>`}`
    }`;
    const rest = html`<h2>Timeline</h2>
      ${missing(all, !!cut)} ${timeline(all)}
      ${
        came.events.length > 0 &&
        html`<h2>Logs and job runs in it</h2>
          ${await rows(
            came.events.map(({ trace: _, ...one }) => one),
            {},
          )}
          ${came.hasMoreEvents && html`<p class="muted">There are more.</p>`}`
      }`;
    const named = begins.length ? begins : outermost;
    const others = named.length - 1;
    const heading = `${(named[0] ?? root?.span)?.name.slice(0, 200) || "A trace"}${others > 0 ? ` and ${others} more` : ""}`;
    return page({ heading, body: split(first, aside, rest), user, at: "/endpoints" });
  }
  return { list, one, trace };
}

/** Some names, each once. */
const someOf = (all: string[]) => {
  const found = [...new Set(all)];
  const more = found.length > 5 && `and ${found.length - 5} more`;
  return [...found.slice(0, 5), more].filter(Boolean).join(", ");
};
const linkTo = ({ span, isShown }: Example, words: string) => {
  const text = html`<code>${words.slice(0, 200)}</code>`;
  return isShown ? html`<a href="#s${span.id}">${text}</a>` : text;
};

/** A text that was cut, or that is as long as one can be, can go on in two ways. */
const sameness = (what: string, isQuery: boolean) => {
  if (!isQuery) return "ran the same operation";
  return what.endsWith("…") || what.length >= 1000
    ? "ran queries that begin the same"
    : "ran the same query";
};
/** What stands out, in words. Any message of a trace can be missing, so each of these has to be true
 * of what is here. */
function findings(all: Timeline, length: number): Html {
  const { busiest, repeated, outermost, main, failed, failure } = all;
  const count = outermost.filter((span) => span.failed).length;
  const named =
    busiest &&
    linkTo({ span: busiest.span, isShown: true }, queryOf(busiest.span) ?? busiest.span.name);
  return html`<ul class="findings">
    ${
      busiest &&
      html`<li>
        ${
          busiest.count > 0 || busiest.span.request
            ? html`For <strong>${lasted(busiest.own)}</strong> of ${lasted(busiest.span.ms)} of
                ${named}, no span that is here says what ran.`
            : html`${named} ran for <strong>${lasted(busiest.own)}</strong> of ${lasted(length)}.`
        }
      </li>`
    }
    ${repeated.map(
      ({ what, isQuery, times, ms, longest }) =>
        html`<li>
          <strong>${many(times, "span")}</strong> here ${sameness(what, isQuery)}, ${lasted(ms)} in
          total: ${linkTo(longest, what)}
        </li>`,
    )}
    ${
      outermost.length > 1 &&
      count > 0 &&
      main &&
      html`<li>
        <strong
          >${count.toLocaleString("en")} of the ${outermost.length.toLocaleString("en")}</strong
        >
        outermost ${outermost[0]?.request ? "requests" : "spans"} here failed, such as
        ${linkTo(main, main.span.name)}.
      </li>`
    }
    ${
      failed > 0 &&
      html`<li>
        <strong>${many(failed, "other span")}</strong>
        here
        failed${failure && html`, such as ${linkTo(failure, queryOf(failure.span) ?? failure.span.name)}`}.
      </li>`
    }
  </ul>`;
}

/** What isn't in a timeline. */
function missing({ lost, shorter }: Timeline, isCut: boolean): Html | false {
  const all = [
    isCut &&
      "This trace has more spans than Hoofbeat keeps or reads at once. What is said here is only about those that are here.",
    lost > 0 &&
      `${many(lost, "span is", "spans are")} inside of something that didn't arrive or wasn't kept, so what is around ${lost === 1 ? "it" : "them"} is missing.`,
    shorter > 0 && `The ${many(shorter, "shortest span isn't", "shortest spans aren't")} shown.`,
  ].filter(Boolean);
  return all.length > 0 && html`<p class="note">${all.join(" ")}</p>`;
}

function timeline({ rows, from, to }: Timeline): Html {
  const length = to - from || 1;
  let room = MAX_DETAILS;
  const details = ({ span, own, inside }: Row) => {
    const { attributes, leftOut, service, release, time, ms } = span;
    const sent = Object.entries(attributes).map(([name, value]): [string, string] => [
      name,
      String(value),
    ]);
    room -= sent.reduce((sum, [name, value]) => sum + name.length + value.length, 0);
    return html`${facts([
      ["After the first here", lasted(time - from)],
      ["Took", lasted(ms)],
      ["No span here for", inside.length > 0 && own > 0 && `at least ${lasted(own)}`],
      ["Service", service ?? ""],
      ["Release", release ?? ""],
      ...(room > 0 ? sent : []),
    ])}
    ${room <= 0 && html`<p class="muted">This page is full. The API has the rest of its details.</p>`}
    ${leftOut !== undefined && html`<p class="muted">It had ${many(leftOut, "more value", "more values")} that Hoofbeat doesn't keep.</p>`}`;
  };
  const line = (row: Row, around?: string | null): Html => {
    const { span, inside, count, shorter, isOpen } = row;
    const x = (1000 * (span.time - from)) / length;
    const width = Math.max(3, (1000 * span.ms) / length);
    return html`<li>
      <details id="s${span.id}" ${isOpen && "open"}>
        <summary>
          <span class="name"
            >${queryOf(span) ?? span.name}${span.service !== around && html` <small>${span.service}</small>`}</span
          >
          <small class="inside" title="${many(count, "span")} here, inside of it"
            >${count || ""}</small
          >
          <span class="ms"
            >${span.failed && html`<b class="worse">failed</b>`} ${lasted(span.ms)}</span
          >
          <svg viewBox="0 0 1000 10" preserveAspectRatio="none" aria-hidden="true">
            <rect
              x="${Math.min(x, 997).toFixed(1)}"
              y="0"
              width="${width.toFixed(1)}"
              height="10"
              class="${span.failed ? "fail" : "ok"}"
            />
          </svg>
        </summary>
        ${
          inside.length || shorter
            ? html`<details class="says">
                  <summary aria-label="Details">i</summary>
                  ${details(row)}
                </details>
                <ul>
                  ${inside.map((one) => line(one, span.service))}
                </ul>
                ${shorter > 0 && html`<p class="says muted">And ${shorter.toLocaleString("en")} shorter.</p>`}`
            : html`<div class="says">${details(row)}</div>`
        }
      </details>
    </li>`;
  };
  return html`<div class="timeline">
    <p class="axis" aria-hidden="true">
      <span>0</span><span>${lasted(length / 2)}</span><span>${lasted(length)}</span>
    </p>
    <ul>
      ${rows.map((row) => line(row))}
    </ul>
  </div>`;
}
