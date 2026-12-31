// The page of open and past alerts, and what became of each message about them.
import { title, why, type Alert, type Alerts, type Change, type Sent } from "./alerts.ts";
import { filterOf, pages, placesOf, table } from "./frame.ts";
import { oneLine } from "./grouping.ts";
import { may, type User } from "./people.ts";
import { duration, isBroken } from "./rules.ts";
import type { Filter, Store } from "./store.ts";
import { html, page, type Html, type Page } from "./web.ts";

const PAGE = 30;
const EVENTS: Record<Sent["event"], string> = {
  opened: "First message",
  updated: "Update",
  recovered: "Recovery",
  acknowledged: "Answer",
  reminder: "Reminder",
  test: "Test",
};

interface Kit {
  ago: (time: number) => Html;
  soon: (time: number) => Html;
  answered: (alert: Alert) => Html | false;
  answer: (alert: Alert, user: User, key: null) => Html;
}
type Listed = Alert & { jobs: Change[]; deliveries?: Sent[] };

/** The mark of an alert: over, somebody is on it, or nobody is. */
export function lookOf({ closed, acked }: Pick<Alert, "closed" | "acked">) {
  if (closed) return "good";
  return acked ? "idle" : "bad";
}

const over = ({ closed, acked }: Alert) => {
  if (closed) return "over";
  return acked ? "somebody is on it" : "nobody is on it";
};

export function historyPages(store: Store, alerts: Alerts, clock: () => number, kit: Kit) {
  const { ago, soon, answered, answer } = kit;
  const fate = ({ channel, done, error, attempts, next, created }: Sent): Html => {
    const times = `${attempts} ${attempts === 1 ? "time" : "times"}`;
    if (done && error)
      return html`<span class="bad">${channel}: given up</span> after being refused ${times}:
        ${error}`;
    if (done)
      return html`<span class="good">${channel}: sent</span>
        ${ago(done)}${attempts > 0 && `, after being refused ${times}`}`;
    if (!alerts.channels.some(({ name }) => name === channel))
      return html`<span class="idle">${channel}: not sent</span>. This channel is no longer set up.`;
    if (error)
      return html`<span class="bad">${channel}: refused ${times}</span>: ${error}.
        ${next > clock() ? html`Trying again ${ago(next)}.` : "Trying again now."}`;
    return html`<span class="idle">${channel}: waiting</span> since ${ago(created)}`;
  };

  /** Every message about an alert, newest first. */
  function messages(alert: Alert): Html {
    const sent = alerts.deliveries(alert.id).toReversed();
    if (sent.length)
      return table(
        "Messages",
        ["Channel"],
        sent.map(
          (one) =>
            html`<tr>
              <td class="full">${fate(one)} <small>${EVENTS[one.event]}</small></td>
            </tr>`,
        ),
      );
    // Why is not kept: no channel hears about it, the environment was quiet, or its jobs are gone.
    return unsent(alert);
  }
  const unsent = ({ env }: Alert) =>
    html`<p>
      No message was sent.
      ${alerts.isQuiet(env) && html`<strong>${env}</strong> is a quiet environment.`}
    </p>`;

  /** What is wrong, who is on it, and the buttons to answer. Of past ones, how long they took. */
  function lines(name: string, all: Listed[], user: User, chosen: Filter, isPast = false) {
    const places = placesOf(store, chosen);
    const row = (alert: Listed) => {
      const { id, jobs, opened, closed, deliveries } = alert;
      const broken = jobs.filter((job) => isBroken(job.status));
      const [only] = broken;
      const lost = deliveries?.filter(({ done, error }) => !done || error) ?? [];
      const look = lookOf(alert);
      return html`<tr>
        <td>
          <span class="mark ${look}" role="img" title="${over(alert)}"></span>
          <a href="/alerts/${id}">${title(jobs)}</a> <small>${places(alert)}</small>
          <small class="sub"
            >${broken.length > 1 ? broken.map(({ job }) => oneLine(job)).join(", ") : only && why(only)}</small
          >
          ${answered(alert) || (!closed && !may(user, "member") && html`<p>Nobody has answered yet.</p>`)}
          ${lost[0] && html`<p>${fate(lost[0])}${lost.length > 1 && ` Messages not sent: ${lost.length}.`}</p>`}
          ${deliveries?.length === 0 && unsent(alert)}
        </td>
        ${isPast && html`<td class="when">${closed && duration(Math.max(1, Math.round((closed - opened) / 1000)))}</td>`}
        <td class="when">${soon(opened)}</td>
        ${!isPast && html`<td class="act">${alert.acked === null && may(user, "member") && answer(alert, user, null)}</td>`}
      </tr>`;
    };
    const heads = isPast
      ? ["Alert", ["Lasted", "when"], ["Opened", "when"]]
      : ["Alert", ["Since", "when"], ["", "act"]];
    return table(name, heads as Parameters<typeof table>[1], all.map(row));
  }

  function list(user: User, params: URLSearchParams): Page {
    const given = Number(params.get("before"));
    const before = Number.isSafeInteger(given) && given > 0 ? given : undefined;
    const filter = filterOf(params);
    const open = before ? [] : alerts.list(PAGE + 1, { ...filter, open: true });
    const past = alerts.list(PAGE + 1, { ...filter, open: false, before });
    const body = html`${
        !alerts.channels.length &&
        html`<p role="alert" class="note">
          No channel is set up, so nobody is told.
          ${may(user, "admin") ? html`<a href="/channels">Add a channel</a>` : "An admin can add one."}
        </p>`
      }
      ${
        !before &&
        html`<h2>Open</h2>
          ${open.length ? lines("Open alerts", open.slice(0, PAGE), user, filter) : html`<p class="good">Nothing is open.</p>`}
          ${open.length > PAGE && html`<p class="muted">More are open. These are the newest ${PAGE}.</p>`}`
      }
      <h2>Past</h2>
      ${past.length ? lines("Past alerts", past.slice(0, PAGE), user, filter, true) : html`<p class="muted">${before ? "No more alerts." : "No alerts yet."}</p>`}
      ${pages([before && ["/alerts", "Newest"], past.length > PAGE && [`/alerts?before=${past[PAGE - 1]?.id}`, "Older"]])}`;
    return page({ heading: "Alerts", body, user, at: "/alerts", refresh: 60 });
  }
  return { list, messages, table: lines };
}
