// Makes the data of one error readable: the app's own code, the steps before it, the request, the
// person and the tags. It comes from our SDKs or from Sentry's, and can be anything.
import { facts } from "./frame.ts";
import { framesOf } from "./grouping.ts";
import { fields, list } from "./ingest.ts";
import type { Event } from "./store.ts";
import { html, type Html } from "./web.ts";

/** The most places in the app's own code. */
const MAX_PLACES = 10;
/** The most steps and tags. Our SDKs send up to 30 and 50. */
const MAX_STEPS = 30;
const MAX_TAGS = 50;

/** What the page shows already. The app's own tags can start like these. */
const SHOWN = new Set([
  "exception.type",
  "exception.message",
  "exception.stacktrace",
  "user.id",
  "http.request.method",
  "http.route",
  "http.response.status_code",
  "hoofbeat.steps",
  "hoofbeat.component_stack",
  "hoofbeat.run",
]);

const print = (value: unknown) => {
  if (value === null || value === undefined) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
};

/** The tag in route:/checkout. None in "TypeError: x", Cart::total, 127.0.0.1:5432 and https://x. */
export function tagIn(text: string) {
  const [, name, value] = /^([a-z_][^\s:]*):(?!\/\/)([^\s:].*)$/i.exec(text) ?? [];
  return name && value ? { name, value } : undefined;
}

const where = ({ function: name, file, line }: ReturnType<typeof framesOf>[number]) =>
  name ? `${name} (${file}:${line ?? "?"})` : `${file}:${line ?? "?"}`;

/** Where the app's own code was, innermost first. Nothing if there is no library to leave out. */
export function ownCode(event: Event) {
  const frames = framesOf(event);
  const own = frames.filter((frame) => frame.own && frame.file);
  const others = frames.length - own.length;
  if (!own.length || !others) return undefined;
  // A cause was called from the same places as its error.
  const places = [...new Map(own.map((frame) => [where(frame) + frame.code, frame])).values()];
  const shown = html`<ol class="frames">
    ${places.slice(0, MAX_PLACES).map((frame) => {
      const { function: name, file, line = "?", code } = frame;
      return html`<li>
        ${name ? html`<strong>${name}</strong> <span>(${file}:${line})</span>` : where(frame)}
        ${code && html`<code data-line="${line}">${code}</code>`}
      </li>`;
    })}
  </ol>`;
  return { shown, others: `${others} ${others === 1 ? "line" : "lines"}` };
}

/** What happened before the error, oldest first. */
export function stepsOf(data: unknown) {
  const { attributes, breadcrumbs } = fields(data);
  type Step = [time: number, kind: string, text: string];
  const ours = list(fields(attributes)["hoofbeat.steps"]).map((step): Step => {
    const [, time = "", text] =
      /^(\d{4}-\S{1,30}Z) (.*)$/s.exec(typeof step === "string" ? step : "") ?? [];
    return [Date.parse(time), "", print(text ?? step)];
  });
  const theirs = list(fields(breadcrumbs)["values"] ?? breadcrumbs).map((step): Step => {
    // It says how many were cut here.
    if (typeof step === "string") return [NaN, "", print(step)];
    const { timestamp, category, message, data: more } = fields(step);
    const { method, url, status_code: status } = fields(more);
    const what = message || (url ? [method, url, status].map(print).join(" ") : more);
    const time = typeof timestamp === "number" ? timestamp * 1000 : Date.parse(print(timestamp));
    return [time, print(category), print(what)];
  });
  const all = [...ours, ...theirs];
  return (
    all.length > 0 &&
    html`<h2>Before the error <small>UTC</small></h2>
      ${all.length > MAX_STEPS && html`<p class="muted">The last ${MAX_STEPS} steps. Below is everything that was sent.</p>`}
      <ol class="steps">
        ${all.slice(-MAX_STEPS).map(([time, kind, text]) => {
          const iso = Math.abs(time) < 8e15 && new Date(time).toISOString();
          return html`<li>
            ${iso ? html`<time datetime="${iso}" title="${iso}">${iso.slice(11, 19)}</time>` : html`<time></time>`}
            <span>${kind && html`<b>${kind}</b>`} ${text}</span>
          </li>`;
        })}
      </ol>`
  );
}

/** Who was affected, what was asked for, and the tags. */
export function whatWas(data: unknown) {
  const sent = fields(data);
  const own = fields(sent["attributes"]);
  const [user, request] = [fields(sent["user"]), fields(sent["request"])];
  const response = fields(fields(sent["contexts"])["response"]);
  const names = [own["user.id"], user["id"], user["email"], user["username"]];
  const person = names.find((name) => print(name));
  const asked = [
    own["http.request.method"] ?? request["method"],
    own["http.route"] ?? request["url"],
  ];
  const status = print(own["http.response.status_code"] ?? response["status_code"]);
  const tags = [
    ...Object.entries(fields(sent["tags"])),
    ...Object.entries(own).filter(([name]) => !SHOWN.has(name)),
  ];
  /** Only what the search finds again is a link. */
  const link = (name: string, value: unknown) => {
    const shown = print(value);
    const text = `${name}:${shown}`;
    const isWhole = typeof value !== "object" && shown.length <= 200 && name.length <= 200;
    return isWhole && text === text.trim() && tagIn(text)?.name === name
      ? html`<a href="/errors?${new URLSearchParams({ text }).toString()}">${shown}</a>`
      : shown;
  };
  const all: [string, Html | string][] = [
    ["Request", asked.map(print).join(" ").trim()],
    ["Status", status],
    ["User", link("user", person)],
    ...tags
      .slice(0, MAX_TAGS)
      .map(([name, value]): [string, Html | string] => [print(name), link(name, value)]),
  ];
  return (
    all.some(([, value]) => value) &&
    html`<h2>Request and tags</h2>
      <div class="tags">${facts(all)}</div>`
  );
}
