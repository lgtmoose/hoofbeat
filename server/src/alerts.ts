// Turns job changes into messages. One problem is one alert, and one thread in each channel.
// Messages wait in SQLite until a channel takes them, so they survive a restart or an outage.
import { createHmac, randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import addressparser from "nodemailer/lib/addressparser/index.js";
import { ask, Refused, servicesFrom, type Send } from "./channels.ts";
import { oneLine } from "./grouping.ts";
import { clock, duration, isBroken, type JobConfig, type Status } from "./rules.ts";
import { sameEnv, type Filter, type Store } from "./store.ts";

/** Jobs that break this soon after each other share one alert. */
const JOIN_MS = 5 * 60_000;
/** How long an error waits for its job to fail. The two are sent together. */
const WAIT_MS = 5000;
/** What breaks this soon after a deploy names it. */
const DEPLOYED_MS = 3_600_000;
/** The most errors of one alert that are listed. */
const MAX_SHOWN = 1000;
const GIVE_UP_MS = 86_400_000;
const TIMEOUT = 10_000;
export const MAX_LINES = 10;
/** The most that an LGTMoose routine webhook reads, in characters. */
const MAX_WEBHOOK = 10_000;

/** The project's name, when there is more than one. */
const NAMED = `(SELECT name FROM projects
  WHERE id = project AND (SELECT count(*) FROM projects) > 1) AS project`;

/** The names in a channel are trimmed, but those that a ping or an SDK sent aren't. */
const trimmed = (name: string) => `trim(${name}, char(9, 10, 13, 32))`;

/** Does a row of `channels` hear about a `place`, which has a project and an environment? */
const HEARS = `coalesce(channels.project, place.project) = place.project
  AND (envs IS NULL OR lower(${trimmed("place.env")}) IN (SELECT lower(value) FROM json_each(envs)))`;

export interface Change {
  job: string;
  env: string;
  status: Status;
  reason: string;
  /** Which deploys may be the cause. */
  deployed?: { id: number; text: string }[];
  time: number;
  /** Set when this is an error, and `job` its title. */
  issue?: number;
  /** Set when there is more than one project. */
  project?: string | null;
}

const UTC = JSON.stringify({ timezone: "UTC" });

/** An error knows its deploy, and a job when it broke. */
interface Row extends Change {
  projectId: number;
  deploy?: number | null;
  broke?: number | null;
  noticed?: number;
  config?: string;
}

export interface Message {
  /** The same on every try, so a receiver can drop a repeat. */
  id: string;
  event: "opened" | "updated" | "recovered" | "acknowledged" | "reminder" | "test";
  alert: number;
  title: string;
  /** Where to see it and acknowledge it, without signing in. */
  url: string;
  /** What is new in this message. */
  changes: Change[];
  /** The latest state of every job in the alert. */
  jobs: Change[];
  /** Did something break that wasn't broken before, or is this a reminder? Not once it is over or
   * answered. */
  urgent?: boolean;
}

export interface Channel {
  name: string;
  /** It is stored, but the settings of this server don't let it send anything. */
  isBroken?: true;
  /** For a service that keeps an incident open until it is told that the problem is over: what to
   * remember as the thread before a message is sent. */
  reserve?: (message: Message, thread: string | undefined, opened: number) => string;
  /** Sends a message, into `thread` when there is one, and returns what to remember as the thread.
   * Empty is to forget it. `opened` is when the alert began. */
  send(message: Message, thread: string | undefined, opened: number): Promise<string | undefined>;
}

interface Delivery {
  id: number;
  alert: number;
  event: Message["event"];
  first: number;
  last: number;
  created: number;
  attempts: number;
  note: string | null;
}

/** What became of a message to one channel. */
export interface Sent {
  channel: string;
  event: Message["event"];
  created: number;
  /** How often it was refused. */
  attempts: number;
  /** When it was sent, or given up if there is an `error`. */
  done: number | null;
  error: string | null;
  /** When it is tried again. */
  next: number;
}

export interface Alert {
  id: number;
  kind: "job" | "error";
  project: number;
  env: string;
  opened: number;
  closed: number | null;
  acked: number | null;
  acked_by: string | null;
  /** When to say again that it is still broken. */
  remind: number | null;
}

export interface AlertOptions {
  link?: (alert: number) => string;
  /** Environments whose problems are shown but not sent. */
  quiet?: string[];
  /** How long to wait before repeating an alert that nobody answered. 0 is never. */
  remindMs?: number;
}

export class Alerts {
  channels: Channel[];
  #store: Store;
  #options: Required<AlertOptions>;
  #busy = new Set<string>();
  /** Until when a channel that asked for a pause is left alone. */
  #paused = new WeakMap<Channel, number>();
  /** What a full disk kept from being stored: which messages were sent, their threads, and when to
   * try again. */
  #unsaved = new Map<
    number,
    { sent: boolean; ref?: string | undefined; next: number; channel: Channel }
  >();

  constructor(store: Store, channels: Channel[], options: AlertOptions = {}) {
    this.#store = store;
    this.#options = { link: () => "", quiet: [], remindMs: 0, ...options };
    this.channels = channels;
  }

  /** Puts new changes into alerts and queues one message per alert. Runs inside `write()`. */
  group(now: number) {
    const store = this.#store;
    const changes = store.rows(
      `SELECT changes.id, job, project, env, status FROM changes JOIN jobs ON jobs.id = job
       WHERE grouped = 0 ORDER BY changes.id`,
    ) as { id: number; job: number; project: number; env: string; status: Status }[];
    const remind = this.#options.remindMs ? now + this.#options.remindMs : null;
    const touched = new Map<number, { first: number; last: number }>();
    for (const { id, job, project, env, status } of changes) {
      const find = (sql: string, ...values: (number | string)[]) =>
        store.rows(sql, ...values)[0]?.["id"] as number | undefined;
      let alert = find(
        `SELECT alerts.id FROM alerts JOIN changes ON alert = alerts.id
         WHERE closed IS NULL AND job = ? LIMIT 1`,
        job,
      );
      if (!alert && isBroken(status))
        alert =
          find(
            `SELECT id FROM alerts
             WHERE closed IS NULL AND kind = 'job' AND project = ? AND env = ? AND opened > ?
             LIMIT 1`,
            project,
            env,
            now - JOIN_MS,
          ) ??
          Number(
            store.run(
              "INSERT INTO alerts (project, env, opened, remind) VALUES (?, ?, ?, ?)",
              project,
              env,
              now,
              this.isQuiet(env) ? null : remind,
            ).lastInsertRowid,
          );
      store.run("UPDATE changes SET grouped = 1, alert = ? WHERE id = ?", alert ?? null, id);
      if (alert) touched.set(alert, { first: touched.get(alert)?.first ?? id, last: id });
    }
    for (const [alert, { first, last }] of touched) {
      const over = !this.#changes(alert, 0, last, true).some((job) => isBroken(job.status));
      if (over) store.run("UPDATE alerts SET closed = ? WHERE id = ?", now, alert);
      // Whoever answered did so for what was broken then, not for what broke since.
      else if (this.#broke(alert, first, last))
        store.run(
          "UPDATE alerts SET acked = NULL, acked_by = NULL, remind = ? WHERE id = ? AND acked > 0",
          remind,
          alert,
        );
      const isNew = this.#changes(alert, 0, first - 1).length === 0;
      const event = isNew ? "opened" : "updated";
      this.#queue(alert, over ? "recovered" : event, first, last, now);
    }
    // Of too many, a message wouldn't show the errors. They get one of their own.
    const fits = changes.length <= MAX_LINES / 2;
    this.#joinJobs((fits && changes[0]?.id) || Number.MAX_SAFE_INTEGER, now);
    this.#groupIssues(now);
    const waiting = store.rows(
      "SELECT * FROM alerts WHERE closed IS NULL AND remind <= ?",
      now,
    ) as unknown as Alert[];
    for (const { id, opened } of waiting) {
      const note = `Still broken after ${duration(Math.round((now - opened) / 60_000) * 60)}`;
      // A snooze is over now, so somebody has to answer again.
      store.run(
        "UPDATE alerts SET acked = NULL, acked_by = NULL, remind = ? WHERE id = ?",
        remind,
        id,
      );
      this.#queue(id, "reminder", 0, Number.MAX_SAFE_INTEGER, now, note);
    }
    this.#closeIncidents(now);
  }

  /** Did a job break from `first` to `last` that wasn't already broken in this alert? One that was
   * failing and is late now didn't. */
  #broke(alert: number, first: number, last: number): boolean {
    const broken = (from: number, to: number) =>
      this.#changes(alert, from, to, true)
        .filter(({ status }) => isBroken(status))
        .map(({ job }) => job);
    const before = new Set(broken(0, first - 1));
    return broken(first, last).some((job) => !before.has(job));
  }

  /** An alert can also end without a message, such as when an error is marked as fixed or a job is
   * deleted. Chats aren't told, but an incident would stay open and go on calling people. What has
   * a thread may be open, and only a close that was accepted takes that away. */
  #closeIncidents(now: number) {
    for (const channel of this.channels) {
      if (!channel.reserve) continue;
      const left = this.#store.rows(
        `SELECT alert FROM threads JOIN alerts ON alerts.id = alert
         WHERE channel = ?1 AND closed IS NOT NULL AND alert NOT IN (
           SELECT alert FROM deliveries WHERE channel = ?1 AND done IS NULL)`,
        channel.name,
      );
      for (const { alert } of left)
        this.#queue(Number(alert), "recovered", 0, Number.MAX_SAFE_INTEGER, now, null, [channel]);
    }
  }

  /** An error that made its job fail is told in the same message, which names it. Only with the
   * changes from `first` on, whose message is not sent yet. An alert that was
   * answered, or a job that was late already, calls nobody again. */
  #joinJobs(first: number, now: number) {
    this.#store.run(
      `UPDATE issues SET told = 1, job = NULL, since = NULL, alert = found.alert, cause = found.id
       FROM (SELECT changes.id, alert, name, jobs.project, jobs.env FROM changes
         JOIN jobs ON jobs.id = job JOIN alerts ON alerts.id = alert
         WHERE changes.id >= ? AND status = 'failing' AND previous <> 'late' AND closed IS NULL
           AND acked IS NULL) AS found
       WHERE told = 0 AND status = 'open' AND job = name
         AND issues.project = found.project AND issues.env = found.env`,
      first,
    );
    this.#store.run(
      "UPDATE issues SET job = NULL, since = NULL WHERE told = 0 AND abs(? - since) >= ?",
      now,
      WAIT_MS,
    );
  }

  /** The first new error is told at once. More of them wait, to share one message. */
  #groupIssues(now: number) {
    const store = this.#store;
    const places = store.rows(
      "SELECT DISTINCT project, env FROM issues WHERE told = 0 AND status = 'open' AND job IS NULL",
    ) as { project: number; env: string }[];
    for (const { project, env } of places) {
      const recent = store.rows(
        "SELECT 1 FROM alerts WHERE kind = 'error' AND project = ? AND env = ? AND opened > ? LIMIT 1",
        project,
        env,
        now - JOIN_MS,
      );
      if (recent.length) continue;
      const alert = Number(
        store.run(
          "INSERT INTO alerts (kind, project, env, opened) VALUES ('error', ?, ?, ?)",
          project,
          env,
          now,
        ).lastInsertRowid,
      );
      store.run(
        `UPDATE issues SET told = 1, alert = ?, cause = NULL
         WHERE told = 0 AND status = 'open' AND job IS NULL AND project = ? AND env = ?`,
        alert,
        project,
        env,
      );
      this.#queue(alert, "opened", 0, Number.MAX_SAFE_INTEGER, now);
    }
  }

  #queue(
    alert: number,
    event: Message["event"],
    first: number,
    last: number,
    now: number,
    note: string | null = null,
    only?: Channel[],
  ) {
    if (!only && this.isQuiet(this.get(alert)?.env ?? "")) return;
    const deaf = this.#store.rows(
      `SELECT name FROM channels, alerts AS place WHERE place.id = ? AND NOT (${HEARS}
         AND (jobs IS NULL OR EXISTS (
           SELECT 1 FROM jobs AS one WHERE ${trimmed("name")} IN (SELECT value FROM json_each(channels.jobs))
             AND id IN (SELECT job FROM changes WHERE alert = place.id
               UNION SELECT owner FROM issues WHERE alert = place.id))))
         AND name NOT IN (SELECT channel FROM deliveries WHERE alert = place.id)`,
      alert,
    );
    // Who was told that it broke is also told how it ends, whatever was changed since.
    const hearing = this.channels.filter(({ name }) => !deaf.some((one) => one["name"] === name));
    const isBreak = event === "updated" && this.#broke(alert, first, last);
    const earlier = "SELECT 1 FROM deliveries WHERE alert = ? AND channel = ?";
    for (const { name } of only ?? hearing) {
      // One that only hears of it now, such as when its own job joins.
      const isFirst = isBreak && !this.#store.rows(earlier, alert, name).length;
      this.#store.run(
        `INSERT INTO deliveries (alert, channel, event, first, last, created, next, note, narrow)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, (SELECT jobs IS NOT NULL FROM channels WHERE name = ?2))`,
        alert,
        name,
        isFirst ? "opened" : event,
        first,
        last,
        now,
        note,
      );
    }
  }

  /** Jobs that break without any channel hearing about it, although channels are set up. Errors of
   * an environment are one of them. */
  unheard(): { name: string; env: string }[] {
    const stored = this.#store.rows("SELECT name FROM channels").map((row) => row["name"]);
    if (this.channels.some(({ name }) => !stored.includes(name)) || !stored.length) return [];
    const isUsed = "channels.name IN (SELECT value FROM json_each(?1))";
    const found = this.#store.rows(
      `SELECT name, env FROM jobs AS place WHERE NOT EXISTS (
         SELECT 1 FROM channels WHERE ${isUsed} AND ${HEARS}
           AND (jobs IS NULL OR ${trimmed("place.name")} IN (SELECT value FROM json_each(channels.jobs))))
       UNION SELECT 'errors', env FROM issues AS place WHERE coalesce(owner, 0) <= 0 AND NOT EXISTS (
         SELECT 1 FROM channels WHERE ${isUsed} AND ${HEARS} AND jobs IS NULL)
       ORDER BY name, env`,
      JSON.stringify(this.channels.filter((one) => !one.isBroken).map(({ name }) => name)),
    ) as { name: string; env: string }[];
    return found.filter(({ env }) => !this.isQuiet(env));
  }

  get(id: number): Alert | undefined {
    return this.#store.rows("SELECT * FROM alerts WHERE id = ?", id)[0] as Alert | undefined;
  }

  /**
   * Somebody is on it: no reminders, or none for some hours. Errors never have any, so there the
   * hours don't count. Runs inside `write()`.
   */
  acknowledge(id: number, name: string, hours: number | undefined, now: number) {
    const by = oneLine(name) || "Someone";
    const alert = this.get(id);
    const until = hours && alert?.kind !== "error" ? now + hours * 3_600_000 : null;
    if (!alert || alert.closed || (alert.acked_by === by && !until && !alert.remind)) return;
    this.#store.run(
      "UPDATE alerts SET acked = ?, acked_by = ?, remind = ? WHERE id = ?",
      now,
      by,
      until,
      id,
    );
    const snoozed = `${by} snoozed this for ${duration((hours ?? 0) * 3600)}`;
    const note = until ? snoozed : `${by} is on it`;
    this.#queue(id, "acknowledged", 0, Number.MAX_SAFE_INTEGER, now, note);
  }

  /** Every change of an alert, oldest first, or only the latest one of each job. */
  changes(alert: number, latest = false): Change[] {
    return this.#withDeploys(this.#changes(alert, 0, Number.MAX_SAFE_INTEGER, latest));
  }

  /** Sends what is due. A slow channel holds up only itself. */
  async deliver(now: number): Promise<void> {
    await Promise.all(
      this.channels.map(async (channel) => {
        if (this.#busy.has(channel.name)) return;
        this.#busy.add(channel.name);
        try {
          // Only the oldest message of each alert, so a thread stays in order.
          const due = this.#store.rows(
            `SELECT * FROM deliveries WHERE next <= ? AND id IN (
               SELECT min(id) FROM deliveries WHERE channel = ? AND done IS NULL GROUP BY alert)
             ORDER BY id LIMIT 50`,
            now,
            channel.name,
          );
          for (const delivery of due as unknown as Delivery[]) {
            // It may have been changed or removed since the last one.
            if (!this.channels.includes(channel) || (this.#paused.get(channel) ?? 0) > now) break;
            if ((this.#unsaved.get(delivery.id)?.next ?? 0) <= now)
              await this.#send(channel, delivery);
          }
        } finally {
          this.#busy.delete(channel.name);
        }
      }),
    );
  }

  /** Do they share their threads? Incidents have keys of our own, which survive new settings. */
  #isSame = (one: Channel, other: Channel) =>
    one === other || (one.name === other.name && !!one.reserve && !!other.reserve);

  async #send(channel: Channel, delivery: Delivery) {
    const store = this.#store;
    const { id, alert, event, first, last, note } = delivery;
    const jobs = this.#withDeploys(this.#changes(alert, 0, last, true));
    // An incident is still closed when nothing is left of what it was about.
    const isOver = event === "recovered" && channel.reserve;
    const { opened = 0, closed, acked, kind } = this.get(alert) ?? {};
    const broken = jobs.filter((job) => isBroken(job.status));
    const causes = (from: number) => (kind === "job" ? this.errors(alert, from, last) : []);
    const before = this.#unsaved.get(id);
    const stored = store.rows(
      "SELECT ref FROM threads WHERE alert = ? AND channel = ?",
      alert,
      channel.name,
    )[0]?.["ref"] as string | undefined;
    // The thread of old settings means nothing to new ones.
    const isKnown = before && this.#isSame(before.channel, channel);
    let thread = (isKnown ? before.ref : undefined) ?? stored;
    const message: Message = {
      id: String(id),
      event,
      alert,
      title: oneLine(note ? `${note}: ${title(jobs)}` : title(jobs)),
      url: this.#options.link(alert),
      changes: note
        ? broken
        : [...this.#withDeploys(this.#changes(alert, first, last)), ...causes(first)],
      // Once the jobs work again, an error that is still open must not make it look broken.
      jobs: broken.length
        ? [...broken, ...causes(0), ...jobs.filter((job) => !isBroken(job.status))]
        : jobs,
      urgent:
        !closed &&
        !acked &&
        (event === "opened" ||
          event === "reminder" ||
          (event === "updated" && this.#broke(alert, first, last))),
    };
    const remember = () => {
      // It may have been removed or changed meanwhile.
      if (!this.channels.some((one) => this.#isSame(one, channel))) return;
      if (thread === "")
        store.run("DELETE FROM threads WHERE alert = ? AND channel = ?", alert, channel.name);
      else if (thread && thread !== stored)
        store.run("INSERT OR REPLACE INTO threads VALUES (?, ?, ?)", alert, channel.name, thread);
    };
    let isLost = false;
    const save = async (sent: boolean, sql?: string, ...values: (string | number | null)[]) => {
      try {
        await store.write(() => {
          if (sql) store.run(sql, ...values, id);
          // Errors that no message names now, because this one was dropped or given up, get their own.
          // Not when somebody has answered, because the page lists them.
          if (isLost && !acked)
            store.run(
              `UPDATE issues SET told = 0 WHERE alert = ?1 AND status = 'open'
                 AND cause BETWEEN ?2 AND ?3 AND NOT EXISTS (
                   SELECT 1 FROM deliveries WHERE alert = ?1 AND event IN ('opened', 'updated')
                     AND narrow IS NOT 1 AND cause BETWEEN first AND last AND iif(done IS NULL,
                       channel IN (SELECT value FROM json_each(?4)), error IS NULL))`,
              alert,
              first,
              last,
              this.#names(),
            );
          remember();
        });
        this.#unsaved.delete(id);
      } catch (error) {
        this.#unsaved.set(id, { sent, ref: thread, next: Date.now() + 60_000, channel });
        console.error(`Can't store what became of an alert to ${channel.name}:`, error);
      }
    };
    // Its jobs were deleted while it waited, or it would call people about what is over or answered
    // by now. What may be open is closed or acknowledged later. It must not look as if it was sent.
    const isLate =
      channel.reserve && !before?.sent && (closed || (acked && event !== "acknowledged"));
    isLost = !isOver && (!jobs.length || !!isLate);
    if (isLost) return save(before?.sent ?? false, "DELETE FROM deliveries WHERE id = ?");
    try {
      if (!before?.sent) {
        if (channel.reserve) {
          thread = channel.reserve(message, thread, opened);
          // On a full disk it is sent all the same: calling people matters more.
          if (thread !== stored) await save(false);
        }
        thread = await channel.send(message, thread, opened);
      }
      await save(true, "UPDATE deliveries SET done = ?, error = NULL WHERE id = ?", Date.now());
    } catch (error) {
      // That was the fault of the old settings. The new ones are tried at once.
      if (!this.channels.includes(channel)) return;
      const now = Date.now();
      const isOld = now - delivery.created > GIVE_UP_MS;
      // The end of an incident is tried until the alert is deleted, but only once an hour.
      const giveUp = isOld && !isOver;
      isLost = giveUp;
      const wait = Math.min(10_000 * 2 ** delivery.attempts, isOld ? 3_600_000 : 600_000);
      if (!delivery.attempts || giveUp)
        console.error(`${channel.name} refused an alert${giveUp ? ", giving up" : ""}:`, error);
      const pause = error instanceof Refused ? (error.wait ?? 0) : 0;
      if (pause) this.#paused.set(channel, now + pause);
      await save(
        false,
        "UPDATE deliveries SET attempts = attempts + 1, next = ?, done = ?, error = ? WHERE id = ?",
        now + Math.max(wait, pause),
        giveUp ? now : null,
        (error instanceof Error ? error.message : String(error)).slice(0, 500),
      );
    }
  }

  /** The changes of an alert from `first` to `last`, or only the latest one of each job. What is
   * still broken comes first in the latest ones, because most readers see only the start. */
  #changes(alert: number, first: number, last: number, latest = false): Row[] {
    const only = `AND changes.id IN (
      SELECT max(id) FROM changes WHERE alert = ?1 AND id <= ?3 GROUP BY job)`;
    const changes = this.#store.rows(
      `SELECT jobs.name AS job, env, status, reason, time, ${NAMED}, project AS projectId, broke, noticed, config
       FROM changes JOIN jobs ON jobs.id = job
       WHERE alert = ?1 AND changes.id BETWEEN ?2 AND ?3 ${latest ? only : ""}
       ORDER BY ${latest ? "status NOT IN ('late', 'failing')," : ""} changes.id`,
      alert,
      first,
      last,
    );
    if (changes.length || this.get(alert)?.kind === "job") return changes as unknown as Row[];
    return this.#errors(alert);
  }

  /** Says which deploys were close, and leaves it to people which one it was. */
  #withDeploys(rows: Row[], isShown = true): Change[] {
    const by = "coalesce(' by ' || by, '') AS name FROM deploys";
    return rows.map((row) => {
      const { projectId, deploy, broke, noticed, config = UTC, ...change } = row;
      if (!isShown || !isBroken(change.status) || !(deploy ?? broke)) return change;
      const near = (
        deploy
          ? // Several services can share a release, and an error doesn't always say its own.
            this.#store.rows(`SELECT id, time, release || ${by} WHERE id = ?`, deploy)
          : this.#store.rows(
              `SELECT id, time, trim(service || ' ' || release) || ${by}
               WHERE project = ?1 AND env = ?2 AND time BETWEEN ?3 - ${DEPLOYED_MS} AND ?4
               ORDER BY abs(time - ?3), id DESC LIMIT 3`,
              projectId,
              change.env.toLowerCase(),
              broke ?? 0,
              noticed ?? broke ?? 0,
            )
      ) as { id: number; time: number; name: string }[];
      if (!near.length) return change;
      const zone = JSON.parse(config) as JobConfig;
      const deployed = near.map(({ id, time, name }) => {
        return { id, text: oneLine(`Deployed ${clock(zone, time)}: ${name}.`) };
      });
      return { ...change, deployed };
    });
  }

  /** The errors of an alert, the open ones first. Those of a job's alert made a job fail, in one of
   * the changes from `first` to `last`. */
  errors(alert: number, first?: number, last?: number): Change[] {
    return this.#withDeploys(this.#errors(alert, first, last));
  }

  #errors(alert: number, first = 0, last = Number.MAX_SAFE_INTEGER): Row[] {
    return this.#store.rows(
      // One that was merged is as open as the whole, until its own alert is over without it.
      `SELECT title AS job, env, iif('open' IN (status, (
           SELECT main.status FROM issues AS main JOIN alerts ON alerts.id = issues.alert
           WHERE main.id = issues.part AND (closed IS NULL OR kind = 'job'))), 'failing', 'ok') AS status, reason,
         last AS time, coalesce(part, id) AS issue, ${NAMED}, project AS projectId,
         iif(sure, deploy, NULL) AS deploy
       FROM issues
       WHERE alert = ?1 AND coalesce(cause, 0) BETWEEN ?2 AND ?3
         -- Those that were merged are listed once. The whole has the lowest number.
         AND (part IS NULL OR id = (SELECT min(id) FROM issues AS other
           WHERE other.alert = ?1 AND coalesce(other.cause, 0) BETWEEN ?2 AND ?3
             AND issues.part IN (other.id, other.part)))
       ORDER BY status, id LIMIT ${MAX_SHOWN}`,
      alert,
      first,
      last,
    ) as unknown as Row[];
  }

  /** Open alerts, newest first. With no limit, all of them. */
  open({ env, limit = -1 }: { env?: string; limit?: number } = {}): (Alert & { jobs: Change[] })[] {
    return (
      this.#store.rows(
        `SELECT * FROM alerts WHERE closed IS NULL AND (?1 IS NULL OR same_env(env) = same_env(?1))
         ORDER BY id DESC LIMIT ?2`,
        env ?? null,
        limit,
      ) as unknown as Alert[]
    ).map((alert) => ({ ...alert, jobs: this.changes(alert.id, true) }));
  }

  /** The newest alerts, and how each message fared. */
  list(
    limit: number,
    { open, before, env, project }: Filter & { open?: boolean; before?: number | undefined } = {},
  ) {
    return this.#store
      .rows(
        `SELECT * FROM alerts WHERE (?1 IS NULL OR (closed IS NULL) = ?1) AND (?2 IS NULL OR id < ?2)
           AND (?4 IS NULL OR same_env(env) = same_env(?4)) AND (?5 IS NULL OR project = ?5)
         ORDER BY id DESC LIMIT ?3`,
        open === undefined ? null : Number(open),
        before ?? null,
        limit,
        env ?? null,
        project ?? null,
      )
      .map((alert) => ({
        ...(alert as unknown as Alert),
        // The page of past alerts says less about each.
        jobs: this.#withDeploys(
          this.#changes(Number(alert["id"]), 0, Number.MAX_SAFE_INTEGER, true),
          false,
        ),
        deliveries: this.deliveries(Number(alert["id"])),
      }));
  }

  /** What became of each message of an alert, oldest first. */
  deliveries(alert: number) {
    return this.#store.rows(
      `SELECT channel, event, created, attempts, done, error, next FROM deliveries
       WHERE alert = ? ORDER BY id`,
      alert,
    ) as unknown as Sent[];
  }

  /** Channels that refuse messages: since when, why, and how many wait. */
  failing(): { channel: string; since: number; error: string; waiting: number }[] {
    return this.channels.flatMap(({ name }) => {
      // With min(), SQLite takes `error` from the same row: the message that waits longest.
      const [row] = this.#store.rows(
        `SELECT channel, min(created) AS since, error,
           (SELECT count(*) FROM deliveries WHERE channel = ?1 AND done IS NULL) AS waiting
         FROM deliveries WHERE channel = ?1 AND error IS NOT NULL AND (done IS NULL OR done > (
           SELECT coalesce(max(done), 0) FROM deliveries WHERE channel = ?1 AND error IS NULL)
           AND done > coalesce((SELECT changed FROM channels WHERE name = ?1), 0))`,
        name,
      );
      return row?.["since"] ? [row as never] : [];
    });
  }

  /** As JSON. A channel that was removed since can't take its messages any more. */
  #names = () => JSON.stringify(this.channels.map(({ name }) => name));

  isQuiet = (env: string) => this.#options.quiet.some((one) => sameEnv(one) === sameEnv(env));

  /** Has a message been refused at least four times (over a minute)? Or once, over five minutes
   * ago? A service that asks for a long pause isn't tried that often. */
  overdue(): boolean {
    return (
      this.#store.rows(
        `SELECT 1 FROM deliveries WHERE done IS NULL AND (attempts > 3 OR attempts > 0 AND created < ?)
           AND channel IN (SELECT value FROM json_each(?)) LIMIT 1`,
        Date.now() - 5 * 60_000,
        this.#names(),
      ).length > 0
    );
  }

  /** Sends a test message to every channel, or to one, and says what each answered. */
  async test(only?: string): Promise<Record<string, string>> {
    const time = Date.now();
    const reason = "This is a test. Alerts from Hoofbeat will arrive here.";
    const job: Change = { job: "test", env: "production", status: "ok", reason, time };
    const message: Message = {
      id: randomUUID(),
      event: "test",
      alert: 0,
      title: "Hoofbeat can reach you",
      url: "",
      changes: [job],
      jobs: [job],
    };
    const send = async (channel: Channel) => {
      try {
        await channel.send(message, undefined, time);
        return [channel.name, "sent"];
      } catch (error) {
        return [channel.name, String(error)];
      }
    };
    return Object.fromEntries(
      await Promise.all(this.channels.filter(({ name }) => (only ?? name) === name).map(send)),
    );
  }
}

export function label({ job, env, project }: Change): string {
  const where = [project, env !== "production" && env].filter(Boolean).join(", ");
  return oneLine(where ? `${job} (${where})` : job);
}

export function title(jobs: Change[]): string {
  // An error that comes back after it was fixed belongs to its new alert only.
  if (!jobs.length) return "What this was about is in a newer alert, or was deleted";
  const broken = jobs.filter((job) => isBroken(job.status));
  const [only] = jobs;
  if (only?.issue) {
    const count = `${jobs.length}${jobs.length < MAX_SHOWN ? "" : " or more"}`;
    if (jobs.length > 1) {
      if (!broken.length) return `${count} errors were fixed or ignored`;
      return broken.length < jobs.length
        ? `${broken.length} of ${count} errors still open`
        : `${count} new errors`;
    }
    const word = /^(?:Came back|Happened) /.test(only.reason) ? "Came back" : "New error";
    return `${isBroken(only.status) ? word : "No longer open"}: ${label(only)}`;
  }
  if (only && jobs.length === 1) {
    const words = {
      late: "is late",
      failing: "is failing",
      ok: "recovered",
      new: "is new",
      paused: "is paused",
    };
    return `${label(only)} ${words[only.status]}`;
  }
  if (!broken.length) return `All ${jobs.length} jobs recovered`;
  if (broken.length === jobs.length) return `${jobs.length} jobs need attention`;
  return `${broken.length} of ${jobs.length} jobs still ${broken.length === 1 ? "needs" : "need"} attention`;
}

/** Cuts a text, and leaves no half of a character, which a service could refuse for a day. */
export const cut = (text: string, most: number) =>
  (text.length > most ? `${text.slice(0, most - 1)}…` : text).toWellFormed();

/** Why it is broken, and what was deployed around then. */
export const why = ({ reason, deployed = [] }: Change) =>
  [
    deployed.length ? oneLine(reason).replace(/(?<=[^.!?])$/, ".") : oneLine(reason),
    ...deployed.map(({ text }) => text),
  ]
    .filter(Boolean)
    .join(" ");

/** What was deployed when these broke, each once and the closest first. The first text wins, because
 * a job names the service too, and has a time zone. */
function deploysOf(changes: Change[]): string[] {
  const found = new Map<number, string>();
  for (const { id, text } of changes.flatMap(({ deployed = [] }) => deployed))
    if (!found.has(id)) found.set(id, text);
  return [...found.values()];
}

/** The output of a job can have several lines. Those after the first are marked, so that none of them
 * looks like that of another job. */
const quoted = (text: string) => text.split("\n").map(oneLine).filter(Boolean).join("\n> ");

/** One line for each change, or for the first ones, with no more than `most` characters in all.
 * What was deployed is said once, because one deploy can break them all. */
export function lines(changes: Change[], most = Infinity): string {
  const some = changes.slice(0, MAX_LINES);
  const more = changes.length > some.length ? [`And ${changes.length - some.length} more.`] : [];
  const about = some.map((change) => `${label(change)}: ${quoted(change.reason)}`);
  const all = deploysOf(some).join(" ");
  const whole = [...about, ...more, all].join("\n").trimEnd();
  if (whole.length <= most) return whole;
  // Each has its share, so one long text can't hide the others.
  const deployed = cut(all, Math.floor(most / 4));
  const each = Math.floor((most - deployed.length) / (some.length + more.length)) - 1;
  return [...about.map((text) => cut(text, each)), ...more, deployed].join("\n").trimEnd();
}

async function post(
  fetch: Send,
  url: string,
  body: string,
  headers: Record<string, string>,
): Promise<Response> {
  const response = await ask(fetch, url, body, headers);
  if (!response.ok) throw new Error(`it answered ${response.status}`);
  return response;
}

interface Posted {
  ts: string;
  channel: string;
}

export function slack(
  token: string,
  channel: string,
  api = "https://slack.com/api",
  fetch: Send = globalThis.fetch,
): Channel {
  const call = async (method: string, body: object) => {
    const headers = { authorization: `Bearer ${token}` };
    const response = await post(fetch, `${api}/${method}`, JSON.stringify(body), headers);
    const answer = (await response.json()) as { ok: boolean; error?: string } & Posted;
    if (!answer.ok) throw new Error(`Slack answered "${answer.error}"`);
    return answer;
  };
  return {
    name: "slack",
    async send(message, thread) {
      const icon = message.jobs.some((job) => isBroken(job.status)) ? "🔴" : "✅";
      const plain = { unfurl_links: false, unfurl_media: false };
      const text = (changes: Change[]) =>
        [
          `${icon} *${escapeSlack(message.title)}*`,
          escapeSlack(lines(changes)),
          ...(message.url ? [`<${message.url}|Open or acknowledge>`] : []),
        ].join("\n");
      if (!thread) {
        const posted = await call("chat.postMessage", {
          channel,
          text: text(message.changes),
          ...plain,
        });
        return JSON.stringify({ channel: posted.channel, ts: posted.ts });
      }
      const first = JSON.parse(thread) as Posted;
      await call("chat.postMessage", {
        channel: first.channel,
        thread_ts: first.ts,
        text: text(message.changes),
        ...plain,
      });
      // The first message always shows how things stand now.
      await call("chat.update", { ...first, text: text(message.jobs) }).catch((error: unknown) =>
        console.error("Slack did not update the first message:", String(error)),
      );
      return undefined;
    },
  };
}

/** Job names and errors come from outside: without this they could mention a whole channel. */
const escapeSlack = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Signed like LGTMoose's routine webhooks, so an alert can start a coworker routine. */
export function webhook(url: string, secret: string, fetch: Send = globalThis.fetch): Channel {
  return {
    name: "webhook",
    async send(message) {
      let body: string;
      let count = MAX_LINES;
      do {
        const cut = (changes: Change[]) =>
          changes.slice(0, count).map(({ deployed: _, ...change }) => change);
        const deploys = deploysOf([...message.changes, ...message.jobs]).slice(0, count);
        const total = message.jobs.length;
        const short = { changes: cut(message.changes), jobs: cut(message.jobs), total, deploys };
        body = JSON.stringify({ ...message, ...short });
      } while (body.length > MAX_WEBHOOK && count--);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", secret).update(`v0:${timestamp}:${body}`);
      await post(fetch, url, body, {
        "x-coworker-timestamp": timestamp,
        "x-coworker-signature": `v0=${signature.digest("hex")}`,
      });
      return undefined;
    },
  };
}

/** The addresses in what nodemailer refuses, such as in the quotes that an env file leaves. */
const addressesIn = (text: string) =>
  text
    .split(/[\s<>"()]+/)
    .map((word) => word.replace(/^'|'$/g, ""))
    .filter((word) => /^[^@]+@[^@]+$/.test(word));

/** Sends mail, for alerts and to sign people in. */
export function mailer(smtp: string, sender: string) {
  // nodemailer sends nothing for one that it can't read, so it then gets the address without a name.
  const read = addressparser(sender, { flatten: true });
  const isRead = read.length && read.every(({ address }) => address);
  const known = read.find(({ address }) => address)?.address;
  const from = isRead ? sender : (known ?? addressesIn(sender).at(-1));
  if (!from) throw new Error(`HOOFBEAT_EMAIL_FROM has no address: "${sender}".`);
  const limits = { connectionTimeout: TIMEOUT, greetingTimeout: TIMEOUT, socketTimeout: TIMEOUT };
  return nodemailer.createTransport({ url: smtp, ...limits }, { from });
}

export function email(smtp: string, from: string, to: string): Channel {
  const transport = mailer(smtp, from);
  return {
    // By address, so a message that waits still finds its channel when the list changes.
    name: `email ${to}`,
    async send(message, thread) {
      // Mail clients thread by the first message's ID, and some also by its subject.
      const first = thread
        ? (JSON.parse(thread) as { id: string; subject: string })
        : { id: `<${randomUUID()}@hoofbeat>`, subject: message.title };
      const text = `${message.title}\n\n${lines(message.changes)}\n\n${message.url}\n`;
      const reply = {
        subject: `Re: ${first.subject}`,
        inReplyTo: first.id,
        references: first.id,
      };
      await transport.sendMail({
        to,
        text,
        ...(thread ? reply : { subject: first.subject, messageId: first.id }),
      });
      return JSON.stringify(first);
    },
  };
}

/** The channels that are set up. A half-finished setup stops the start: silence is worse. */
export function channelsFrom(
  env: Record<string, string | undefined>,
  via?: (url: string) => string,
  fetch?: Send,
): Channel[] {
  const all = <T extends string>(...names: T[]): string[] | undefined => {
    const missing = names.filter((name) => !env[name]);
    if (missing.length === names.length) return undefined;
    if (missing.length) throw new Error(`Alerts are half set up. Also set ${missing.join(", ")}.`);
    return names.map((name) => env[name] as string);
  };
  const channels: Channel[] = [];
  const forSlack = all("HOOFBEAT_SLACK_TOKEN", "HOOFBEAT_SLACK_CHANNEL");
  if (forSlack)
    channels.push(slack(forSlack[0] as string, forSlack[1] as string, undefined, fetch));
  // Without anyone to alert, mail is for signing in and for channels that are added on the page.
  const to = env["HOOFBEAT_EMAIL_TO"] ? ["HOOFBEAT_EMAIL_TO"] : [];
  const forEmail = all("HOOFBEAT_SMTP_URL", "HOOFBEAT_EMAIL_FROM", ...to);
  if (forEmail && to.length) {
    const [smtp = "", from = "", list = ""] = forEmail;
    const lacks = new Error("HOOFBEAT_EMAIL_TO needs a comma between addresses.");
    // The parser takes the first one of these for a name: "a@b.com" c@d.com
    if (/"[^"@]*@[^"@]*"\s+[^\s<,;(]/.test(list)) throw lacks;
    const people = addressparser(list, { flatten: true }).map(({ address, name }) => {
      if (address) return address;
      const all = addressesIn(name);
      const to = all.at(-1);
      if (!to) throw new Error(`HOOFBEAT_EMAIL_TO has a part that is no address: "${name}".`);
      // Somebody who is left out would never hear of anything.
      const isOther = (one: string) => /@.+\./.test(one) && one.toLowerCase() !== to.toLowerCase();
      if (name.split("<").length > 2 || all.some(isOther)) throw lacks;
      return to;
    });
    // Each on its own, so an address that is refused is tried again and holds up no other.
    for (const to of new Set(people)) channels.push(email(smtp, from, to));
  }
  const forWebhook = all("HOOFBEAT_WEBHOOK_URL", "HOOFBEAT_WEBHOOK_SECRET");
  if (forWebhook) channels.push(webhook(forWebhook[0] as string, forWebhook[1] as string, fetch));
  channels.push(...servicesFrom(env, via, fetch));
  return channels;
}
