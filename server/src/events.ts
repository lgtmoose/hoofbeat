// The pages that search what was sent: errors, logs and job runs.
import { may, type User } from "./people.ts";
import { sameEnv, StoreError, type Event, type Found, type Search, type Store } from "./store.ts";
import { html, page, type Html, type Page } from "./web.ts";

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

const whole = (value: string | null) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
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

  const row = (event: Found, here = 0) => {
    const { seq, time, kind, level, service, project, env } = event;
    const words = (kind === "ping" && STATES[level ?? ""]) || level || kind;
    return html`<li class="event" ${seq === here && html`aria-current="true"`}>
      ${at(time)} <span class="${look(level)}">${words}</span>
      <div>
        <a class="short" href="/events/${seq}">${name(event)}</a>
        <small>${tags({ project, env: env ?? "" })} ${service} ${owner(event)}</small>
      </div>
    </li>`;
  };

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
      project: whole(params.get("project")),
      env: get("env"),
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
    const link = (changes: Record<string, string | undefined>, words: string) => {
      const query = new URLSearchParams(params);
      for (const [key, value] of Object.entries(changes))
        if (value) query.set(key, value);
        else query.delete(key);
      return html`<a href="/events?${query.toString()}">${words}</a>`;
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
    const envs = store.rows("SELECT env FROM jobs UNION SELECT env FROM issues ORDER BY env");
    const choose = (key: string, words: string, options: [string, string][], chosen: unknown) =>
      html`<label
        >${words}
        <select name="${key}">
          ${options.map(
            ([value, text]) =>
              html`<option value="${value}" ${value === chosen && html`selected`}>${text}</option>`,
          )}
        </select></label
      >`;
    const type = (key: string, words: string, options: string[] = []) =>
      html`<label
          >${words}
          <input
            name="${key}"
            value="${get(key)}"
            maxlength="200"
            ${options.length > 0 && html`list="${key}s"`}
        /></label>
        <datalist id="${key}s">${options.map((one) => html`<option>${one}</option>`)}</datalist>`;
    const more = ["project", "env", "service", "level", "to"].some(get);
    const body = html`<form class="fields" role="search">
        ${type("text", "Text")}
        ${choose("kind", "What", [["", "Everything"], ...Object.entries(KINDS)], kind ?? "")}
        ${choose(
          "last",
          "How far back",
          Object.entries(SPANS).map(([value, [words]]) => [value, words]),
          last,
        )}
        <button>Search</button>
        <details class="all" ${more && html`open`}>
          <summary>More filters</summary>
          <div class="fields">
            ${
              projects.length > 1 &&
              choose(
                "project",
                "Project",
                [["", "All"], ...projects.map((one): [string, string] => [`${one.id}`, one.name])],
                String(wanted.project ?? ""),
              )
            }
            ${type(
              "env",
              "Environment",
              envs.map((one) => String(one["env"])),
            )}
            ${type("service", "Service")} ${type("level", "Level, such as warn or fail")}
            <label
              >Until (UTC, empty is now)
              <input type="datetime-local" name="to" value="${get("to")}"
            /></label>
          </div>
        </details>
      </form>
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
          ${params.size > 0 && html`<a href="/events">Clear the search</a>`}
          ${watched.size > 0 && canWatch && watch}
        </p>`
      }
      <ul>
        ${shown.map((event) => row(event))}
      </ul>
      <nav aria-label="Pages">
        ${before && link({ before: undefined }, "Newest")}
        ${found.length > PAGE && link({ before: String(shown.at(-1)?.seq) }, "Older")}
      </nav>`;
    return page({ heading: "Events", body, user, at: "/events", status: problem ? 503 : 200 });
  }

  async function one(user: User, seq: number): Promise<Page | undefined> {
    const event = await store.event(seq);
    if (!event) return undefined;
    const { time, kind, level, env, project, service, release, message, data } = event;
    let near: Found[] | undefined;
    try {
      near = await store.around(event, NEAR);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
    }
    const everything = new URLSearchParams({
      project: String(project),
      env: env ?? "",
      last: "10m",
      to: isoMinute(time + NEAR),
    });
    const body = html`<p>
        <span class="${look(level)}"
          >${(kind === "ping" && STATES[level ?? ""]) || level || kind}</span
        >
        ${tags({ project, env: env ?? "" })} ${service} ${release}
      </p>
      <p class="muted">${at(time)} UTC. ${owner(event)}</p>
      ${message && html`<pre>${message}</pre>`}
      <h2 id="around">Around this</h2>
      <p class="muted">
        What
        ${service ? html`<strong>${service}</strong>, the jobs and the deploys` : "this environment"}
        sent in the 5 minutes before and after, newest first. At most the 40 closest.
        <a href="/events?${everything.toString()}">Everything in ${env}</a>
      </p>
      ${
        near
          ? html`<ul>
              ${near.map((other) => row(other, seq))}
            </ul>`
          : html`<p role="alert" class="bad">This took too long. Try again.</p>`
      }
      <h2>Everything that was sent</h2>
      ${sentWith(data)}`;
    return page({ heading: name(event).slice(0, 200), body, user });
  }
  return { list, one };
}
