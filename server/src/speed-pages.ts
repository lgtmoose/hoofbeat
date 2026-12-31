// The pages that say how fast an app's own pages are for their visitors: all of them, and one.
import { draw } from "./charts.ts";
import { filterOf, placesOf, search, table, tabs } from "./frame.ts";
import { may, type User } from "./people.ts";
import { dsnOf } from "./setup.ts";
import type { Store } from "./store.ts";
import { choices, chosen, elapsedOf, lasted, sinceOf, wasBefore } from "./trace-pages.ts";
import { cameAt, releaseBefore } from "./traces.ts";
import {
  changeOf,
  endsOf,
  verdictOf,
  VITALS,
  type Listed,
  type Speed,
  type Speeds,
  type Vital,
} from "./vitals.ts";
import { html, page, short, type Html, type Page } from "./web.ts";

const HOUR = 3_600_000;
const RANGES: Record<string, string> = { 24: "24 hours", 168: "7 days" };
const DEVICES = { all: "All devices", phone: "Phone", tablet: "Tablet", desktop: "Desktop" };
/** The most pages in the list. */
const MAX_LISTED = 100;
const VERDICTS = { good: "Good", fair: "Needs work", poor: "Poor" };
/** What each number says, and how one release differs from another. */
const WORDS: Record<Vital, { name: string; about: string; more: string; less: string }> = {
  lcp: {
    name: "Main content shown after",
    about: "Until the largest picture or text was there (LCP). Up to 2.5 s is good.",
    more: "shows slower",
    less: "shows faster",
  },
  inp: {
    name: "Answers a click after",
    about: "Until the page changed after the slowest click or key (INP). Up to 200 ms is good.",
    more: "answers slower",
    less: "answers faster",
  },
  cls: {
    name: "Layout jumps",
    about: "How much of the page moved by itself (CLS). Up to 0.1 is good.",
    more: "jumps more",
    less: "jumps less",
  },
};
const P75 = "About 75% of the loads were at this or better";
const LOADS =
  "At least this many, as a load can lack some of the numbers. Sentry's SDK can send one more than once";

/** What was counted in steps says no more than it knows. */
export const say = (vital: Vital, value: number | null) => {
  if (value === null) return "–";
  const [low, high] = endsOf(vital);
  const words = (one: number) =>
    vital === "cls" ? one.toFixed(2) : lasted(Number(one.toPrecision(2)));
  if (value < low) return `< ${words(low)}`;
  return value > high ? `> ${words(high)}` : words(value);
};
const counted = (count: number) =>
  `${count.toLocaleString("en")} ${count === 1 ? "load" : "loads"}`;
/** Never 0% or 100% when that isn't so. */
const percent = (part: number, all: number) => {
  const share = (100 * part) / all;
  if (part && share < 1) return "< 1%";
  return part < all && share > 99 ? "> 99%" : `${Math.round(share)}%`;
};

/** A number with Google's verdict as a colour and a sign. */
const judged = (vital: Vital, speed: Speed) => {
  if (!speed.count) return html`<span title="No load had this number">–</span>`;
  const look = verdictOf(vital, speed);
  const words = `${VERDICTS[look]}, of ${counted(speed.count)}`;
  return html`<span class="verdict ${look}" role="img" title="${words}"></span
    >${say(vital, speed.p75)}`;
};
const was = (vital: Vital, now: Speeds, before: Speeds | undefined) =>
  now[vital].count > 0 &&
  before &&
  before[vital].count > 0 &&
  wasBefore(changeOf(vital, now, before), say(vital, before[vital].p75));
const wasLoads = (before: Speeds | undefined, elapsed: number) =>
  before &&
  before.loads > 0 &&
  wasBefore(0, `about ${Math.round(before.loads * elapsed).toLocaleString("en")}`);

/** The heads and the cells of the numbers in a table. */
const heads = () =>
  VITALS.map((vital): [Html, string] => [
    html`<span title="${WORDS[vital].name}. ${P75}">${vital.toUpperCase()}</span>`,
    "num vital",
  ]);
const cells = (now: Speeds, before?: Speeds) =>
  VITALS.map(
    (vital) =>
      html`<td class="num vital">${judged(vital, now[vital])} ${was(vital, now, before)}</td>`,
  );

/**
 * How much a page hurts: its loads that needed work, with the poor ones twice, for its worst number.
 * The three together would count one visitor up to three times.
 */
const harmOf = (one: Speeds) =>
  Math.max(...VITALS.map((vital) => one[vital].count - one[vital].good + one[vital].poor));

/** How many of the loads were good, needed work or were poor, as one bar and in words. */
function shares({ count, good, poor }: Speed): Html {
  const parts = [
    ["good", good, "good"],
    ["fair", count - good - poor, "needed work"],
    ["poor", poor, "poor"],
  ] as const;
  const words = parts.map(([, part, name]) => `${percent(part, count)} ${name}`).join(", ");
  let left = 0;
  const bar = parts.map(([look, part]) => {
    const [x, width] = [left, (100 * part) / count];
    left += width;
    return part > 0 && html`<rect class="${look}" x="${x}" width="${width}" height="8" />`;
  });
  return html`<svg viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label="${words}">
      ${bar}
    </svg>
    <small>${words}, of ${counted(count)}</small>`;
}

export function speedPages(
  store: Store,
  clock: () => number,
  base: URL,
  soon: (time: number) => Html,
) {
  async function list(user: User, params: URLSearchParams): Promise<Page> {
    const now = clock();
    const filter = filterOf(params);
    const range = chosen(params, "hours", RANGES, "24");
    const device = chosen(params, "device", DEVICES, "all");
    const text = params.get("text")?.trim().slice(0, 200).toLowerCase() ?? "";
    const hours = Number(range);
    const only = { ...filter, ...(device !== "all" && { device }) };
    const all = await store.vitals.list(now - hours * HOUR, now, only);
    const found = all.filter((one) => one.page.toLowerCase().includes(text));
    const listed = found
      .toSorted((a, b) => harmOf(b) - harmOf(a) || b.loads - a.loads)
      .slice(0, MAX_LISTED);
    const places = placesOf(store, filter);
    const row = (one: Listed) =>
      html`<tr>
        <td>
          <a href="/speed/${one.id}?hours=${range}">${one.page}</a>
          <small class="sub">${one.env && places({ project: one.project, env: one.env })}</small>
        </td>
        ${cells(one, one.before)}
        <td class="num more was">
          ${one.loads.toLocaleString("en")} ${wasLoads(one.before, elapsedOf(now, hours))}
        </td>
      </tr>`;
    const project = store.projects().find(({ id }) => !filter.project || id === filter.project);
    // Only those who may change something get to see it.
    const key = (may(user, "member") && project?.keys.at(-1)?.key) || "<project key>";
    const dsn = project ? dsnOf(store, base, project.id, key) : "<the DSN of a project>";
    const [isFound, isNarrow] = [text && all.length, device !== "all"];
    const body = html`<div class="tools">
        ${search(params, "Search by page")}
        ${tabs("Time", choices(params, "/speed", "hours", RANGES, range))}
        ${tabs("Device", choices(params, "/speed", "device", DEVICES, device))}
      </div>
      ${
        listed.length > 0 &&
        html`${table(
            "Pages",
            ["Page", ...heads(), [html`<span title="${LOADS}">Loads</span>`, "num more was"]],
            listed.map(row),
          )}
          <p class="muted">
            ${found.length > MAX_LISTED && `These are the first ${MAX_LISTED} of ${found.length.toLocaleString("en")}. Search for the others.`}
            First are those with the most loads that weren't good, where poor ones count twice.
            About 75% of the loads were at the number or better. Counted by whole hours, since
            ${sinceOf(now, hours, Math.min(...all.map(({ since }) => since)))}. Small numbers are
            from the same time one week before, where the counts go back that far.
          </p>`
      }
      ${
        !listed.length &&
        html`<section class="empty">
          <h2>${isFound ? "Nothing found" : "No page loads"}</h2>
          <p>
            ${isFound ? `No page has “${text}” in its name.` : `Nothing was counted here${isNarrow ? ` on a ${device}` : ""} in the last ${RANGES[range]}. Here you will see how fast your pages are for their visitors, and whether that got worse.`}
          </p>
        </section>`
      }
      <details class="part" ${!all.length && !isNarrow && "open"}>
        <summary>How to measure the pages${project && ` of ${project.name}`}</summary>
        <p>In the code that runs in the browser:</p>
        <pre>
npm install hoofbeat

import { init } from "hoofbeat/browser";

init({ dsn: "${dsn}", release: "1.2.3" });</pre>
        <p>
          Sentry's browser SDK sends these numbers too, from version 11 on, with the same DSN and
          <code>tracesSampleRate: 1</code>. It must know the router of your app, or it doesn't say
          which page it was.
        </p>
      </details>`;
    // Seven days are a lot to read again and again.
    const isLive = hours <= 24;
    const layout = { heading: "Page speed", body, user, at: "/speed" };
    return page({ ...layout, ...(isLive && { refresh: 60 }) });
  }

  async function one(user: User, id: number, params: URLSearchParams): Promise<Page | undefined> {
    const now = clock();
    const range = chosen(params, "hours", RANGES, "24");
    const hours = Number(range);
    const [size, each] = hours > 24 ? [24, "day"] : [1, "hour"];
    const found = await store.vitals.one(id, now - hours * HOUR, now, size);
    if (!found) return undefined;
    const { numbers, before, since, course, count } = found;
    const last = Math.floor(now / HOUR / size);
    const points = Array.from({ length: hours / size + 1 }, (_, index) => {
      const part = last - index;
      return { time: part * size * HOUR, level: "ok", part, speeds: course.get(part) };
    });
    type Point = (typeof points)[number];
    const chart = (name: string, note: string, more: object, valueOf: (one: Point) => unknown) =>
      html`<section>
        <h3>${name}</h3>
        <small>${note}</small>
        ${draw({
          words: `${name} in each of the last ${points.length} ${each}s`,
          runs: points,
          valueOf: (one) => valueOf(one) as number | undefined,
          isTime: false,
          ...more,
        })}
      </section>`;
    const charts = VITALS.map((vital) => {
      const unit = vital === "cls" ? 1 : 1000;
      const more = {
        isTime: unit > 1,
        say: (value: number, isLine: boolean) =>
          isLine ? lasted(value * unit) : say(vital, value * unit),
      };
      return chart(WORDS[vital].name, P75, more, ({ speeds }) => {
        const value = speeds?.[vital].p75 ?? undefined;
        return value === undefined ? undefined : value / unit;
      });
    });

    const releases = found.releases.sort((a, b) => cameAt(b) - cameAt(a));
    const compare = (index: number) => {
      const here = releases[index]!;
      const old = releaseBefore(here, releases, found.firsts, found.deploys);
      return VITALS.map((vital) => {
        const way = old ? changeOf(vital, here, old) : 0;
        const { more, less } = WORDS[vital];
        const than = `than ${short(old?.release ?? "")}`;
        if (way > 0) return html`<span class="flag worse">${more} ${than}</span>`;
        return way < 0 && html`<span class="flag">${less} ${than}</span>`;
      });
    };
    const loadsOf = (one: Speeds) =>
      html`<td class="num more">${one.loads.toLocaleString("en")}</td>`;
    const place = { project: found.project, env: found.env ?? "" };
    const body = html`<div class="tools">
        ${tabs("Time", choices(params, `/speed/${id}`, "hours", RANGES, range))}
        <small class="muted">${place.env && placesOf(store, {})(place)}</small>
      </div>
      <div class="numbers speeds">
        ${VITALS.map((vital) => {
          const speed = numbers[vital];
          const { name, about } = WORDS[vital];
          return html`<section>
            ${name}
            <strong title="${P75}">${judged(vital, speed)}</strong>
            ${speed.count > 0 && html`<small>${VERDICTS[verdictOf(vital, speed)]}</small>`}
            ${was(vital, numbers, before)} ${speed.count > 0 && shares(speed)}
            <small class="block">${about}</small>
          </section>`;
        })}
      </div>
      ${
        numbers.loads || course.size
          ? html`<div class="plots">
                ${charts}
                ${chart(
                  "Loads",
                  `How many came in each ${each}. The last one isn't over`,
                  {},
                  ({ part, speeds }) => {
                    // Before the counts begin, nobody knows.
                    if (speeds) return speeds.loads;
                    return (part + 1) * size > since ? 0 : undefined;
                  },
                )}
              </div>
              <p class="muted">
                Counted by whole hours, since ${sinceOf(now, hours, since)}.
                ${hours > 24 && "In the charts, each day is a whole one in UTC, so the first can begin earlier."}
              </p>`
          : html`<p class="muted">Nothing was counted in this time.</p>`
      }
      ${
        found.devices.length > 0 &&
        html`<h2>By device</h2>
          ${table(
            "Devices",
            ["Device", ...heads(), ["Loads", "num more"]],
            found.devices
              .sort((a, b) => b.loads - a.loads)
              .map(
                (one) =>
                  html`<tr>
                    <td><b>${DEVICES[one.device as keyof typeof DEVICES]}</b></td>
                    ${cells(one)} ${loadsOf(one)}
                  </tr>`,
              ),
          )}`
      }
      ${
        releases.length > 0 &&
        html`<h2>By release</h2>
          ${table(
            "Releases",
            ["Release", ["First counted", "when more"], ...heads(), ["Loads", "num more"]],
            releases.map((one, index) => {
              const came = cameAt(one);
              return html`<tr>
                <td class="full">
                  <b title="${one.release}">${short(one.release) || "Not said"}</b>
                  ${compare(index)}
                  ${came !== one.hour * HOUR && html`<small class="sub">Deployed ${soon(came)}</small>`}
                </td>
                <td class="when more">${soon(one.hour * HOUR)}</td>
                ${cells(one)} ${loadsOf(one)}
              </tr>`;
            }),
          )}
          ${count > releases.length && html`<p class="muted">These are the newest one and those with the most loads, of ${count.toLocaleString("en")}.</p>`}`
      }`;
    return page({ heading: found.page, body, user, at: "/speed" });
  }

  return { list, one };
}
