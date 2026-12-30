// The page of open and past alerts, and what became of each message about them.
import { title, type Alert, type Alerts, type Sent } from "./alerts.ts";
import { filterOf } from "./frame.ts";
import type { User } from "./people.ts";
import { duration, isBroken } from "./rules.ts";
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
  tags: (place: { project: number; env: string }) => Html;
  answered: (alert: Alert) => Html | false;
}

export function historyPages(alerts: Alerts, clock: () => number, { ago, tags, answered }: Kit) {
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
      return html`<ul>
        ${sent.map((one) => html`<li>${fate(one)}<br /><small>${EVENTS[one.event]}</small></li>`)}
      </ul>`;
    // Why is not kept: no channel hears about it, the environment was quiet, or its jobs are gone.
    const quiet = html` <strong>${alert.env}</strong> is a quiet environment.`;
    return html`<p>No message was sent.${alerts.isQuiet(alert.env) && quiet}</p>`;
  }

  function list(user: User, params: URLSearchParams): Page {
    const given = Number(params.get("before"));
    const before = Number.isSafeInteger(given) && given > 0 ? given : undefined;
    const filter = filterOf(params);
    const open = before ? [] : alerts.list(PAGE + 1, { ...filter, open: true });
    const past = alerts.list(PAGE + 1, { ...filter, open: false, before });
    const show = (alert: (typeof past)[number]) => {
      const { id, jobs, opened, closed, acked, deliveries } = alert;
      const reason = jobs.find((job) => isBroken(job.status))?.reason;
      const lasted = closed && duration(Math.max(1, Math.round((closed - opened) / 1000)));
      const lost = deliveries.filter(({ done, error }) => !done || error);
      const look = acked ? "card answered" : "card";
      return html`<li class="${closed ? "" : look}">
        <div class="row">
          <a class="short" href="/alerts/${id}"><strong>${title(jobs)}</strong></a>
          <small>${tags(alert)} ${ago(opened)}${lasted && `, over after ${lasted}`}</small>
        </div>
        ${!closed && reason && html`<p class="short">${reason}</p>`}
        ${answered(alert) || (!closed && html`<p class="muted">Nobody has answered yet.</p>`)}
        ${lost[0] && html`<p>${fate(lost[0])}</p>`}
        ${
          deliveries.length
            ? html`<details>
                <summary>
                  Messages: ${deliveries.length - lost.length}
                  sent${lost.length > 0 && `, ${lost.length} not sent`}
                </summary>
                ${messages(alert)}
              </details>`
            : messages(alert)
        }
      </li>`;
    };
    const body = html`${
        !alerts.channels.length &&
        html`<p role="alert" class="bad">
          No channel is set up, so nobody is told. An admin can add one under Channels.
        </p>`
      }
      ${
        !before &&
        html`<h2>Open</h2>
          ${!open.length && html`<p class="good">Nothing is open.</p>`}
          <ul>
            ${open.slice(0, PAGE).map(show)}
          </ul>
          ${open.length > PAGE && html`<p>More are open. These are the newest ${PAGE}.</p>`}`
      }
      <h2>Past</h2>
      ${!past.length && html`<p>${before ? "No more alerts." : "No alerts yet."}</p>`}
      <ul>
        ${past.slice(0, PAGE).map(show)}
      </ul>
      <nav aria-label="Pages">
        ${before && html`<a href="/alerts">Newest</a>`}
        ${past.length > PAGE && html`<a href="/alerts?before=${past[PAGE - 1]?.id}">Older</a>`}
      </nav>`;
    return page({ heading: "Alerts", body, user, at: "/alerts", refresh: 60 });
  }
  return { list, messages };
}
