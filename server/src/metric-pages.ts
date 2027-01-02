// The pages of what apps measure themselves: all metrics, and one of them over time and by a label.
import { draw } from "./charts.ts";
import { filterOf, menu, placesOf, search, table, tabs } from "./frame.ts";
import {
  firstOf,
  isOver,
  labelsIn,
  merge,
  numbersOf,
  PART,
  splitBy,
  STATS,
  type Kind,
  type LabelSet,
  type Metric,
  type Point,
} from "./metrics.ts";
import { may, type User } from "./people.ts";
import type { Store } from "./store.ts";
import { choices, chosen, lasted } from "./trace-pages.ts";
import { html, page, spark, type Html, type Page } from "./web.ts";

const RANGES: Record<string, string> = { 1: "1 hour", 24: "24 hours", 168: "7 days" };
const MAX_LISTED = 100;
/** The most values of a label that are told, and the most that get a chart. */
const MAX_VALUES = 100;
const MAX_CHARTS = 12;

/** Milliseconds in what OpenTelemetry calls these units. */
const TIMES: Record<string, number> = { ms: 1, s: 1000 };
const SIZES = ["B", "kB", "MB", "GB", "TB"];
const short = (value: number) =>
  Math.abs(value) < 1e15
    ? value.toLocaleString("en", { maximumSignificantDigits: Math.abs(value) < 1000 ? 3 : 6 })
    : String(Number(value.toPrecision(3)));
/** A number in the unit of its metric. */
function say(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined) return "–";
  const ms = Object.hasOwn(TIMES, unit) ? value * TIMES[unit]! : -1;
  if (ms >= 0 && ms < 1e15) return lasted(ms);
  if (unit === "By" && Math.abs(value) < 1e18) {
    const step = Math.min(Math.floor(Math.log10(Math.abs(value) || 1) / 3), SIZES.length - 1);
    return `${short(value / 1000 ** Math.max(0, step))} ${SIZES[Math.max(0, step)]}`;
  }
  // "1" is no unit, and {order} is only a note.
  return /^(1|\{.*\})?$/.test(unit) ? short(value) : `${short(value)} ${unit}`;
}
const wordsOf = (kind: Kind): Record<string, string> => STATS[kind];
/** What nobody sent of these is 0. Of the others, nobody knows it. */
const isCount = (kind: Kind, stat: string) => kind === "counter" || stat === "count";
const sumOf = (course: Map<number, Point>) => (course.size ? merge(course.values()) : undefined);
/** One number of all that came in a time. */
function told({ kind, unit }: Pick<Metric, "kind" | "unit">, all: Point | undefined, stat: string) {
  const over = all && isOver(all, stat) ? "over " : "";
  return `${over}${say(numbersOf(kind, all)[stat], stat === "count" ? "" : unit)}`;
}
const many = (count: number, one: string) =>
  `${count.toLocaleString("en")} ${one}${count === 1 ? "" : "s"}`;

export function metricPages(store: Store, clock: () => number, origin: string) {
  async function list(user: User, params: URLSearchParams): Promise<Page> {
    const now = clock();
    const filter = filterOf(params);
    const range = chosen(params, "hours", RANGES, "24");
    const hours = Number(range);
    const text = params.get("text")?.trim().slice(0, 200).toLowerCase() ?? "";
    // About as many bars for each.
    const size = { 1: 1, 24: 12 }[hours] ?? 72;
    const read = hours < 24 ? 1 : 12;
    const last = Math.floor(now / PART);
    const first = firstOf(now, hours);
    const all = store.metrics.list(first * PART, filter, now);
    const start = Math.floor(first / size);
    const found = all.filter(({ name, service }) =>
      `${name} ${service}`.toLowerCase().includes(text),
    );
    const places = placesOf(store, filter);
    const row = async ({ id, kind, unit, name, service, sets, ...place }: Metric) => {
      const course = await store.metrics.course(sets, first, last, read);
      const bars = Map.groupBy(course, ([part]) => Math.floor((part * read) / size));
      const [stat = "", words = ""] = Object.entries(STATS[kind])[0] ?? [];
      const values = Array.from({ length: Math.floor(last / size) - start + 1 }, (_, index) => {
        const points = bars.get(start + index)?.map(([, point]) => point);
        return points && numbersOf(kind, merge(points))[stat];
      });
      const known = values.filter((value) => typeof value === "number");
      const [low, high] = [Math.min(0, ...known), Math.max(0, ...known)];
      const marks = values.map((value) =>
        typeof value === "number"
          ? { look: "ok" as const, height: (value - low) / (high - low || 1) }
          : { look: "none" as const, height: 0 },
      );
      return html`<tr>
        <td>
          <a href="/metrics/${id}?hours=${range}">${name}</a>
          <small class="sub">${[places(place), service].filter(Boolean).join(" · ")}</small>
        </td>
        <td class="num more">${many(sets.length, "set")}</td>
        <td class="num amount">
          ${told({ kind, unit }, sumOf(course), stat)} <small class="sub">${words}</small>
        </td>
        <td class="chart more">
          ${spark(known.length ? `${words}, up to ${say(Math.max(...known), unit)} at a time` : "Nothing to show", marks)}
        </td>
      </tr>`;
    };
    const rows: Html[] = [];
    for (const metric of found.slice(0, MAX_LISTED)) rows.push(await row(metric));
    const project = store.projects().find(({ id }) => !filter.project || id === filter.project);
    // Only those who may change something get to see it.
    const key = may(user, "member") && project?.keys.at(-1)?.key;
    const body = html`<div class="tools">
        ${search(params, "Search by name or service")}
        ${tabs("Time", choices(params, "/metrics", "hours", RANGES, range))}
      </div>
      ${
        rows.length > 0 &&
        html`${table(
          "Metrics",
          [
            "Metric",
            [html`<span title="How many sets of labels it has">Labels</span>`, "num more"],
            [`In ${RANGES[range]}`, "num amount"],
            ["Over time", "chart more"],
          ],
          rows,
        )}
        ${found.length > MAX_LISTED && html`<p class="muted">These are the first ${MAX_LISTED} of ${found.length.toLocaleString("en")}. Search for the others.</p>`}`
      }
      ${
        !rows.length &&
        html`<section class="empty">
          <h2>${text && all.length ? "Nothing found" : "No metrics"}</h2>
          <p>
            ${text && all.length ? `No metric has “${text}” in its name or service.` : `No metric came in the last ${RANGES[range]}. Here you will see the numbers that your apps measure themselves, such as orders or the size of a queue.`}
          </p>
        </section>`
      }
      <details class="part" ${!all.length && "open"}>
        <summary>How to send metrics${project && ` of ${project.name}`}</summary>
        <p>
          With OpenTelemetry, as JSON. For Node and Python, see
          <a href="https://github.com/lgtmoose/hoofbeat#metrics">Metrics</a> in the README.
        </p>
        <pre>
export OTEL_EXPORTER_OTLP_ENDPOINT=${origin}
export OTEL_EXPORTER_OTLP_PROTOCOL=http/json
export OTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20${key || "<project key>"}"
export OTEL_SERVICE_NAME=shop
export OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production</pre>
      </details>`;
    // Seven days are a lot to read again and again.
    const layout = { heading: "Metrics", body, user, at: "/metrics" };
    return page({ ...layout, ...(hours <= 24 && { refresh: 60 }) });
  }

  async function one(user: User, id: number, params: URLSearchParams): Promise<Page | undefined> {
    const now = clock();
    const range = chosen(params, "hours", RANGES, "24");
    const hours = Number(range);
    const label = params.get("label")?.slice(0, 201) || undefined;
    const [size, each] = hours > 24 ? [12, "hour"] : [1, "5 minutes"];
    const last = Math.floor(now / PART);
    const first = firstOf(now, hours);
    const found = store.metrics.one(id, first * PART, label, now);
    if (!found) return undefined;
    const { metric, places, sets } = found;
    const { kind, unit, name, project, env, service } = metric;
    const path = `/metrics/${id}`;
    const to = (changes: Record<string, string | undefined>, at = path) => {
      const query = new URLSearchParams(params);
      for (const [key, value] of Object.entries(changes))
        if (value === undefined) query.delete(key);
        else query.set(key, value);
      return `${at}?${query.toString()}`;
    };
    const names = labelsIn(metric.sets);
    const by = names.find((one) => one === params.get("by"));
    const words = wordsOf(kind);
    const stat = chosen(params, "stat", words, Object.keys(words)[0]!);

    const courseOf = (some: LabelSet[]) => store.metrics.course(some, first, last, size);
    const chart = (title: Html | string, course: Map<number, Point>, stat: string) => {
      const inTime = Object.hasOwn(TIMES, unit) && stat !== "count" ? TIMES[unit]! / 1000 : 0;
      const shown = stat === "count" ? "" : unit;
      const runs = Array.from({ length: (last - first) / size + 1 }, (_, index) => {
        const part = Math.floor(last / size) - index;
        const value = numbersOf(kind, course.get(part))[stat];
        // Counts are stored only when something came.
        const isKnown = course.has(part) || isCount(kind, stat);
        return { time: part * size * PART, level: "ok", value: isKnown ? value : undefined };
      });
      return html`<section>
        <h3>${title}</h3>
        <small
          >${by && `${words[stat]}: `}${told(metric, sumOf(course), stat)} in
          ${RANGES[range]}</small
        >
        ${draw({
          words: `${words[stat]} of ${name} in every ${each}`,
          runs,
          valueOf: ({ value }) => (typeof value === "number" ? value * (inTime || 1) : undefined),
          isTime: inTime > 0,
          say: (value) => say(value / (inTime || 1), shown),
        })}
      </section>`;
    };

    const whole = by ? undefined : await courseOf(sets);
    const parts: { value: string; course: Map<number, Point>; all: Point | undefined }[] = [];
    for (const [value, some] of by ? splitBy(sets, by) : []) {
      const course = await courseOf(some);
      parts.push({ value, course, all: sumOf(course) });
    }
    const sizeOf = ({ all }: (typeof parts)[0]) =>
      (kind === "gauge"
        ? numbersOf(kind, all)[stat]
        : all?.[kind === "counter" ? "sum" : "count"]) ?? -Infinity;
    parts.sort((a, b) => sizeOf(b) - sizeOf(a));
    // A phone has room for one.
    const look = (one: string) => (one === stat ? "num amount" : "num amount more");
    // There is room for one label only, and another one would show other numbers.
    const link = (value: string) =>
      value && label === undefined
        ? html`<a href="${to({ label: `${by}=${value}`, by: undefined })}">${value}</a>`
        : value || "Not said";

    const all = placesOf(store, {}, false);
    // With its kind and unit when it was sent there with several.
    const placeName = ({ project, env, service, kind, unit }: Metric) => {
      const isSame = (one: Metric) =>
        one.project === project && one.env === env && one.service === service;
      const own = places.filter(isSame).length > 1 && `${kind}${unit && ` in ${unit}`}`;
      return [all({ project, env }), service, own].filter(Boolean).join(" · ");
    };
    const watched = new URLSearchParams({
      name,
      service,
      ...(label && { label }),
      kind,
      unit,
      stat,
    });
    const check = new URLSearchParams({
      kind: "metric",
      url: `metric:?${watched.toString()}`,
      env,
      project: String(project),
    });
    const body = html`<div class="tools">
        ${tabs("Time", choices(params, path, "hours", RANGES, range))}
        ${
          places.length > 1
            ? menu(
                placeName(metric),
                places
                  .slice(0, MAX_LISTED)
                  .map(
                    (one) =>
                      html`<a
                        href="${to({ label: undefined, env: one.env }, `/metrics/${one.id}`)}"
                        ${placeName(one) === placeName(metric) && html`aria-current="true"`}
                        >${placeName(one)}</a
                      >`,
                  ),
              )
            : html`<small class="muted">${placeName(metric)}</small>`
        }
        ${
          names.length > 0 &&
          menu(by ? `By ${by}` : "Split by a label", [
            html`<a href="${to({ by: undefined })}" ${!by && html`aria-current="true"`}
              >Together</a
            >`,
            ...names.map(
              (one) =>
                html`<a href="${to({ by: one })}" ${one === by && html`aria-current="true"`}
                  >${one}</a
                >`,
            ),
          ])
        }
        ${label !== undefined && html`<a class="button quiet" href="${to({ label: undefined })}" title="Show all">Only ${label} ✕</a>`}
        ${
          Object.keys(words).length > 1 &&
          by &&
          tabs("What", choices(params, path, "stat", words, stat))
        }
      </div>
      ${
        sets.length > 0
          ? html`<div class="plots">
                ${whole && Object.entries(words).map(([one, title]) => chart(title, whole, one))}
                ${parts.slice(0, MAX_CHARTS).map(({ value, course }) => chart(html`${link(value)}`, course, stat))}
              </div>
              <p class="muted">
                Each point is ${size > 1 ? "one hour" : "5 minutes"} in UTC. The last one isn't
                over.
                ${may(user, "member") && html`<a href="/checks?${check.toString()}#new">Tell me when it is too high or too low</a>`}
              </p>`
          : html`<p class="muted">Nothing came in this time.</p>`
      }
      ${
        metric.leftOut.length > 0 &&
        html`<p class="note">
          ${metric.leftOut.join(", ")} had too many values, so
          ${metric.leftOut.length > 1 ? "these labels are" : "this label is"} left out for a week.
        </p>`
      }
      ${
        by &&
        parts.length > 0 &&
        html`${table(
          `By ${by}`,
          [
            by,
            ...Object.entries(words).map(([one, title]): [string, string] => [title, look(one)]),
          ],
          parts.slice(0, MAX_VALUES).map(({ value, all }) => {
            return html`<tr>
              <td>${link(value)}</td>
              ${Object.keys(words).map((one) => html`<td class="${look(one)}">${told(metric, all, one)}</td>`)}
            </tr>`;
          }),
        )}
        ${parts.length > MAX_CHARTS && html`<p class="muted">The first ${MAX_CHARTS} of ${parts.length} values have a chart${parts.length > MAX_VALUES && `, and the first ${MAX_VALUES} are listed`}.</p>`}`
      }`;
    return page({ heading: name, body, user, at: "/metrics" });
  }

  return { list, one };
}
