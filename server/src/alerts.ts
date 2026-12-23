// Turns job changes into messages. One problem is one alert, and one thread in each channel.
// Messages wait in SQLite until a channel takes them, so they survive a restart or an outage.
import { createHmac, randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import { isBroken, type Status } from "./rules.ts";
import type { Store } from "./store.ts";

/** Jobs that break this soon after each other share one alert. */
const JOIN_MS = 5 * 60_000;
const GIVE_UP_MS = 86_400_000;
const TIMEOUT = 10_000;
const MAX_LINES = 10;
/** The most that an LGTMoose routine webhook reads, in characters. */
const MAX_WEBHOOK = 10_000;

interface Change {
  job: string;
  env: string;
  status: Status;
  reason: string;
  time: number;
}

export interface Message {
  /** The same on every try, so a receiver can drop a repeat. */
  id: string;
  event: "opened" | "updated" | "recovered" | "test";
  alert: number;
  title: string;
  /** What is new in this message. */
  changes: Change[];
  /** The latest state of every job in the alert. */
  jobs: Change[];
}

export interface Channel {
  name: string;
  /** Sends a message, into `thread` when there is one. A new thread's reference is returned. */
  send(message: Message, thread: string | undefined): Promise<string | undefined>;
}

interface Delivery {
  id: number;
  alert: number;
  event: Message["event"];
  first: number;
  last: number;
  created: number;
  attempts: number;
}

export class Alerts {
  channels: Channel[];
  #store: Store;
  #busy = new Set<string>();

  constructor(store: Store, channels: Channel[]) {
    this.#store = store;
    this.channels = channels;
  }

  /** Puts new changes into alerts and queues one message per alert. Runs inside `write()`. */
  group(now: number) {
    const store = this.#store;
    const changes = store.rows(
      `SELECT changes.id, job, project, status FROM changes JOIN jobs ON jobs.id = job
       WHERE grouped = 0 ORDER BY changes.id`,
    ) as { id: number; job: number; project: number; status: Status }[];
    const touched = new Map<number, { first: number; last: number }>();
    for (const { id, job, project, status } of changes) {
      const find = (sql: string, ...values: number[]) =>
        store.rows(sql, ...values)[0]?.["id"] as number | undefined;
      let alert = find(
        `SELECT alerts.id FROM alerts JOIN changes ON alert = alerts.id
         WHERE closed IS NULL AND job = ? LIMIT 1`,
        job,
      );
      if (!alert && isBroken(status))
        alert =
          find(
            "SELECT id FROM alerts WHERE closed IS NULL AND project = ? AND opened > ? LIMIT 1",
            project,
            now - JOIN_MS,
          ) ??
          Number(
            store.run("INSERT INTO alerts (project, opened) VALUES (?, ?)", project, now)
              .lastInsertRowid,
          );
      store.run("UPDATE changes SET grouped = 1, alert = ? WHERE id = ?", alert ?? null, id);
      if (alert) touched.set(alert, { first: touched.get(alert)?.first ?? id, last: id });
    }
    for (const [alert, { first, last }] of touched) {
      const over = !this.#changes(alert, 0, last, true).some((job) => isBroken(job.status));
      if (over) store.run("UPDATE alerts SET closed = ? WHERE id = ?", now, alert);
      const isNew = this.#changes(alert, 0, first - 1).length === 0;
      const event = isNew ? "opened" : "updated";
      for (const { name } of this.channels)
        store.run(
          `INSERT INTO deliveries (alert, channel, event, first, last, created, next)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          alert,
          name,
          over ? "recovered" : event,
          first,
          last,
          now,
          now,
        );
    }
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
          for (const delivery of due as unknown as Delivery[]) await this.#send(channel, delivery);
        } finally {
          this.#busy.delete(channel.name);
        }
      }),
    );
  }

  async #send(channel: Channel, delivery: Delivery) {
    const store = this.#store;
    const { id, alert, event, first, last } = delivery;
    const jobs = this.#changes(alert, 0, last, true);
    const thread = store.rows(
      "SELECT ref FROM threads WHERE alert = ? AND channel = ?",
      alert,
      channel.name,
    )[0]?.["ref"] as string | undefined;
    const changes = this.#changes(alert, first, last);
    const message = { id: `${alert}-${last}`, event, alert, title: title(jobs), changes, jobs };
    try {
      const ref = await channel.send(message, thread);
      await store.write(() => {
        store.run("UPDATE deliveries SET done = ?, error = NULL WHERE id = ?", Date.now(), id);
        if (ref && !thread)
          store.run("INSERT INTO threads VALUES (?, ?, ?)", alert, channel.name, ref);
      });
    } catch (error) {
      const now = Date.now();
      const giveUp = now - delivery.created > GIVE_UP_MS;
      const wait = Math.min(10_000 * 2 ** delivery.attempts, 600_000);
      if (!delivery.attempts || giveUp)
        console.error(`${channel.name} refused an alert${giveUp ? ", giving up" : ""}:`, error);
      await store.write(() =>
        store.run(
          "UPDATE deliveries SET attempts = attempts + 1, next = ?, done = ?, error = ? WHERE id = ?",
          now + wait,
          giveUp ? now : null,
          String(error).slice(0, 500),
          id,
        ),
      );
    }
  }

  /** The changes of an alert from `first` to `last`, or only the latest one of each job. */
  #changes(alert: number, first: number, last: number, latest = false): Change[] {
    const only = `AND changes.id IN (
      SELECT max(id) FROM changes WHERE alert = ?1 AND id <= ?3 GROUP BY job)`;
    return this.#store.rows(
      `SELECT name AS job, env, status, reason, time FROM changes JOIN jobs ON jobs.id = job
       WHERE alert = ?1 AND changes.id BETWEEN ?2 AND ?3 ${latest ? only : ""} ORDER BY changes.id`,
      alert,
      first,
      last,
    ) as unknown as Change[];
  }

  /** The newest alerts, and how each message fared. */
  list(limit: number) {
    return this.#store
      .rows("SELECT id, opened, closed FROM alerts ORDER BY id DESC LIMIT ?", limit)
      .map((alert) => ({
        ...alert,
        jobs: this.#changes(Number(alert["id"]), 0, Number.MAX_SAFE_INTEGER, true),
        deliveries: this.#store.rows(
          `SELECT channel, event, created, attempts, done, error FROM deliveries
           WHERE alert = ? ORDER BY id`,
          Number(alert["id"]),
        ),
      }));
  }

  /** Has a message been refused at least four times (over a minute)? */
  overdue(): boolean {
    return (
      this.#store.rows("SELECT 1 FROM deliveries WHERE done IS NULL AND attempts > 3 LIMIT 1")
        .length > 0
    );
  }

  /** Sends a test message to every channel, and says what each answered. */
  async test(): Promise<Record<string, string>> {
    const time = Date.now();
    const reason = "This is a test. Alerts from Hoofbeat will arrive here.";
    const job: Change = { job: "test", env: "production", status: "ok", reason, time };
    const message: Message = {
      id: randomUUID(),
      event: "test",
      alert: 0,
      title: "Hoofbeat can reach you",
      changes: [job],
      jobs: [job],
    };
    const send = async (channel: Channel) => {
      try {
        await channel.send(message, undefined);
        return [channel.name, "sent"];
      } catch (error) {
        return [channel.name, String(error)];
      }
    };
    return Object.fromEntries(await Promise.all(this.channels.map(send)));
  }
}

const label = ({ job, env }: Change) => (env === "production" ? job : `${job} (${env})`);

function title(jobs: Change[]): string {
  const broken = jobs.filter((job) => isBroken(job.status));
  const [only] = jobs;
  if (only && jobs.length === 1) {
    const words = { late: "is late", failing: "is failing", ok: "recovered", new: "is new" };
    return `${label(only)} ${words[only.status]}`;
  }
  if (!broken.length) return `All ${jobs.length} jobs recovered`;
  if (broken.length === jobs.length) return `${jobs.length} jobs need attention`;
  return `${broken.length} of ${jobs.length} jobs still ${broken.length === 1 ? "needs" : "need"} attention`;
}

function lines(changes: Change[]): string {
  const shown = changes.slice(0, MAX_LINES).map((change) => `${label(change)}: ${change.reason}`);
  if (changes.length > MAX_LINES) shown.push(`And ${changes.length - MAX_LINES} more.`);
  return shown.join("\n");
}

async function post(url: string, body: string, headers: Record<string, string>): Promise<Response> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
    body,
    // A signed request must not be passed on to wherever the receiver points.
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!response.ok) throw new Error(`it answered ${response.status}`);
  return response;
}

interface Posted {
  ts: string;
  channel: string;
}

export function slack(token: string, channel: string, api = "https://slack.com/api"): Channel {
  const call = async (method: string, body: object) => {
    const headers = { authorization: `Bearer ${token}` };
    const response = await post(`${api}/${method}`, JSON.stringify(body), headers);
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
        `${icon} *${escapeSlack(message.title)}*\n${escapeSlack(lines(changes))}`;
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
export function webhook(url: string, secret: string): Channel {
  return {
    name: "webhook",
    async send(message) {
      let body: string;
      let count = MAX_LINES;
      do {
        const cut = (changes: Change[]) => changes.slice(0, count);
        const total = message.jobs.length;
        const short = { changes: cut(message.changes), jobs: cut(message.jobs), total };
        body = JSON.stringify({ ...message, ...short });
      } while (body.length > MAX_WEBHOOK && count--);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", secret).update(`v0:${timestamp}:${body}`);
      await post(url, body, {
        "x-coworker-timestamp": timestamp,
        "x-coworker-signature": `v0=${signature.digest("hex")}`,
      });
      return undefined;
    },
  };
}

export function email(smtp: string, from: string, to: string): Channel {
  const limits = { connectionTimeout: TIMEOUT, greetingTimeout: TIMEOUT, socketTimeout: TIMEOUT };
  const transport = nodemailer.createTransport({ url: smtp, ...limits }, { from, to });
  return {
    name: "email",
    async send(message, thread) {
      // Mail clients thread by the first message's ID, and some also by its subject.
      const first = thread
        ? (JSON.parse(thread) as { id: string; subject: string })
        : { id: `<${randomUUID()}@hoofbeat>`, subject: message.title };
      const text = `${message.title}\n\n${lines(message.changes)}\n`;
      const reply = {
        subject: `Re: ${first.subject}`,
        inReplyTo: first.id,
        references: first.id,
      };
      await transport.sendMail({
        text,
        ...(thread ? reply : { subject: first.subject, messageId: first.id }),
      });
      return JSON.stringify(first);
    },
  };
}

/** The channels that are set up. A half-finished setup stops the start: silence is worse. */
export function channelsFrom(env: Record<string, string | undefined>): Channel[] {
  const all = <T extends string>(...names: T[]): string[] | undefined => {
    const missing = names.filter((name) => !env[name]);
    if (missing.length === names.length) return undefined;
    if (missing.length) throw new Error(`Alerts are half set up. Also set ${missing.join(", ")}.`);
    return names.map((name) => env[name] as string);
  };
  const channels: Channel[] = [];
  const forSlack = all("HOOFBEAT_SLACK_TOKEN", "HOOFBEAT_SLACK_CHANNEL");
  if (forSlack) channels.push(slack(forSlack[0] as string, forSlack[1] as string));
  const forEmail = all("HOOFBEAT_SMTP_URL", "HOOFBEAT_EMAIL_FROM", "HOOFBEAT_EMAIL_TO");
  if (forEmail)
    channels.push(email(forEmail[0] as string, forEmail[1] as string, forEmail[2] as string));
  const forWebhook = all("HOOFBEAT_WEBHOOK_URL", "HOOFBEAT_WEBHOOK_SECRET");
  if (forWebhook) channels.push(webhook(forWebhook[0] as string, forWebhook[1] as string));
  return channels;
}
