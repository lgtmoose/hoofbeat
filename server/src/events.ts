// The pages that search what was sent: errors, logs and job runs.
import {
  filterOf,
  kept,
  menu,
  pages,
  panel,
  placesOf,
  search,
  split,
  table,
  tabs,
  whole,
} from "./frame.ts";
import { may, type User } from "./people.ts";
import {
  sameEnv,
  StoreError,
  type Event,
  type Filter,
  type Found,
  type Search,
  type Store,
} from "./store.ts";
import { html, isSaid, page, type Html, type Page } from "./web.ts";

const MINUTE = 60_000;
const PAGE = 50;
/** How far "around this" looks, each way. */
const NEAR = 5 * MINUTE;
/** The most characters of one event that a page shows. */
const MAX_SHOWN = 500_000;

const SPANS: Record<string, [string, number]> = {
  "10m": ["10 minutes", 10],
  "1h": ["1 hour", 60],
  "1d": ["1 day", 1440],
  "7d": ["7 days", 7 * 1440],
  "30d": ["30 days", 30 * 1440],
  "90d": ["90 days", 90 * 1440],
};
const KINDS: Record<Exclude<Event["kind"], "trace">, string> = {
  error: "Errors",
  log: "Logs",
  ping: "Job runs",
  deploy: "Deploys",
};
/** What a job said, in words. */
const STATES: Record<string, string> = { run: "started", ok: "finished", fail: "failed" };

/** What was sent with an event. An event may hold so many values that a browser can't show them. */
export function sentWith(data: unknown): Html {
  const text = JSON.stringify(data, null, 2);
  const isLong = text.length > MAX_SHOWN;
  return html`<pre>${text.slice(0, MAX_SHOWN)}</pre>
    ${isLong && html`<p>This was cut.</p>`}`;
}

/** The exact time, where seconds matter. */
export const at = (time: number) => {
  const iso = new Date(time).toISOString();
  const day = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });
  return html`<time datetime="${iso}">${day.format(time)} ${iso.slice(11, 19)}</time>`;
};
const isoMinute = (time: number) => new Date(time).toISOString().slice(0, 16);

const look = (level: string | undefined) => {
  if (level === "ok") return "good";
  return /^(?:fail|err|fatal|crit)/i.test(level ?? "") ? "bad" : "idle";
};

export function eventPages(
  store: Store,
  clock: () => number,
  tags: (place: { project: number; env: string }) => Html,
) {
  const name = ({ type, message }: Found) =>
    [type, message?.split("\n")[0]].filter(Boolean).join(": ") || "No message";

  /** Where an event belongs: the page of its job or its issue, unless that was deleted. */
  function owner({ kind, project, type, env, issue }: Found): Html | undefined {
    if (issue) return store.issue(issue) && html`<a href="/errors/${issue}">All of this error</a>`;
    if (kind === "deploy") return html`<a href="/releases">All releases</a>`;
    if (kind !== "ping") return undefined;
    const sql = "SELECT id FROM jobs WHERE project = ? AND name = ? AND env = ?";
    const [job] = store.rows(sql, project, type ?? null, env ?? null);
    return job && html`<a href="/jobs/${Number(job["id"])}">The job</a>`;
  }

  async function rows(all: Found[], chosen: Filter, here = 0) {
    const kept = await store.keptTraces(all.filter(({ kind }) => kind === "log"));
    const places = placesOf(store, chosen, false);
    const row = (event: Found) => {
      const { seq, time, kind, level, service, project, env } = event;
      const trace = kind === "log" && kept.find((id) => id === event.trace?.toLowerCase());
      return html`<tr ${seq === here && html`aria-current="true"`}>
        <td class="time">${at(time)}</td>
        <td class="what"><span class="mark ${look(level)}"></span>${wordOf(event)}</td>
        <td>
          <a href="/events/${seq}">${name(event).slice(0, 500)}</a>
          <small
            >${[service, places({ project, env: env ?? "" })].filter(Boolean).join(" · ")}</small
          >
        </td>
        <td class="link more">
          ${trace ? html`<a href="/traces/${trace}">Its trace</a>` : owner(event)}
        </td>
      </tr>`;
    };
    const heads: Parameters<typeof table>[1] = [["Time (UTC)", "time"], ["What", "what"], "Event"];
    return table("Events", [...heads, ["", "link more"]], all.map(row));
  }
  const wordOf = ({ kind, level }: Pick<Found, "kind" | "level">) =>
    (kind === "ping" && STATES[level ?? ""]) || level || kind;

  async function list(user: User, params: URLSearchParams): Promise<Page> {
    const get = (key: string) => params.get(key)?.trim().slice(0, 200) || undefined;
    const last = Object.hasOwn(SPANS, get("last") ?? "") ? String(get("last")) : "1d";
    const [span = "", minutes = 0] = SPANS[last] ?? [];
    const ending = Date.parse(`${get("to")}Z`);
    // A minute that is chosen counts to its end.
    const to = Number.isNaN(ending) ? clock() + 60 * MINUTE : ending + MINUTE - 1;
    const kind = (Object.keys(KINDS) as Event["kind"][]).find((one) => one === get("kind"));
    const before = whole(params.get("before"));
    const wanted: Search = {
      from: (Number.isNaN(ending) ? clock() : ending) - minutes * MINUTE,
      to,
      kind,
      before,
      ...filterOf(params),
      service: get("service"),
      level: get("level"),
      text: get("text"),
    };
    let found: Found[] = [];
    let problem: string | undefined;
    try {
      found = await store.search(wanted, PAGE + 1);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      problem = error.message;
    }
    const shown = found.slice(0, PAGE);
    const changed = (changes: Record<string, string | undefined>) => {
      const query = new URLSearchParams(params);
      for (const [key, value] of Object.entries(changes))
        if (value) query.set(key, value);
        else query.delete(key);
      return query;
    };

    /** A check that counts what was found. */
    const watched = new URLSearchParams(
      (["text", "kind", "service", "level"] as const).flatMap((key) => {
        const value = get(key);
        return value ? [[key, value] as [string, string]] : [];
      }),
    );
    const projects = store.projects();
    const counts = found.filter(
      (one) => (one.kind === "error" || one.kind === "log") && one.service !== "hoofbeat",
    );
    const only = <T>(all: T[]) => (new Set(all).size === 1 ? all[0] : undefined);
    const inProject =
      wanted.project ??
      only(counts[0] ? counts.map((one) => one.project) : projects.map((one) => one.id));
    const inEnv =
      wanted.env ?? (counts[0] ? only(counts.map((one) => sameEnv(one.env ?? ""))) : "production");
    const check = new URLSearchParams({
      kind: "events",
      url: `events:?${watched.toString()}`,
      env: inEnv ?? "",
      project: String(inProject),
    });
    const watch =
      inProject && inEnv
        ? html`<a href="/checks?${check.toString()}">Tell me when these stop</a>`
        : "To be told when these stop, choose one project and environment.";
    const canWatch =
      may(user, "member") && kind !== "ping" && kind !== "deploy" && (counts[0] || !found[0]);
    const tab = (value: string, words: string) => ({
      to: `/events?${changed({ kind: value, before: undefined }).toString()}`,
      words,
      here: (kind ?? "") === value,
    });
    const type = (key: string, words: string) =>
      html`<label>${words} <input name="${key}" value="${get(key)}" maxlength="200" /></label>`;
    const more = ["service", "level", "to"];
    const count = more.filter(get).length;
    const body = html`<div class="tools">
        ${search(params, "Search events")}
        ${tabs("What", [tab("", "All"), ...Object.entries(KINDS).map(([value, words]) => tab(value, words))])}
        ${menu(
          `Last ${span}`,
          Object.entries(SPANS).map(
            ([value, [words]]) =>
              html`<a
                href="/events?${changed({ last: value, before: undefined }).toString()}"
                ${value === last && html`aria-current="true"`}
                >Last ${words}</a
              >`,
          ),
        )}
        <details class="menu">
          <summary>More filters${count > 0 && ` (${count})`}</summary>
          <form class="sheet">
            ${kept(params, [...more, "env"])} ${type("env", "Environment")}
            ${type("service", "Service")} ${type("level", "Level, such as warn or fail")}
            <label
              >Until (UTC, empty is now)
              <input type="datetime-local" name="to" value="${get("to")}"
            /></label>
            <button>Search</button>
          </form>
        </details>
      </div>
      ${problem && html`<p role="alert" class="bad">${problem}</p>`}
      ${
        store.flushError &&
        html`<p role="alert" class="bad">The newest events are safe, but can't be searched yet.</p>`
      }
      ${
        !problem &&
        html`<p class="muted">
          ${found.length > PAGE ? `The ${before ? "next" : "newest"} ${PAGE}` : shown.length || "No"}
          ${before && !shown.length && "more"} ${shown.length === 1 ? "event" : "events"} in
          ${span}${get("to") && ` until ${get("to")?.replace("T", " ")}`}. Times are in UTC.
          ${kept(params, ["project", "env"]).length > 0 && html`<a href="/events">Clear the search</a>`}
          ${watched.size > 0 && canWatch && watch}
        </p>`
      }
      ${shown.length > 0 && (await rows(shown, filterOf(params)))}
      ${pages([before && [`/events?${changed({ before: undefined }).toString()}`, "Newest"], found.length > PAGE && [`/events?${changed({ before: String(shown.at(-1)?.seq) }).toString()}`, "Older"]])}`;
    return page({ heading: "Events", body, user, at: "/events", status: problem ? 503 : 200 });
  }

  async function one(user: User, seq: number): Promise<Page | undefined> {
    const event = await store.event(seq);
    if (!event) return undefined;
    const { time, level, env, project, service, release, message, data } = event;
    let near: Found[] | undefined;
    try {
      near = await store.around(event, NEAR);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
    }
    const [kept] = await store.keptTraces([event]);
    const everything = new URLSearchParams({
      project: String(project),
      env: env ?? "",
      last: "10m",
      to: isoMinute(time + NEAR),
    });
    const heading = name(event).slice(0, 200);
    const about = panel(
      "About this event",
      html`<span class="state ${look(level)}">${wordOf(event)}</span>`,
      [],
      [
        ["Time (UTC)", at(time)],
        ["Environment", tags({ project, env: env ?? "" })],
        ["Service", service ?? ""],
        ["Release", release ?? ""],
        ["Part of", owner(event) ?? ""],
        ["Trace", !!kept && html`<a href="/traces/${kept}">What happened when</a>`],
      ],
    );
    const first = !!message && !isSaid(message, heading) && html`<pre>${message}</pre>`;
    const rest = html`<h2 id="around">Around this</h2>
      <p class="muted">
        What
        ${service ? html`<strong>${service}</strong>, the jobs and the deploys` : "this environment"}
        sent in the 5 minutes before and after, newest first. At most the 40 closest.
        <a href="/events?${everything.toString()}">Everything in ${env}</a>
      </p>
      ${near ? await rows(near, { project, env: env ?? undefined }, seq) : html`<p role="alert" class="bad">This took too long. Try again.</p>`}
      <h2>Everything that was sent</h2>
      ${sentWith(data)}`;
    return page({ heading, body: split(first, about, rest), user, at: "/events" });
  }
  return { list, one, rows };
}
