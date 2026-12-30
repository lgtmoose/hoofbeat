// The pages that say what is slow and why: the endpoints, one of them, and one trace as a timeline.
import { draw } from "./charts.ts";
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
import { queryOf, timelineOf, type Row, type Timeline } from "./timeline.ts";
import { change, numbersOf, type Course, type Endpoint, type Numbers } from "./traces.ts";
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

/** 0.4 ms, 91 ms, 1.4 s. */
export const lasted = (ms: number) => {
  if (ms < 1) return `${Number(ms.toPrecision(1))} ms`;
  if (ms < 1000) return `${Number(ms.toPrecision(ms < 100 ? 2 : 3))} ms`;
  return ms < 59_950
    ? `${Number((ms / 1000).toPrecision(ms < 10_000 ? 2 : 3))} s`
    : took(ms / 1000);
};
/** What was counted in steps says no more than it knows. */
const about = (ms: number | null) => {
  if (ms === null) return "–";
  if (ms < 1) return "< 1 ms";
  return ms > 47_000 ? "> 46 s" : lasted(Number(ms.toPrecision(2)));
};
const share = ({ failed, requests }: Numbers) => {
  if (!requests) return "–";
  const percent = (100 * failed) / requests;
  if (percent > 0 && percent < 0.1) return "< 0.1%";
  return `${Number(percent.toFixed(percent < 10 ? 1 : 0))}%`;
};
const many = (count: number, one: string, more = `${one}s`) =>
  `${count.toLocaleString("en")} ${count === 1 ? one : more}`;

export function tracePages(
  store: Store,
  clock: () => number,
  origin: string,
  { ago, soon }: { ago: (time: number) => Html; soon: (time: number) => Html },
) {
  /** One of some values in the address, or the first. */
  const chosen = <T extends object>(
    params: URLSearchParams,
    name: string,
    all: T,
    usual: string,
  ) => {
    const given = params.get(name) ?? "";
    return (Object.hasOwn(all, given) ? given : usual) as keyof T & string;
  };
  const choices = (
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
  /** What a number was one week before, and whether that is worth a look. */
  const was = (
    now: Numbers,
    before: Numbers | undefined,
    what: "requests" | "failed" | "p50" | "p95",
    words: string,
  ) => {
    if (!before?.requests) return false;
    const way = what === "requests" ? 0 : change(now, before, what);
    const look = ["", "worse", "better"].at(way);
    const sign = ["", "↑ ", "↓ "].at(way);
    const title = way && `${way > 0 ? "Worse" : "Better"} than one week before`;
    return html`<small class="sub ${look}" title="${title || "One week before"}"
      >${sign}was ${words}</small
    >`;
  };
  /** The four numbers with those of one week before. The requests then ran for whole hours. */
  const compared = (now: Numbers, before: Numbers | undefined, elapsed: number) => {
    const n = before && Math.round(before.requests * elapsed);
    return {
      requests: html`${now.requests.toLocaleString("en")}
      ${was(now, before, "requests", (n ?? 0).toLocaleString("en"))}`,
      failed: html`${share(now)} ${was(now, before, "failed", before ? share(before) : "")}`,
      p50: html`${about(now.p50)} ${was(now, before, "p50", before ? about(before.p50) : "")}`,
      p95: html`${about(now.p95)} ${was(now, before, "p95", before ? about(before.p95) : "")}`,
    };
  };
  const elapsedOf = (now: number, hours: number) => {
    const whole = Math.floor(now / HOUR) - Math.floor(now / HOUR - hours) + 1;
    return (now / HOUR - Math.floor(now / HOUR - hours)) / whole;
  };
  const sinceOf = (now: number, hours: number) => {
    const iso = new Date(Math.floor(now / HOUR - hours) * HOUR).toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
  };

  /** How slow an endpoint was over time. */
  function trend(course: Course | undefined, first: number, last: number) {
    const all = Array.from({ length: last - first + 1 }, (_, index) => course?.get(first + index));
    const times = all.flatMap((one) => one?.p95 ?? []);
    const most = Math.max(...times);
    const words = times.length
      ? `Slow requests took from ${about(Math.min(...times))} to ${about(most)}. Red is where 5% or more failed.`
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
              [html`<span title="Its share of the time of all requests">Share</span>`, "num more"],
              ["Requests", "num more was"],
              ["Failed", "num was"],
              [html`<span title="Half of the requests were faster">Typical</span>`, "num more was"],
              [html`<span title="95% of the requests were faster">Slow</span>`, "num was"],
              [`Slow, last ${RANGES[charted]}`, "chart more"],
            ],
            listed.map(row),
          )}
          <p class="muted">
            ${found.length > MAX_LISTED && `These are the first ${MAX_LISTED} of ${found.length.toLocaleString("en")}. Search for the others.`}
            Counted by whole hours, since ${sinceOf(now, hours)}. Small numbers are from the same
            time one week before.
          </p>`
      }
      ${
        !listed.length &&
        html`<section class="empty">
          <h2>${text && all.length ? "Nothing found" : "No requests"}</h2>
          <p>
            ${text && all.length ? `No endpoint has “${text}” in its name or service.` : `Nothing was sent here in the last ${RANGES[range]}. Here you will see which requests are slow or fail, and whether that got worse.`}
          </p>
        </section>`
      }
      <details class="part" ${isEmpty && "open"}>
        <summary>How to send requests${project && ` of ${project.name}`}</summary>
        <p>
          In Node, with OpenTelemetry and nothing to change in the code. A Sentry SDK needs only the
          DSN of the project and <code>tracesSampleRate: 1</code>.
        </p>
        <pre>
npm install @opentelemetry/api @opentelemetry/auto-instrumentations-node
export OTEL_SERVICE_NAME=shop OTEL_METRICS_EXPORTER=none OTEL_EXPORTER_OTLP_ENDPOINT=${origin} OTEL_EXPORTER_OTLP_PROTOCOL=http/json OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20${key || "<project key>"}"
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
    const { rows, place, firsts } = found;
    const [first, last] = [Math.floor(now / HOUR - hours), Math.floor(now / HOUR)];
    const own = rows.filter(({ hour }) => Number(hour) >= first);
    const numbers = numbersOf(own);
    const earlier = numbersOf(
      rows.filter(({ hour }) => Number(hour) >= first - 168 && Number(hour) <= last - 168),
    );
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
            if (!isTime) return point[what];
            const ms = point[what];
            return ms === null ? undefined : ms / 1000;
          },
          isTime,
        })}
      </section>`;
    };

    const byRelease = [...Map.groupBy(own, ({ release }) => String(release))].map(
      ([release, some]) => ({
        release,
        since: (firsts.get(release) ?? last) * HOUR,
        ...numbersOf(some),
      }),
    );
    const releases = byRelease.sort((a, b) => b.since - a.since);
    const compare = (index: number) => {
      const [here, before] = [releases[index]!, releases[index + 1]];
      if (!before) return false;
      const than = `than ${short(before.release) || "without a release"}`;
      return [
        change(here, before, "p95") > 0 && html`<span class="flag worse">slower ${than}</span>`,
        change(here, before, "p95") < 0 && html`<span class="flag">faster ${than}</span>`,
        change(here, before, "failed") > 0 &&
          html`<span class="flag worse">fails more ${than}</span>`,
      ];
    };
    const { requests, failed, p50, p95 } = compared(numbers, earlier, elapsedOf(now, hours));
    const path = `/endpoints/${id}`;
    const body = html`<div class="tools">
        ${tabs("Time", choices(params, path, "hours", RANGES, range))}
        <small class="muted"
          >${[place.env && placesOf(store, {})({ project: place.project, env: place.env }), place.service].filter(Boolean).join(" · ")}</small
        >
      </div>
      <div class="numbers wide">
        ${[
          ["Slow", p95, "95% of the requests were faster"],
          ["Typical", p50, "Half of the requests were faster"],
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
              ${chart("p95", "Slow", "95% of the requests were faster")}
              ${chart("p50", "Typical", "Half of the requests were faster")}
              ${chart("failed", "Failed", "Requests that were answered with 500 or more")}
              ${chart("requests", "Requests", "All of them, in each hour")}
            </div>`
          : html`<p class="muted">Nothing was counted in this time.</p>`
      }
      ${
        releases.length > 0 &&
        html`<h2>By release</h2>
          ${table(
            "Releases",
            [
              "Release",
              ["First seen", "when more"],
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
                  <td class="when more">${soon(one.since)}</td>
                  <td class="num more">${one.requests.toLocaleString("en")}</td>
                  <td class="num">${share(one)}</td>
                  <td class="num more">${about(one.p50)}</td>
                  <td class="num">${about(one.p95)}</td>
                </tr>`,
            ),
          )}`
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
          : html`<p class="muted">
              ${order === "failed" ? "None failed" : "None were kept"} in this time. Details are
              kept only of slow and failed requests and a few others.
            </p>`
      }`;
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
    const errors = await store.errorsOf(id, all.from, all.to);
    const [root] = all.rows;
    const servicesOf = (what: "service" | "release" | "env") =>
      [...new Set(spans.flatMap((span) => span[what] ?? []))].slice(0, 5).join(", ");
    const length = all.to - all.from;
    const aside = panel(
      "About this trace",
      html`<span class="state ${root?.span.failed ? "bad" : "good"}"
        >${root?.span.failed ? "Failed" : "Fine"}</span
      >`,
      [
        [lasted(length), "in all"],
        [all.count.toLocaleString("en"), all.count === 1 ? "span" : "spans"],
      ],
      [
        ["Began", ago(all.from)],
        ["Project", store.projectName(root?.span.project ?? 0)],
        ["Environment", servicesOf("env")],
        ["Services", servicesOf("service")],
        ["Release", servicesOf("release")],
        ["Trace ID", html`<code>${id}</code>`],
      ],
    );
    const first = html`${findings(all, length)}
    ${
      errors.length > 0 &&
      html`<h2>Errors in it</h2>
        ${table(
          "Errors",
          ["Error", ["Last seen", "when"]],
          errors.map(
            (issue) =>
              html`<tr>
                <td class="full"><a href="/errors/${issue.id}">${issue.title}</a></td>
                <td class="when">${soon(issue.last)}</td>
              </tr>`,
          ),
        )}`
    }`;
    const rest = html`<h2>Timeline</h2>
      ${missing(all, !!cut)} ${timeline(all)}`;
    const heading = root?.span.name.slice(0, 200) || "A trace";
    return page({ heading, body: split(first, aside, rest), user, at: "/endpoints" });
  }
  return { list, one, trace };
}

const linkTo = ({ id }: { id: string }, words: string) =>
  html`<a href="#s${id}"><code>${words.slice(0, 200)}</code></a>`;

/** What stands out, in words. */
function findings({ busiest, repeated, failed, firstFailed }: Timeline, length: number): Html {
  const isMost = busiest && busiest.own > length / 2;
  return html`<ul class="findings">
    ${
      busiest &&
      html`<li>
        ${isMost ? "Most of the time is in" : "The longest that one thing took by itself is"}
        ${linkTo(busiest.span, queryOf(busiest.span) ?? busiest.span.name)}${isMost && " itself"}:
        <strong>${lasted(busiest.own)}</strong> of ${lasted(length)}.
        ${busiest.inside.length > 0 && "Nothing inside of it says what it did then."}
      </li>`
    }
    ${repeated.map(
      ({ query, times, ms, longest }) =>
        html`<li>
          ${query.endsWith("…") ? "Queries that begin the same ran" : "The same query ran"}
          <strong>${times.toLocaleString("en")} times</strong>, ${lasted(ms)} in total:
          ${linkTo(longest, query)}
        </li>`,
    )}
    ${
      failed > 0 &&
      html`<li>
        <strong>${many(failed, "other span")}</strong>
        failed${firstFailed && html`, first ${linkTo(firstFailed, queryOf(firstFailed) ?? firstFailed.name)}`}.
      </li>`
    }
  </ul>`;
}

/** What isn't in a timeline. */
function missing({ lost, shorter }: Timeline, isCut: boolean): Html | false {
  const all = [
    isCut && "This trace has more spans than Hoofbeat reads at once.",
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
      ["Began after", lasted(time - from)],
      ["Took", lasted(ms)],
      ["By itself", inside.length > 0 && lasted(Math.max(0, own))],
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
          <small class="inside" title="${many(count, "span")} inside of it">${count || ""}</small>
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
