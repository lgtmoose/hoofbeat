// Makes the data of one error readable: the app's own code, the steps before it, the request, the
// person and the tags. It comes from our SDKs or from Sentry's, and can be anything.
import { at } from "./events.ts";
import { framesOf } from "./grouping.ts";
import { fields, list } from "./ingest.ts";
import type { Event } from "./store.ts";
import { html } from "./web.ts";

/** The most places in the app's own code. */
const MAX_PLACES = 10;
/** The most steps and tags. Our SDKs send up to 30 and 50. */
const MAX_STEPS = 30;
const MAX_TAGS = 50;

const print = (value: unknown) => {
  if (value === null || value === undefined) return "";
  return (typeof value === "string" ? value : JSON.stringify(value)).slice(0, 200);
};

/** Where the app's own code was, innermost first. Nothing if there is no library to leave out. */
export function ownCode(event: Event) {
  const frames = framesOf(event);
  const own = frames.filter((frame) => frame.own && frame.file);
  const others = frames.length - own.length;
  if (!own.length || !others) return undefined;
  const lines = own.map(
    ({ function: name, file, line, code }) =>
      `${name ? `${name} (${file}:${line ?? "?"})` : `${file}:${line ?? "?"}`}${code ? `\n    ${code}` : ""}`,
  );
  // A cause was called from the same places as its error.
  const text = [...new Set(lines)].slice(0, MAX_PLACES).join("\n");
  return { text, others: `${others} ${others === 1 ? "line" : "lines"}` };
}

/** What happened before the error, oldest first. */
export function stepsOf(data: unknown) {
  const { attributes, breadcrumbs } = fields(data);
  const ours = list(fields(attributes)["hoofbeat.steps"]).map((step): [number, string] => {
    const [, time = "", text] = /^(\d{4}-\S+Z) (.*)$/s.exec(print(step)) ?? [];
    return [Date.parse(time), text ?? print(step)];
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

/** Who was affected, what was asked for, and the tags. */
export function whatWas(data: unknown) {
  const sent = fields(data);
  const own = fields(sent["attributes"]);
  const [user, request] = [fields(sent["user"]), fields(sent["request"])];
  const response = fields(fields(sent["contexts"])["response"]);
  const names = [own["user.id"], user["id"], user["email"], user["username"]];
  const person = names.map(print).find(Boolean);
  const asked = [
    own["http.request.method"] ?? request["method"],
    own["http.route"] ?? request["url"],
  ];
  const status = print(own["http.response.status_code"] ?? response["status_code"]);
  const tags = Object.entries({ ...fields(sent["tags"]), ...own }).filter(
    ([name]) => !/^(?:exception|http|user)\.|^hoofbeat\.(?:steps|component_stack|run)$/.test(name),
  );
  const link = (name: string, value: string) =>
    html`<a href="/errors?${new URLSearchParams({ text: `${name}:${value}` }).toString()}"
      >${value}</a
    >`;
  const facts = [
    ["Request", asked.map(print).join(" ").trim()],
    ["Status", status],
    ["User", person && link("user", person)],
    ...tags.slice(0, MAX_TAGS).map(([name, value]) => [print(name), link(name, print(value))]),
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
