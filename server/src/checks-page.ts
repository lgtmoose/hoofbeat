// The page that adds and changes website checks. Everything else about a check is on its job page.
import { addressOf, KINDS, METHODS, RECORDS, RULES, SAVED } from "./check-fields.ts";
import type { Site } from "./checks.ts";
import { may, type User } from "./people.ts";
import { duration } from "./rules.ts";
import { check, fromText, refusal, save, SHAPES, SITE, USUAL } from "./setup.ts";
import type { Job, Run, Store } from "./store.ts";
import { html, LOOK, page, redirect, took, type Html, type Page } from "./web.ts";

const EVERY = [30, 60, 120, 300, 600, 900, 1800, 3600, 21_600, 86_400].map(
  (seconds) => `every ${duration(seconds)}`,
);
/** How many runs the chart shows. */
export const CHARTED = 300;
/** What a refusal calls the fields. */
const WORDS = {
  timeout: "The timeout",
  status: "The expected status",
  slowest: "The slowest answer",
  certificateDays: "Days",
  domainDays: "Days",
  failures: "Failures in a row",
};

/** What a check does, on its job page. */
export const aboutCheck = ({ id, site }: Job, canChange: boolean) =>
  site &&
  html`<p>
      ${KINDS[site.kind ?? "http"]}: ${site.method} <strong>${site.url}</strong>.
      ${canChange && html`<a href="/checks/${id}">Change this check</a>`}
    </p>
    ${restricted(site)}`;

const restricted = ({ publicOnly }: Site) =>
  publicOnly &&
  html`<p>
    An agent chose this address, so this check never asks a private address. To lift that, enter
    another address.
  </p>`;

/** The response time of the good runs as a line, with a mark for each failed one. */
export function chart(runs: Run[]): Html | false {
  const all = runs.toReversed();
  const good = all.flatMap(({ level, seconds }) => (level === "ok" && seconds ? [seconds] : []));
  if (good.length < 2) return false;
  const slowest = Math.max(...good);
  const typical = good.toSorted((a, b) => a - b)[good.length >> 1] as number;
  const at = (time: number) => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const width = 960 / all.length;
  let line = "";
  let isDrawn = false;
  const marks = all.map(({ level, seconds, time }, index) => {
    const x = ((index + 0.5) * width).toFixed(1);
    const isGood = level === "ok" && Boolean(seconds);
    // The line has a gap where a run failed. h0 is a dot, for a run that stands alone.
    if (isGood)
      line += `${isDrawn ? "L" : "M"}${x} ${(156 - ((seconds ?? 0) / slowest) * 148).toFixed(1)}h0`;
    isDrawn = isGood;
    const words = `${at(time)}: ${level} ${took(seconds)}`;
    return html`<g>
      <title>${words}</title>
      <rect x="${(index * width).toFixed(1)}" y="0" width="${width.toFixed(1)}" height="160" />
      ${level === "fail" && html`<path class="fail" d="M${x} 144V160" />`}
    </g>`;
  });
  const [first, last] = [all[0]?.time ?? 0, all.at(-1)?.time ?? 0];
  const hasFailed = all.some(({ level }) => level === "fail");
  const words = `Typical ${took(typical)}, slowest ${took(slowest)}`;
  return html`<h2>Response time</h2>
    <p class="row"><span>${words}</span> <small>Top line: ${took(slowest)}</small></p>
    <svg
      class="chart"
      viewBox="0 0 960 160"
      preserveAspectRatio="none"
      role="img"
      aria-label="Response time of the last ${all.length} runs. ${words}."
    >
      <path class="grid" d="M0 8H960M0 82H960M0 156H960" />
      ${marks}
      <path class="line" d="${line}" />
    </svg>
    <p class="row">
      <small>${at(first)}</small>
      <small>${at(last)}</small>
    </p>
    ${hasFailed && html`<small>A gap with a red mark is a failed run.</small>`}`;
}

/** `sent` is what was filled in before, when it was refused. */
function fields(store: Store, job: Job | undefined, sent: URLSearchParams | undefined): Html {
  // The fields have the names that `Site` and `JobConfig` use.
  const saved: object = {
    ...USUAL,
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
  return html`<form method="post" class="fields">
    <div class="all">
      ${input("url", "Address", html`required maxlength="2000" inputmode="url" placeholder="https://example.com/health"`)}
    </div>
    ${!job && input("name", "Name (empty is the host)", html`maxlength="100"`)}
    ${!job && ids.length > 1 && select("project", "Project", ids, names)}
    <details class="all" ${(job || sent) && html`open`}>
      <summary>More: how often, own headers, what is right, and other kinds of checks</summary>
      <div class="fields">
        ${select("schedule", "How often", every)}
        ${!job && input("env", "Environment", html`maxlength="100"`)}
        ${input("timeout", "Give up after (seconds)", whole)}
        ${input("slowest", "Slowest right answer, in seconds (optional)", whole)}
        ${input("failures", "Failures in a row before an alert", whole)}
        ${select("kind", "Kind", Object.keys(KINDS), Object.values(KINDS))}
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
      </div>
    </details>
    <button>${job ? "Save" : "Add"}</button>
  </form>`;
}

function show(
  store: Store,
  user: User,
  job: Job | undefined,
  sent?: URLSearchParams,
  problem?: string,
): Page {
  const wrong = problem && html`<p role="alert" class="bad">${problem}</p>`;
  const shared = { user, at: "/checks", status: problem ? 400 : 200 };
  if (job) {
    const body = html`${wrong} ${job.site && restricted(job.site)} ${fields(store, job, sent)}
      <p><a href="/jobs/${job.id}">See how it is doing, pause it or delete it</a></p>`;
    return page({ heading: `Change ${job.name}`, body, ...shared });
  }
  const checks = store.jobs().filter(({ site }) => site);
  const canChange = may(user, "member");
  const body = html`${wrong}
    <p>
      Hoofbeat asks for a web page or an API again and again, and alerts you when the answer is
      wrong, slow or missing. An address is all it needs.
    </p>
    <ul>
      ${checks.map(({ id, project, name, env, state, config, site }) => {
        const owner = store.projectName(project);
        return html`<li>
          <div class="row">
            <a class="${LOOK[state.status]}" href="/jobs/${id}">${name}</a>
            <span class="muted">
              ${owner && html`<span class="tag">${owner}</span>`}
              <span class="tag">${env}</span> ${state.status}, ${config.schedule},
              ${canChange && html`<a href="/checks/${id}">change</a>`}
            </span>
          </div>
          <small>${site?.url}</small>
        </li>`;
      })}
    </ul>
    ${canChange && html`<h2>New check</h2>`} ${canChange && fields(store, undefined, sent)}`;
  return page({ heading: "Website checks", body, ...shared });
}

/** `id` is a check's job, or nothing for all checks. `undefined` means there is no such check. */
export async function checksPage(
  store: Store,
  user: User,
  id: number | undefined,
  form: URLSearchParams | undefined,
  now: number,
): Promise<Page | undefined> {
  const job = id ? store.job(id) : undefined;
  if (id && !job?.site) return undefined;
  if (id && !may(user, "member")) return redirect(`/jobs/${id}`);
  if (!form) return show(store, user, job);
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
      place.name = new URL(address).host.slice(0, 200);
    }
    const given = check(shape, job ? [] : ["name"], { ...settings, ...(!job && place) }, WORDS);
    const target = job ? { id: job.id } : { isNew: true };
    const saved = await save(store, "check", given, { by: user.name, now }, target);
    return redirect(`/jobs/${saved.job.id}`);
  } catch (error) {
    return show(store, user, job, form, refusal(error));
  }
}
