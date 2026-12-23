// The page that adds and changes website checks. Everything else about a check is on its job page.
import type { Site } from "./checks.ts";
import { parseConfig } from "./ingest.ts";
import { duration, type JobConfig } from "./rules.ts";
import { StoreError, type Job, type Ping, type Store } from "./store.ts";
import { html, LOOK, page, redirect, type Html, type Page } from "./web.ts";

/** Fewer seconds between two runs of a check are refused. */
export const SHORTEST = 30;
const EVERY = [30, 60, 120, 300, 600, 900, 1800, 3600, 21_600, 86_400].map(
  (seconds) => `every ${duration(seconds)}`,
);
const USUAL = { env: "production", timeout: 10, certificateDays: 14, failures: 1 };

/** Said to the person who filled in the form. */
class Refused extends Error {}

/** What a check does, on its job page. */
export const aboutCheck = ({ id, site }: Job) =>
  site &&
  html`<p>
    Hoofbeat asks for <strong>${site.url}</strong>. <a href="/checks/${id}">Change this check</a>
  </p>`;

function read(form: URLSearchParams): { site: Site; config: Partial<JobConfig> } {
  const text = (name: string, most: number) => form.get(name)?.trim().slice(0, most) ?? "";
  const number = (name: string, words: string, least: number, most: number) => {
    const given = text(name, 20);
    const value = Number(given);
    if (!given) return undefined;
    if (value >= least && value <= most && (name === "slowest" || Number.isInteger(value)))
      return value;
    throw new Refused(`${words} must be a number from ${least} to ${most}.`);
  };
  const address = text("url", 2000);
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (!url || !/^https?:$/.test(url.protocol))
    throw new Refused("The address must start with https:// or http://.");
  if (url.username || url.password)
    throw new Refused("The address can't hold a user name or password: it is shown to the team.");
  url.hash = "";
  const failures = number("failures", "Failures in a row", 1, 100) ?? USUAL.failures;
  const schedule = text("schedule", 100);
  const { config, warning } = parseConfig({ schedule, failures }, SHORTEST);
  if (!config?.schedule) throw new Refused(warning ?? "How often is missing.");
  const status = number("status", "The expected status", 200, 599);
  const slowest = number("slowest", "The slowest answer", 0.1, 30);
  const contains = text("contains", 200);
  const site: Site = {
    url: url.href,
    timeout: number("timeout", "The timeout", 1, 30) ?? USUAL.timeout,
    certificateDays: number("certificateDays", "Days", 0, 365) ?? USUAL.certificateDays,
    ...(status && { status }),
    ...(slowest && { slowest }),
    ...(contains && { contains }),
  };
  return { site, config };
}

/** `sent` is what was filled in before, when it was refused. */
function fields(store: Store, job: Job | undefined, sent: URLSearchParams | undefined): Html {
  // The fields have the names that `Site` and `JobConfig` use.
  const usual = { schedule: "every 5 minutes", ...USUAL };
  const saved: Record<string, string | number> = { ...usual, ...job?.site, ...job?.config };
  const value = (name: string) => sent?.get(name) ?? saved[name] ?? "";
  const input = (name: string, words: string, extra = html``) =>
    html`<label>${words} <input name="${name}" value="${value(name)}" ${extra} /></label>`;
  const whole = (least: number, most: number) =>
    html`type="number" min="${least}" max="${most}" required`;
  const option =
    (chosen: string) =>
    ([one, shown]: [string, string]) =>
      html`<option value="${one}" ${one === chosen && html`selected`}>${shown}</option>`;
  const select = (name: string, words: string, options: [string, string][]) =>
    html`<label
      >${words}
      <select name="${name}">
        ${options.map(option(String(value(name))))}
      </select></label
    >`;
  // The job page takes any schedule, so it may be one that isn't in the list.
  const every = [...new Set([...EVERY, String(value("schedule"))])].filter(Boolean);
  const often = every.map((one): [string, string] => [one, one]);
  const projects = store.projects().map(({ id, name }): [string, string] => [String(id), name]);
  return html`<form method="post" class="fields">
    ${
      !job &&
      html`${input("name", "Name", html`required maxlength="100"`)}
      ${projects.length > 1 && select("project", "Project", projects)}
      ${input("env", "Environment", html`required maxlength="100"`)}`
    }
    ${input("url", "Address", html`type="url" required placeholder="https://example.com/health"`)}
    ${select("schedule", "How often", often)}
    ${input("timeout", "Give up after (seconds)", whole(1, 30))}
    ${input("status", "Expected status (empty is any from 200 to 299)", html`type="number" min="200" max="599"`)}
    ${input("contains", "Text that the page's source must contain (optional)", html`maxlength="200"`)}
    ${input("slowest", "Slowest right answer, in seconds (optional)", html`type="number" min="0.1" max="30" step="0.1"`)}
    ${input("certificateDays", "Warn this many days before the certificate expires (0 is never)", whole(0, 365))}
    ${input("failures", "Failures in a row before an alert", whole(1, 100))}
    <button>${job ? "Save" : "Add"}</button>
  </form>`;
}

function show(
  store: Store,
  user: string,
  job: Job | undefined,
  sent?: URLSearchParams,
  problem?: string,
): Page {
  const wrong = problem && html`<p role="alert" class="bad">${problem}</p>`;
  const status = problem ? 400 : 200;
  if (job) {
    const body = html`${wrong} ${fields(store, job, sent)}
      <p><a href="/jobs/${job.id}">See how it is doing, pause it or delete it</a></p>`;
    return page({ heading: `Change ${job.name}`, body, user, at: "/checks", status });
  }
  const checks = store.jobs().filter(({ site }) => site);
  const body = html`${wrong}
    <p>
      Hoofbeat asks for a web page or an API again and again, and alerts you when the answer is
      wrong, slow or missing. A failure is tried again at once before it counts.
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
              <a href="/checks/${id}">change</a>
            </span>
          </div>
          <small>${site?.url}</small>
        </li>`;
      })}
    </ul>
    <h2>New check</h2>
    ${fields(store, undefined, sent)}`;
  return page({ heading: "Website checks", body, user, at: "/checks", status });
}

/** `id` is a check's job, or nothing for all checks. `undefined` means there is no such check. */
export async function checksPage(
  store: Store,
  user: string,
  id: number | undefined,
  form: URLSearchParams | undefined,
  now: number,
): Promise<Page | undefined> {
  const job = id ? store.job(id) : undefined;
  if (id && !job?.site) return undefined;
  if (!form) return show(store, user, job);
  try {
    const { site, config } = read(form);
    if (job) {
      await store.write(() => {
        const fresh = store.job(job.id);
        if (!fresh) return;
        if (fresh.site?.url !== site.url) store.closeWarnings(job.id, now);
        store.setSite(job.id, site);
        // It runs again at once, unless it is paused.
        const due = fresh.state.status === "paused" ? null : now;
        store.update(fresh, { ...fresh.config, ...config }, { ...fresh.state, due }, now);
      });
      return redirect(`/jobs/${job.id}`);
    }
    const name = form.get("name")?.trim().slice(0, 100).toWellFormed();
    const env = form.get("env")?.trim().slice(0, 100).toWellFormed() || USUAL.env;
    if (!name) throw new Refused("A check needs a name.");
    const all = store.projects();
    const project = all.find((one) => String(one.id) === form.get("project")) ?? all[0];
    if (!project) throw new Refused("Add a project first.");
    const ping: Ping = { job: name, env, state: "ok", config };
    const id = await store.write(() => store.addCheck(project.id, ping, site, now));
    return redirect(`/jobs/${id}`);
  } catch (error) {
    if (!(error instanceof Refused || error instanceof StoreError)) throw error;
    return show(store, user, job, form, error.message);
  }
}
