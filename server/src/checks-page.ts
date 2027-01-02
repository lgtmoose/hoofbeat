// The page that adds and changes website checks. Everything else about a check is on its job page.
import { addressOf, EXPECTED, KINDS, METHODS, RECORDS, RULES, SAVED } from "./check-fields.ts";
import type { Site } from "./checks.ts";
import { filterOf, placesOf, table } from "./frame.ts";
import { BadInput } from "./ingest.ts";
import { may, type User } from "./people.ts";
import { clock, duration } from "./rules.ts";
import { check, fromText, refusal, save, SHAPES, SITE, USUAL } from "./setup.ts";
import { isIn, type Filter, type Job, type Store } from "./store.ts";
import { isTooMuch, isWatched, preview, searchOf } from "./watch.ts";
import { html, lately, LOOK, page, redirect, usually, type Html, type Page } from "./web.ts";

const EVERY = [30, 60, 120, 300, 600, 900, 1800, 3600, 21_600, 86_400].map(
  (seconds) => `every ${duration(seconds)}`,
);
/** What a refusal calls the fields. */
const WORDS = {
  timeout: "The timeout",
  status: "The expected status",
  slowest: "The slowest answer",
  certificateDays: "Days",
  domainDays: "Days",
  failures: "Failures in a row",
  minutes: "The minutes",
  least: "The lowest that is right",
  most: "The highest that is right",
};

/** What a check does, for the panel of its job page. */
export const asks = ({ project, env, site }: Job): [string, Html | string][] => {
  if (!site) return [];
  const kind = KINDS[site.kind ?? "http"];
  if (!isWatched(site.kind)) return [[kind, [site.method, site.url].filter(Boolean).join(" ")]];
  const place = { project: String(project), env };
  const { name = "", ...search } = searchOf(site.url);
  const query = new URLSearchParams({ ...(name ? { text: name } : search), ...place });
  return [
    [
      kind,
      html`<a href="/${name ? "metrics" : "events"}?${query.toString()}">${wordsOf(site)}</a>`,
    ],
  ];
};

/** What a check asks for, in a list. */
const wordsOf = ({ kind, url, minutes = 60 }: Site) =>
  isWatched(kind)
    ? `${Object.values(searchOf(url)).filter(Boolean).join(", ") || "all"} in ${duration(minutes * 60)}`
    : url;

export const restricted = ({ site }: Job) =>
  site?.publicOnly &&
  html`<p class="note">
    An agent chose this address, so this check never asks a private address. To lift that, enter
    another address.
  </p>`;

/** `sent` is what was filled in before, when it was refused. */
function fields(
  store: Store,
  job: Job | undefined,
  filter: Filter,
  sent: URLSearchParams | undefined,
): Html {
  // The fields have the names that `Site` and `JobConfig` use.
  const saved: object = {
    ...USUAL,
    // A new one belongs to what is chosen.
    ...(!job && filter.env && { env: filter.env }),
    ...(!job && filter.project && { project: filter.project }),
    ...job?.site,
    ...job?.config,
    headers: job?.site?.headers?.map((name) => `${name}: ${SAVED}`).join("\n"),
    body: job?.site?.body && SAVED,
  };
  const value = (name: string) =>
    sent?.get(name) ?? String((saved as Record<string, string | number>)[name] ?? "");
  const input = (name: string, words: string, extra = html``) =>
    html`<label>${words} <input name="${name}" value="${value(name)}" ${extra} /></label>`;
  // Not type="number": a browser can't show what is wrong with a field that is folded away.
  const whole = html`inputmode="decimal"`;
  // The keypad for decimals on an iPhone has no minus.
  const signed = html`inputmode="text"`;
  // A browser drops the first new line.
  const area = (name: string, words: string, hint: string) =>
    html`<label class="all"
      >${words}
      <textarea name="${name}" rows="3" spellcheck="false" placeholder="${hint}">
${value(name)}</textarea>
    </label>`;
  const select = (name: string, words: string, all: string[], shown = all) => {
    const options = all.map((one, index) => {
      const chosen = one === value(name) && html`selected`;
      return html`<option value="${one}" ${chosen}>${shown[index]}</option>`;
    });
    const box = html`<select name="${name}">
      ${options}
    </select>`;
    return html`<label>${words} ${box}</label>`;
  };
  // The job page takes any schedule, so it may be one that isn't in the list.
  const every = [...new Set([...EVERY, value("schedule")])];
  const projects = store.projects();
  const ids = projects.map(({ id }) => String(id));
  const names = projects.map(({ name }) => name);
  const part = (words: string) => html`<h3 class="all">${words}</h3>`;
  const button = html`<button>${job ? "Save" : "Add"}</button>`;
  const where = html`${!job && ids.length > 1 && select("project", "Project", ids, names)}`;
  const env = html`${!job && input("env", "Environment", html`maxlength="100"`)}`;
  if (value("kind") === "events")
    return html`<form method="post" class="fields">
      <input type="hidden" name="kind" value="events" />
      <div class="all">
        ${input("url", "A text in the errors and logs that you send, or a search", html`required maxlength="2000"`)}
      </div>
      ${!job && input("name", "Name (empty is the text)", html`maxlength="100"`)} ${where} ${env}
      ${input("minutes", "Minutes that are counted (empty is 60)", whole)}
      ${select("expect", "What is right", Object.keys(EXPECTED), Object.values(EXPECTED))}
      ${input("least", "The fewest events (for limits)", whole)}
      ${input("most", "The most events (for limits)", whole)}
      ${select("schedule", "How often it counts", every)}
      ${input("failures", "Failures in a row before an alert", whole)}
      <small class="all">
        For the hours when you are closed, add a maintenance on the check's page.
      </small>
      ${button}
      <button name="preview" value="1" class="quiet">When would it have alerted?</button>
    </form>`;
  if (value("kind") === "metric")
    return html`<form method="post" class="fields">
      <input type="hidden" name="kind" value="metric" />
      <div class="all">
        ${input("url", "The name of a metric, or more, such as metric:?name=queue.size&label=queue=mail&stat=max", html`required maxlength="2000"`)}
      </div>
      ${!job && input("name", "Name (empty is that of the metric)", html`maxlength="100"`)} ${where}
      ${env} ${input("minutes", "Minutes that count (empty is 10)", whole)}
      ${input("least", "The lowest that is right (optional)", signed)}
      ${input("most", "The highest that is right (optional)", signed)}
      ${select("schedule", "How often it looks", every)}
      ${input("failures", "Failures in a row before an alert", whole)} ${button}
    </form>`;
  const kinds = Object.entries(KINDS).filter(([kind]) => !isWatched(kind as Site["kind"]));
  return html`<form method="post" class="fields">
    <div class="all">
      ${input("url", "Address", html`required maxlength="2000" inputmode="url" placeholder="https://example.com/health"`)}
    </div>
    ${!job && input("name", "Name (empty is the host)", html`maxlength="100"`)} ${where} ${env}
    <details class="all" ${(job || sent) && html`open`}>
      <summary>More: how often, own headers, what is right, and other kinds of checks</summary>
      <div class="fields">
        ${select("schedule", "How often", every)}
        ${input("timeout", "Give up after (seconds)", whole)}
        ${input("slowest", "Slowest right answer, in seconds (optional)", whole)}
        ${input("failures", "Failures in a row before an alert", whole)}
        ${select(
          "kind",
          "Kind",
          kinds.map(([kind]) => kind),
          kinds.map(([, words]) => words),
        )}
        <small class="all">
          A TCP port has an address such as db.example.com:5432, and a DNS record a name such as
          example.com. They use none of the fields below but those for DNS.
        </small>
        ${part("Web page, API or MCP server")}
        ${area("headers", "Own headers, one per line", "Authorization: Bearer …")}
        <small class="all">
          Values and the body are secret: once saved, they are never shown again. Leave ${SAVED} to
          keep one, write over it to replace it, or delete the line.
        </small>
        ${input("certificateDays", "Warn this many days before the certificate expires (0 is never)", whole)}
        ${input("domainDays", "Warn this many days before the domain name expires (0 is never)", whole)}
        ${part("Web page or API")} ${select("method", "Method", METHODS)}
        ${input("status", "Expected status (empty is any from 200 to 299)", whole)}
        ${input("contains", "Text that the page's source must contain (optional)", html`maxlength="200"`)}
        ${area("body", "Body to send", '{"query": "…"}')}
        ${input("jsonPath", "Path in the JSON answer (optional)", html`maxlength="200" placeholder="data.items[0].state"`)}
        ${select("jsonIs", "The value at this path", RULES)}
        ${input("jsonValue", "Value in the JSON answer", html`maxlength="200"`)}
        ${input("headerName", "Header of the answer (optional)", html`maxlength="200" placeholder="Cache-Control"`)}
        ${select("headerIs", "The value of this header", RULES)}
        ${input("headerValue", "Value in the header", html`maxlength="200"`)} ${part("DNS record")}
        ${select("record", "Type", RECORDS)}
        ${input("recordValue", "One record must be (optional)", html`maxlength="1000"`)}
        ${part(KINDS.events)}
        <small class="all">
          To hear when something stops arriving, search for it on the
          <a href="/events">Events page</a> and choose "Tell me when these stop". For a number that
          your app sends, open it on the <a href="/metrics">Metrics page</a>.
        </small>
      </div>
    </details>
    ${button}
  </form>`;
}

function show(
  store: Store,
  user: User,
  job: Job | undefined,
  filter: Filter,
  sent?: URLSearchParams,
  problem?: string,
  found?: Html,
): Page {
  const { env, project } = filter;
  const wrong = problem ? html`<p role="alert" class="bad">${problem}</p>` : found;
  const shared = { user, at: "/checks", status: problem ? 400 : 200 };
  if (job) {
    const body = html`${wrong} ${restricted(job)} ${fields(store, job, filter, sent)}
      <p><a href="/jobs/${job.id}">See how it is doing, pause it or delete it</a></p>`;
    return page({ heading: `Change ${job.name}`, body, ...shared });
  }
  const checks = store.jobs().filter((one) => one.site && isIn(filter)(one));
  const canChange = may(user, "member");
  const places = placesOf(store, filter);
  const line = (job: Job) => {
    const { id, name, state, config, site } = job;
    const isOdd = LOOK[state.status] !== "good";
    return html`<tr>
      <td>
        <span class="mark ${LOOK[state.status]}" role="img" title="${state.status}"></span>
        <a href="/jobs/${id}">${name}</a> <small>${places(job)}</small>
        <small class="sub">${site && wordsOf(site)}</small>
        ${isOdd && html`<small class="sub">${state.reason}</small>`}
      </td>
      <td class="code">${config.schedule}</td>
      <td class="chart">${lately(state.last)}</td>
      <td class="when more">${usually((state.last ?? []).filter(({ ok }) => ok)) || "–"}</td>
    </tr>`;
  };
  const body = html`${wrong}
  ${
    checks.length > 0
      ? table(
          "Website checks",
          ["Check", ["How often", "code"], ["Last runs", "chart"], ["Usual time", "when more"]],
          checks.map(line),
        )
      : html`<section class="empty">
          <h2>Nothing is checked ${env || project ? "here" : "yet"}</h2>
          <p>
            Hoofbeat asks for a web page or an API again and again, and alerts you when the answer
            is wrong, slow or missing.
          </p>
        </section>`
  }
  ${canChange && html`<h2 id="new">New check</h2>`}
  ${canChange && fields(store, undefined, filter, sent)}`;
  const actions =
    canChange && checks.length > 0 && html`<a class="button" href="#new">New check</a>`;
  return page({ heading: "Website checks", body, actions, ...shared });
}

/** One preview reads weeks of events, so several at once would hold up the counts and searches. */
let isPreviewing = false;

/** When a check of events would have alerted. */
async function previewOf(store: Store, job: Job, now: number): Promise<Html> {
  if (job.site?.kind !== "events") throw new BadInput("Only a check of events can show this.");
  if (isPreviewing) throw new BadInput("Another one is being worked out. Try again in a moment.");
  isPreviewing = true;
  const found = await preview(store, job, now)
    .catch((error: unknown) => {
      if (!isTooMuch(error)) throw error;
      throw new BadInput("This took too long. Search for something rarer.");
    })
    .finally(() => (isPreviewing = false));
  if (!found)
    return html`<p role="status">There are too few such events in the last weeks to say it.</p>`;
  const { since, alerts } = found;
  return html`<section role="status">
    <h2>
      It would have alerted ${alerts.length === 1 ? "once" : `${alerts.length || "no"} times`} since
      ${clock(job.config, since).replace(/^at /, "")}
    </h2>
    <ul>
      ${alerts.slice(0, 20).map(({ time, reason }) => html`<li>${clock(job.config, time)}: ${reason}</li>`)}
    </ul>
    ${alerts.length > 20 && html`<p>These are the newest 20.</p>`}
    <p class="muted">
      It looked at ${duration((job.site.minutes ?? 60) * 60)} at a time. When Hoofbeat itself was
      down looks like a stop here, but the check says nothing then.
    </p>
  </section>`;
}

/** `id` is a check's job, or nothing for all checks. `undefined` means there is no such check. */
export async function checksPage(
  store: Store,
  user: User,
  id: number | undefined,
  form: URLSearchParams | undefined,
  now: number,
  query = new URLSearchParams(),
): Promise<Page | undefined> {
  const job = id ? store.job(id) : undefined;
  if (id && !job?.site) return undefined;
  if (id && !may(user, "member")) return redirect(`/jobs/${id}`);
  const filter = filterOf(query);
  if (!form) return show(store, user, job, filter, query.has("url") ? query : undefined);
  const shape = SHAPES.check;
  // An empty field is the default, also when it wasn't sent.
  const none = Object.fromEntries(Object.keys(SITE).map((name) => [name, null]));
  try {
    const { project, name, env, ...settings } = { ...none, ...fromText(shape, form) };
    // By its number: a name could be another one's number.
    const place = { name, env, project: project ? Number(project) : store.projects()[0]?.id };
    // An empty name is that of the host.
    if (!job && form.get("name") === "") {
      const kind = Object.hasOwn(KINDS, String(settings["kind"])) ? settings["kind"] : "http";
      const address = addressOf(kind as keyof typeof KINDS, form.get("url")?.trim());
      const { host, searchParams } = new URL(address);
      place.name = (host || searchParams.get("text") || searchParams.get("name") || "events").slice(
        0,
        200,
      );
    }
    const given = check(shape, job ? [] : ["name"], { ...settings, ...(!job && place) }, WORDS);
    const target = job ? { id: job.id } : { isNew: true };
    if (form.has("preview")) {
      const dry = await save(
        store,
        "check",
        { ...given, dryRun: true },
        { by: user.name, now },
        target,
      );
      return show(store, user, job, filter, form, undefined, await previewOf(store, dry.job, now));
    }
    const saved = await save(store, "check", given, { by: user.name, now }, target);
    return redirect(`/jobs/${saved.job.id}`);
  } catch (error) {
    return show(store, user, job, filter, form, refusal(error));
  }
}
