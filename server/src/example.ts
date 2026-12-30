// Makes the data of one error readable: the app's own code, the steps before it, the request, the
// person and the tags. It comes from our SDKs or from Sentry's, and can be anything.
import { at } from "./events.ts";
import { framesOf, withoutLibraries } from "./grouping.ts";
import { fields, list } from "./ingest.ts";
import type { Event } from "./store.ts";
import { html } from "./web.ts";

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

/** What redact.ts puts in place of a secret is the same for everybody. A person's email code isn't. */
const isRemoved = (value: unknown) => print(value).includes(" removed]");

/** The tag in route:/checkout. None in "TypeError: x", Cart::total, 127.0.0.1:5432 and https://x. */
export function tagIn(text: string) {
  const [, name, value] = /^([a-z_][^\s:]*):(?!\/\/)([^\s:].*)$/i.exec(text) ?? [];
  return name && value ? { name, value } : undefined;
}

/** The stack trace without libraries. Nothing if there is none to leave out, or nothing else. */
export function ownCode(event: Event) {
  const sent = fields(fields(event.data)["attributes"])["exception.stacktrace"];
  const { text, own, others } =
    typeof sent === "string" ? withoutLibraries(sent) : ownFrames(event);
  if (!own || !others) return undefined;
  return { text, others: `${others} ${others === 1 ? "line" : "lines"}` };
}

/** The frames of Sentry's SDKs, innermost first. */
function ownFrames(event: Event) {
  const frames = framesOf(event);
  const own = frames.filter((frame) => frame.own && frame.file);
  const lines = own.map(
    ({ function: name, file, line, code }) =>
      `${name ? `${name} (${file}:${line ?? "?"})` : `${file}:${line ?? "?"}`}${code ? `\n    ${code}` : ""}`,
  );
  const text = lines.slice(0, MAX_PLACES).join("\n");
  return { text, own: own.length, others: frames.length - own.length };
}

/** What happened before the error, oldest first. */
export function stepsOf(data: unknown) {
  const { attributes, breadcrumbs } = fields(data);
  const ours = list(fields(attributes)["hoofbeat.steps"]).map((step): [number, string] => {
    const [, time = "", text] =
      /^(\d{4}-\S{1,30}Z) (.*)$/s.exec(typeof step === "string" ? step : "") ?? [];
    return [Date.parse(time), print(text ?? step)];
  });
  const theirs = list(fields(breadcrumbs)["values"] ?? breadcrumbs).map(
    (step): [number, string] => {
      // It says how many were cut here.
      if (typeof step === "string") return [NaN, print(step)];
      const { timestamp, category, message, data: more } = fields(step);
      const { method, url, status_code: status } = fields(more);
      const what = message || (url ? [method, url, status].map(print).join(" ") : more);
      const time = typeof timestamp === "number" ? timestamp * 1000 : Date.parse(print(timestamp));
      return [time, `${print(category)} ${print(what)}`];
    },
  );
  const all = [...ours, ...theirs];
  return (
    all.length > 0 &&
    html`<h3>Before the error</h3>
      <p class="muted">
        ${all.length > MAX_STEPS && `The last ${MAX_STEPS} steps. Below is everything that was sent.`}
        Times are in UTC.
      </p>
      <ul>
        ${all
          .slice(-MAX_STEPS)
          .map(
            ([time, text]) =>
              html`<li class="step">${Math.abs(time) < 8e15 && at(time)} ${text}</li>`,
          )}
      </ul>`
  );
}

/** Who was affected, what was asked for, and the tags. Their links lead to errors with this status. */
export function whatWas(data: unknown, status: string) {
  const sent = fields(data);
  const own = fields(sent["attributes"]);
  const [user, request] = [fields(sent["user"]), fields(sent["request"])];
  const response = fields(fields(sent["contexts"])["response"]);
  const names = [own["user.id"], user["id"], user["email"], user["username"]];
  const person = names.find((name) => print(name) && !isRemoved(name)) ?? names.find(print);
  const asked = [
    own["http.request.method"] ?? request["method"],
    own["http.route"] ?? request["url"],
  ];
  const answered = print(own["http.response.status_code"] ?? response["status_code"]);
  const tags = [
    ...Object.entries(fields(sent["tags"])),
    ...Object.entries(own).filter(([name]) => !SHOWN.has(name)),
  ];
  /** Only what the search finds again is a link. */
  const link = (name: string, value: unknown) => {
    const shown = print(value);
    const text = `${name}:${shown}`;
    const isWhole =
      !isRemoved(value) && typeof value !== "object" && shown.length <= 200 && name.length <= 200;
    return isWhole && text === text.trim() && tagIn(text)?.name === name
      ? html`<a href="/errors?${new URLSearchParams({ text, status }).toString()}">${shown}</a>`
      : shown;
  };
  const facts = [
    ["Request", asked.map(print).join(" ").trim()],
    ["Status", answered],
    ["User", link("user", person)],
    ...tags.slice(0, MAX_TAGS).map(([name, value]) => [print(name), link(name, value)]),
  ].filter(([, value]) => value);
  return (
    facts.length > 0 &&
    html`<dl class="facts">
      ${facts.map(
        ([name, value]) =>
          html`<div>
            <dt>${name}</dt>
            <dd>${value}</dd>
          </div>`,
      )}
    </dl>`
  );
}
