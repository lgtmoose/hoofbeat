// The page that adds and changes website checks. Everything else about a check is on its job page.
import type { Site } from "./checks.ts";
import { duration } from "./rules.ts";
import { check, fromText, refusal, save, SHAPES, SITE, USUAL, type Fields } from "./setup.ts";
import type { Job, Store } from "./store.ts";
import { html, LOOK, page, redirect, type Html, type Page } from "./web.ts";

const EVERY = [30, 60, 120, 300, 600, 900, 1800, 3600, 21_600, 86_400].map(
  (seconds) => `every ${duration(seconds)}`,
);
/** What a refusal calls the fields. */
const WORDS = {
  timeout: "The timeout",
  status: "The expected status",
  slowest: "The slowest answer",
  certificateDays: "Days",
  failures: "Failures in a row",
};

/** What a check does, on its job page. */
export const aboutCheck = ({ id, site }: Job) =>
  site &&
  html`<p>
      Hoofbeat asks for <strong>${site.url}</strong>. <a href="/checks/${id}">Change this check</a>
    </p>
    ${restricted(site)}`;

const restricted = ({ publicOnly }: Site) =>
  publicOnly &&
  html`<p>
    An agent chose this address, so this check never asks a private address. To lift that, enter
    another address.
  </p>`;

/** `sent` is what was filled in before, when it was refused. */
function fields(store: Store, job: Job | undefined, sent: URLSearchParams | undefined): Html {
  // The fields have the names that `Site` and `JobConfig` use.
  const saved: Fields = { ...USUAL, ...job?.site, ...job?.config };
  const value = (name: string) => sent?.get(name) ?? ((saved[name] ?? "") as string | number);
  const input = (name: string, words: string, extra = html``) =>
    html`<label>${words} <input name="${name}" value="${value(name)}" ${extra} /></label>`;
  const whole = (least: number, most: number) =>
    html`type="number" min="${least}" max="${most}" required`;
  const select = (name: string, words: string, all: string[], shown = all) => {
    const options = all.map((one, index) => {
      const chosen = one === String(value(name)) && html`selected`;
      return html`<option value="${one}" ${chosen}>${shown[index]}</option>`;
    });
    const box = html`<select name="${name}">
      ${options}
    </select>`;
    return html`<label>${words} ${box}</label>`;
  };
  // The job page takes any schedule, so it may be one that isn't in the list.
  const every = [...new Set([...EVERY, String(value("schedule"))])];
  const projects = store.projects();
  const ids = projects.map(({ id }) => String(id));
  const names = projects.map(({ name }) => name);
  return html`<form method="post" class="fields">
    ${
      !job &&
      html`${input("name", "Name", html`required maxlength="100"`)}
      ${ids.length > 1 && select("project", "Project", ids, names)}
      ${input("env", "Environment", html`required maxlength="100"`)}`
    }
    ${input("url", "Address", html`type="url" required placeholder="https://example.com/health"`)}
    ${select("schedule", "How often", every)}
    ${input("timeout", "Give up after (seconds)", whole(1, 30))}
    ${input("status", "Expected status (empty is any from 200 to 299)", html`type="number" min="200" max="599"`)}
    ${input("contains", "Text that the page's source must contain (optional)", html`maxlength="200"`)}
    ${input("slowest", "Slowest right answer, in seconds (optional)", html`type="number" min="0.1" max="30" step="0.1"`)}
    ${input("certificateDays", "Warn this many days before the certificate expires (0 is never)", whole(0, 365))}
    ${input("failures", "Failures in a row before an alert", whole(1, 1000))}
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
  const shared = { user, at: "/checks", status: problem ? 400 : 200 };
  if (job) {
    const body = html`${wrong} ${job.site && restricted(job.site)} ${fields(store, job, sent)}
      <p><a href="/jobs/${job.id}">See how it is doing, pause it or delete it</a></p>`;
    return page({ heading: `Change ${job.name}`, body, ...shared });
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
  return page({ heading: "Website checks", body, ...shared });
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
  const shape = SHAPES.check;
  // An empty field is the default, also when it wasn't sent.
  const none = Object.fromEntries(Object.keys(SITE).map((name) => [name, null]));
  const { project, name, env, ...settings } = { ...none, ...fromText(shape, form) };
  // By its number: a name could be another one's number.
  const place = { name, env, project: project ? Number(project) : store.projects()[0]?.id };
  try {
    const given = check(shape, job ? [] : ["name"], { ...settings, ...(!job && place) }, WORDS);
    const target = job ? { id: job.id } : { isNew: true };
    const saved = await save(store, "check", given, { by: user, now }, target);
    return redirect(`/jobs/${saved.job.id}`);
  } catch (error) {
    return show(store, user, job, form, refusal(error));
  }
}
