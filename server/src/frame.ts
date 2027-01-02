// What all pages share: the side bar with its icons and counts, tables, menus and lists of facts.
import { may, type User } from "./people.ts";
import { sameEnv, type Filter, type Store } from "./store.ts";
import { html, type Html } from "./web.ts";

/** Drawn on 16 by 16, with one kind of line. */
const ICONS = {
  jobs: "M1.5 8.5h3l2-5 3 9 2-4h3",
  errors: "M8 1.8 14.6 13.4H1.4zM8 6.3v3.2M8 11.4v.2",
  endpoints: "M1.8 3.5h7M4.8 8h6.5M8.2 12.5h6",
  speed: "M2.6 12.6a6.3 6.3 0 1 1 10.8 0M8 9.5l2.8-3.6",
  metrics: "M1.8 13.5h12.4M2.5 10l3.2-4 3 2.4L13.5 2.5",
  checks:
    "M8 1.7a6.3 6.3 0 1 0 0 12.6A6.3 6.3 0 0 0 8 1.7M1.8 8h12.4M8 1.7c-4 4-4 8.6 0 12.6 4-4 4-8.6 0-12.6",
  alerts:
    "M8 1.8c-2.6 0-4.2 1.9-4.2 4.3 0 3.5-1.5 4.7-1.5 5.4h11.4c0-.7-1.5-1.9-1.5-5.4 0-2.4-1.6-4.3-4.2-4.3M6.6 13.9h2.8",
  releases: "M8 1.7 13.7 4.9v6.2L8 14.3 2.3 11.1V4.9zM2.5 5 8 8.1 13.5 5M8 8.1v6",
  events: "M2 3.5h12M2 8h12M2 12.5h7",
  projects: "M1.8 12.7V3.3h4.4l1.5 1.9h6.5v7.5z",
  channels: "M2 6.3v3.4h2.5l5 3V3.3l-5 3zM12 5.7c1.3 1.2 1.3 3.4 0 4.6",
  people:
    "M6 7.5a2.6 2.6 0 1 0 0-5.2 2.6 2.6 0 0 0 0 5.2M1.3 13.5c0-2.4 2-4 4.7-4s4.7 1.6 4.7 4M10.7 2.6a2.6 2.6 0 0 1 0 4.7M12.3 9.9c1.5.6 2.4 1.9 2.4 3.6",
  activity: "M8 1.7a6.3 6.3 0 1 0 0 12.6A6.3 6.3 0 0 0 8 1.7M8 4.5V8l2.5 1.5",
  status: "M2 13.5V9.5M6 13.5V6M10 13.5V8M14 13.5V2.5",
  more: "M3 8h.1M8 8h.1M13 8h.1",
  search: "M7 2a5 5 0 1 0 0 10A5 5 0 0 0 7 2M10.7 10.7 14.2 14.2",
};
export const icon = (name: keyof typeof ICONS) =>
  html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="${ICONS[name]}" /></svg>`;

type Head = string | [words: string | Html, look: string];
/** A list with column heads. A click anywhere in a row opens its first link. */
export const table = (name: string, heads: (Head | false)[], rows: (Html | false)[]) =>
  html`<table class="list" aria-label="${name}">
    <thead>
      <tr>
        ${heads.map((head) => {
          const [words, look] = Array.isArray(head) ? head : [head, ""];
          return head !== false && html`<th scope="col" class="${look}">${words}</th>`;
        })}
      </tr>
    </thead>
    <tbody>
      ${rows}
    </tbody>
  </table>`;

/** Names with their values, below each other. What has no value is left out. */
export const facts = (all: [name: string, value: Html | string | number | false | undefined][]) =>
  html`<dl class="props">
    ${all.map(
      ([name, value]) =>
        value !== false &&
        value !== undefined &&
        value !== "" &&
        html`<div>
          <dt>${name}</dt>
          <dd>${value}</dd>
        </div>`,
    )}
  </dl>`;

type Fact = Parameters<typeof facts>[0];
/** What one thing is: its state, a few big numbers and facts. It stays in sight next to the rest. */
export const panel = (
  name: string,
  state: Html,
  numbers: [value: string | number | false, words: string, title?: string][],
  all: Fact,
) => {
  const known = numbers.filter(([value]) => value);
  return html`<aside class="about" aria-label="${name}">
    ${state}
    ${
      known.length > 0 &&
      html`<div class="numbers">
        ${known.map(([value, words, title]) => html`<div title="${title}"><strong>${value}</strong> ${words}</div>`)}
      </div>`
    }
    ${facts(all)}
  </aside>`;
};
/** The page of one thing. On a phone, the panel is after the first part. */
export const split = (first: Html | false, about: Html, rest: Html) =>
  html`<div class="split">
    ${first && html`<div>${first}</div>`} ${about}
    <div>${rest}</div>
  </div>`;

/** One of a few things that can be changed where they are listed, such as a person or a key. */
export const item = (
  name: Html | string,
  note: Html | string,
  buttons?: Html | false,
  more?: Html | false,
) =>
  html`<li>
    <div>
      ${typeof name === "string" ? html`<strong>${name}</strong>` : name}
      <small class="block">${note}</small>
    </div>
    ${buttons} ${more && html`<div class="all">${more}</div>`}
  </li>`;
export const items = (all: Html[]) =>
  all.length > 0 &&
  html`<ul class="items">
    ${all}
  </ul>`;

/** A button that opens more buttons. */
export const menu = (words: string, inside: Html | Html[]) =>
  html`<details class="menu">
    <summary>${words}</summary>
    <div>${inside}</div>
  </details>`;

export interface Choice {
  to: string;
  words: string;
  count?: number | undefined;
  here: boolean;
}
/** The choices of a list, of which one is on. */
export const tabs = (name: string, all: Choice[]) =>
  html`<nav aria-label="${name}">
    ${all.map(
      ({ to, words, count, here }) =>
        html`<a href="${to}" ${here && html`aria-current="page"`}
          >${words}${count !== undefined && html` <small>${count.toLocaleString("en")}</small>`}</a
        >`,
    )}
  </nav>`;

/** The way to newer and older ones. */
export const pages = (all: ([to: string, words: string] | false | undefined | 0)[]) =>
  html`<p class="actions">
    ${all.map((one) => one && html`<a class="button quiet" href="${one[0]}">${one[1]}</a>`)}
  </p>`;

/** What else was chosen goes along with a form that asks for some of it. An older page doesn't. */
export const kept = (params: URLSearchParams, asked: string[]) =>
  [...params]
    .filter(([name]) => name !== "before" && !asked.includes(name))
    .map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}" />`);

/** The search field of a list. */
export const search = (params: URLSearchParams, hint: string, more?: Html) =>
  html`<form class="search" role="search">
    ${kept(params, ["text"])} ${icon("search")}
    <input
      type="search"
      name="text"
      value="${params.get("text")}"
      placeholder="${hint}"
      aria-label="Search"
    />
    ${
      more &&
      html`<details class="menu hint">
        <summary aria-label="What can I search for?">?</summary>
        <div>${more}</div>
      </details>`
    }
  </form>`;

/** The most environments that only endpoints have, or only pages or metrics. Anyone with a public key can make
 * some up. */
const MAX_ENVS = 20;
/** Every environment once, as checks spell it, or else errors. Deploys, endpoints, pages and metrics
 * have it in lower case. */
function envsOf(store: Store) {
  // Those of the last three are the latest of the last 7 days, as the pages don't go further back.
  const latest = ["endpoints", "pages", "series"].map(
    (table) => `SELECT env, 1 FROM (SELECT env FROM ${table}
       WHERE project IN (SELECT id FROM projects) AND last >= ?1 AND env <> ''
       GROUP BY env ORDER BY max(last) DESC LIMIT ${MAX_ENVS})`,
  );
  const found = store.rows(
    `SELECT env, 4 AS place FROM jobs UNION SELECT env, 3 FROM issues UNION
     SELECT env, 2 FROM deploys UNION
     ${latest.join(" UNION ")} ORDER BY place, env`,
    Math.floor(Date.now() / 3_600_000) - 168,
  );
  const all = new Map(found.map(({ env }) => [sameEnv(String(env)), String(env)]));
  return [...all.values()].sort();
}
/** Says where each thing in a list is. A part is left out only when it is chosen, or when there is
 * just one. `areKnown` is false for events, as an environment may only send logs. */
export function placesOf(store: Store, chosen: Filter, areKnown = true) {
  const hasEnv = !chosen.env && (!areKnown || envsOf(store).length > 1);
  return ({ project, env }: { project: number; env: string }) =>
    [!chosen.project && store.projectName(project), hasEnv && env].filter(Boolean).join(" · ");
}

export const whole = (value: string | null) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
};
/** The project and the environment that are chosen in an address. */
export const filterOf = (params: URLSearchParams): Filter => ({
  project: whole(params.get("project")),
  env: params.get("env")?.trim().slice(0, 200) || undefined,
});

/** The project and the environment that all pages are narrowed to. */
function switcher(store: Store, at: string, url: URL) {
  const projects = store.projects().map(({ id, name }): [string, string] => [String(id), name]);
  const envs = envsOf(store);
  // What is chosen is always shown, or nobody would see why so much is missing.
  const chosen = filterOf(url.searchParams);
  const env =
    chosen.env && (envs.find((one) => sameEnv(one) === sameEnv(chosen.env ?? "")) ?? chosen.env);
  if (env && !envs.includes(env)) envs.push(env);
  const id = String(chosen.project ?? "");
  if (id && !projects.some(([one]) => one === id)) projects.push([id, `Unknown project ${id}`]);
  // The page of one thing leads to the list that it is in.
  const kept = url.pathname === at ? url.searchParams : choiceIn(url.searchParams);
  const choose = (key: string, words: string, here: string, all: [string, string][]) => {
    const link = ([value, text]: [string, string]) => {
      const query = new URLSearchParams(kept);
      query.delete("before");
      if (value) query.set(key, value);
      else query.delete(key);
      return html`<a
        data-choice
        href="${at}?${query.toString()}"
        ${here === value && html`aria-current="true"`}
        >${text}</a
      >`;
    };
    return (
      (all.length > 1 || here) &&
      html`<div role="group" aria-label="${words}">
        ${[["", `All ${words}`] as [string, string], ...all].map(link)}
      </div>`
    );
  };
  const project = projects.find(([one]) => one === id)?.[1];
  const only = projects.length === 1 && projects[0]?.[1];
  if (projects.length < 2 && envs.length < 2 && !env && !id)
    return html`<p class="switch">${only}</p>`;
  return html`<details class="menu switch">
    <summary>
      <span>${project ?? (only || "All projects")}</span>
      ${(envs.length > 1 || env) && html`<small>${env || "All environments"}</small>`}
    </summary>
    <div>
      ${choose("project", "projects", id, projects)}
      ${choose(
        "env",
        "environments",
        env ?? "",
        envs.map((one) => [one, one]),
      )}
    </div>
  </details>`;
}
/** After something was deleted in a project, and maybe only in one environment: takes what is gone
 * out of the choice, as every page would be empty. The rest of the choice stays. */
export function forget(store: Store, params: URLSearchParams, project: number, env?: string) {
  const chosen = filterOf(params);
  if (chosen.project && chosen.project !== project) return;
  if (env !== undefined && sameEnv(env) !== sameEnv(chosen.env ?? "")) return;
  const all = store.projects().map(({ id }) => id);
  const isThere = all.includes(project);
  if (!isThere) params.delete("project");
  const left = chosen.project && isThere ? [project] : all;
  if (!left.some((id) => store.environments(id).includes(sameEnv(chosen.env ?? ""))))
    params.delete("env");
}

const choiceIn = (params: URLSearchParams) =>
  new URLSearchParams(
    Object.entries(filterOf(params)).flatMap(([name, value]) =>
      value ? [[name, String(value)] as [string, string]] : [],
    ),
  );

const OWN =
  /^(\/(?:(?:jobs|errors|endpoints|speed|metrics|checks|alerts|releases|events|incidents|status|projects|channels|people|activity|account)(?:\/\d+)?|traces\/\w+)?)(?:\?([^#]*))?(#\w+)?$/;
/** An address inside Hoofbeat with the project and environment that are chosen in `params`, unless
 * it names one itself. */
export function keep(to: string, params: URLSearchParams): string {
  const [, path, query = "", place = ""] = OWN.exec(to) ?? [];
  const choice = choiceIn(params).toString();
  if (!path || !choice || /(?:^|&)(?:project|env)=/.test(query)) return to;
  return `${path}?${[choice, query].filter(Boolean).join("&")}${place}`;
}

/** The links and forms of a page take the choice along, but not the links that change it. Text from
 * outside can't look like one, because its quotes are escaped. */
export const carry = (text: string, params: URLSearchParams) =>
  text.replace(
    /(?<!data-choice\s+)(href|action)="(\/(?:[^"&]|&amp;)*)"/g,
    (_, name: string, to: string) =>
      html`${name}="${keep(to.replaceAll("&amp;", "&"), params)}"`.text,
  );

export function sideBar(store: Store, user: User, at: string, url: URL): Html {
  const counts = store.counts(filterOf(url.searchParams));
  const link = (to: string, name: keyof typeof ICONS, words: string, count = 0, what = "") =>
    html`<a
      href="${to}"
      ${at === to && html`aria-current="${url.pathname === to ? "page" : "true"}"`}
      >${icon(name)}<span>${words}</span>${
        count > 0 && html`<b title="${count} ${what}">${count > 999 ? "999+" : count}</b>`
      }</a
    >`;
  const endpoints = html`${link("/endpoints", "endpoints", "Endpoints")}
  ${link("/speed", "speed", "Page speed")} ${link("/metrics", "metrics", "Metrics")}`;
  const later = html`${link("/releases", "releases", "Releases")}
  ${link("/events", "events", "Events")}`;
  return html`<header class="side">
    <div class="top">
      <a class="home" href="/" aria-label="Hoofbeat">hoofbeat</a>
      ${switcher(store, at && at !== "/status" ? at : "/", url)}
      <button type="button" class="find quiet">
        ${icon("search")}<span>Search</span><kbd>Ctrl K</kbd>
      </button>
    </div>
    <nav id="pages" aria-label="Main">
      ${link("/", "jobs", "Jobs", counts.jobs, "failing or late")}
      ${link("/errors", "errors", "Errors", counts.errors, "open")} ${endpoints}
      ${link("/checks", "checks", "Checks")}
      ${link("/alerts", "alerts", "Alerts", counts.alerts, "open")} ${later}
      <button type="button" popovertarget="more">${icon("more")}<span>More</span></button>
    </nav>
    <div id="more" popover>
      <nav aria-label="More">
        <div class="again">${endpoints} ${later}</div>
        <h2>Settings</h2>
        ${link("/projects", "projects", "Projects")}
        ${
          may(user, "admin") &&
          html`${link("/channels", "channels", "Channels")} ${link("/people", "people", "People")}
          ${link("/activity", "activity", "Activity")}`
        }
        ${link("/status", "status", "Status page")}
      </nav>
      <div class="who">
        <a href="/account" ${at === "/account" && html`aria-current="page"`} title="Your account"
          ><span>${user.name}</span><small>${user.role}</small></a
        >
        <form method="post" action="/logout"><button class="quiet">Sign out</button></form>
      </div>
    </div>
  </header>`;
}
