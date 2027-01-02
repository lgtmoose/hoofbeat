// Storage for one organisation, in one folder: SQLite holds state, DuckDB holds events.
// An accepted event is first committed to SQLite's on-disk log, then moved to DuckDB in batches.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { backup, DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { watch, type Activity } from "./activity.ts";
import { canRepeat, type Secrets, type Site } from "./checks.ts";
import { describe, oneLine, stackOf } from "./grouping.ts";
import { MIN_FREE } from "./health.ts";
import { MAX_MESSAGE, text } from "./ingest.ts";
import { firstMoment, hear, trim, type Moment } from "./late.ts";
import { BUILT_IN, dropping, type Filter as Dropped } from "./noise.ts";
import { redactor, SHARED, type RedactOptions } from "./redact.ts";
import { SourceMaps } from "./sourcemaps.ts";
import type { TraceSpan } from "./timeline.ts";
import { MAX_PARTS, Traces, type Span } from "./traces.ts";
import { Vitals } from "./vitals.ts";
import { Metrics } from "./metrics.ts";
import {
  DEFAULTS,
  OUTAGE_MS,
  afresh,
  broken,
  isBroken,
  maintenanceOf,
  newJob,
  nextDue,
  onOutage,
  onRestart,
  onTick,
  duration,
  wake,
  type JobConfig,
  type JobState,
  type PingInput,
  type Status,
} from "./rules.ts";

export interface Project {
  id: number;
  name: string;
  /** Where copies of its Sentry envelopes go. */
  sentryDsn: string | null;
  keys: { key: string; created: number; used: number | null }[];
}

export interface Filter {
  env?: string | undefined;
  project?: number | undefined;
}

/** What to look for among the events, from one time to another. */
export interface Search extends Filter {
  from: number;
  to: number;
  kind?: Event["kind"] | undefined;
  service?: string | undefined;
  /** How the level starts, so "warn" also finds "warning". */
  level?: string | undefined;
  /** In the message, the type of the error or the name of the job. */
  text?: string | undefined;
  /** Only events that arrived before this one. */
  before?: number | undefined;
}

export interface Ping extends PingInput {
  job: string;
  env: string;
  /** What the job printed: text, or JSON. */
  output?: unknown;
  /** The trace that it ran in. */
  trace?: string;
  config?: Partial<JobConfig>;
  /** When it was sent, as far as that is known. */
  made?: number;
}

/** One row of the `events` table. */
export interface Event {
  time: number;
  /** Traces have an API of their own, and no search finds them. */
  kind: "error" | "log" | "ping" | "deploy" | "trace";
  env?: string | undefined;
  service?: string | undefined;
  release?: string | undefined;
  level?: string | undefined;
  type?: string | undefined;
  message?: string | undefined;
  trace?: string | undefined;
  span?: string | undefined;
  data?: unknown;
  issue?: number;
}

export interface Commit {
  id: string;
  author: string;
  message: string;
}
export interface DeployInput {
  release: string;
  env: string;
  service?: string | undefined;
  by?: string | undefined;
  /** Where to read about the deploy itself. */
  url?: string | undefined;
  /** The page of the repository. */
  repo?: string | undefined;
  /** When it was over, if that isn't now. */
  time?: number | undefined;
  /** The latest ones, newest first. Without parents, each one follows the next. */
  commits: (Commit & { parents?: string[] })[];
}
export interface Deploy {
  id: number;
  project: number;
  env: string;
  /** Empty when none was named. */
  service: string;
  release: string;
  time: number;
  by: string | null;
  url: string | null;
  repo: string | null;
  /** The commit that it was made from, or its release when no commits were sent. */
  head: string;
  /** Since the deploy before, or null when that isn't known. */
  commits: Commit[] | null;
  /** The head and the time of the one before. */
  base: string | null;
  since: number | null;
  /** Of its release in its environment, as far as they are reported. */
  sessions: number;
  crashed: number;
}

/** Sessions of a release: how many began, and how many of those that began crashed. */
export interface Visits {
  release: string;
  env: string;
  count: number;
  crashed: number;
  /** Of one session, as some clients say more than once that it crashed. */
  id?: string | undefined;
}

/** In percent. Not rounded up, as 100 means that none crashed. */
export const crashFree = ({ sessions, crashed }: Pick<Deploy, "sessions" | "crashed">) =>
  sessions ? Math.floor(((sessions - crashed) * 10_000) / sessions) / 100 : undefined;

/** An event as it is listed: its message is cut, and what is missing is null. */
export type Found = Event & { seq: number; project: number };

/** A finished run of a job. */
export interface Run {
  seq: number;
  time: number;
  level: "ok" | "fail";
  message: string | null;
  trace: string | null;
  seconds: number | null;
  /** What was wrong with its numbers, by the rules of that time. */
  broke?: string;
  numbers: Map<string, number>;
}

/** Errors that are the same problem, in one environment. */
export interface Issue {
  id: number;
  project: number;
  env: string;
  hash: string;
  title: string;
  place: string;
  service: string | null;
  status: IssueStatus;
  /** Why it is open: it is new, or it came back. */
  reason: string;
  first: number;
  last: number;
  count: number;
  /** Every release that it was seen in, as JSON. */
  releases: string;
  /** The deploy that brought it, or brought it back. */
  deploy: number | null;
  /** When somebody last changed the status, and who. */
  changed: number | null;
  changed_by: string | null;
  alert: number | null;
  told: number;
  /** The job that it came from, while it waits for that to fail, and since when it waits. */
  job: string | null;
  since: number | null;
  /** The change of a job that it was told with. Without one, its alert is its own. */
  cause: number | null;
  /** The check that raised it, or 0 for something else that Hoofbeat itself found. That an endpoint
   * got worse has the number of the endpoint below 0. */
  owner: number | null;
  /** Ignored until this time, or until it happens `times` more often, of which `more` are left. */
  until: number | null;
  times: number | null;
  more: number | null;
  /** The error that this one was merged into. Its status is then "merged". */
  part: number | null;
  /** What happens from now on is grouped by its message too. */
  split: number | null;
}
export type IssueStatus = "open" | "fixed" | "ignored";

export interface Job {
  id: number;
  project: number;
  name: string;
  env: string;
  config: JobConfig;
  state: JobState;
  created: number;
  /** Its name on the public status page, if it is shown there. */
  public: string | null;
  /** What to ask for, when this is a website check. */
  site: Site | null;
  /** Which `.hoofbeat.yaml` keeps this job, and the settings that are in that file. */
  source: { name: string; settings: string[] } | null;
}

const MAX_JOBS = 1000;
/** The most deploys that a project keeps, and one place in it. Anyone with its key can send more. */
const MAX_DEPLOYS = 2000;
const MAX_IN_PLACE = 300;
/** The most releases of a project whose sessions are counted. */
const MAX_VISITED = 2000;
/** How many reports of crashed sessions are remembered for a project, to count each once. */
const MAX_CRASHED = 10_000;
const SAME_PLACE = `visits.project = deploys.project AND visits.env = same_env(deploys.env)
  AND visits.release = deploys.release`;
/** How long a new version may run before its deploy is reported. */
const EARLY_MS = 3_600_000;
/** What belongs to a trace can come so long before and after a part of it, as a job can run for hours. */
const ERROR_BEFORE_MS = 3_600_000;
const ERROR_AFTER_MS = 86_400_000;
/** Beyond this, new errors share one issue. Anyone with the public key can invent more. */
const MAX_ISSUES = 5000; // each day
const MAX_RELEASES = 100;
const MAX_ENVS = 50;
/** The most searches that run or wait for their turn. */
const MAX_SEARCHES = 5;
/** Node takes one new connection between two commits, so a long one keeps a ping waiting. */
const TURN_MS = 5;
const LISTED = `seq::DOUBLE AS seq, epoch_ms(time)::DOUBLE AS time, project, kind, env, service, release,
  level, type, left(message, 500) AS message, trace, issue`;
/** Where our SDKs and those of Sentry say who was affected. The first that is there counts. */
const PERSON = ["/attributes/user.id", "/user/id", "/user/email", "/user/username"];
/**
 * Reads the data of errors in 8 parts: DuckDB reads that of 2,048 events at once, and if each has
 * 100 KB, they and what it makes of them take more than its memory.
 */
const fromData = (columns: string, where: string) =>
  Array.from(
    { length: 8 },
    (_, part) => `SELECT ${columns} FROM events WHERE (${where}) AND seq % 8 = ${part}`,
  ).join(" UNION ALL ");
const BATCH = 5000;
/** The most of a batch that is in memory at once, in characters. */
const BATCH_SIZE = 20_000_000;
/** The bytes of one event. DuckDB takes 2,048 of them into its memory at once, or stops working. */
export const MAX_DATA = 100_000;
/** The most spans of a trace that are read. More would hold up everything else. */
const MAX_SPANS = 10_000;
/** A part of a trace, and not only the note that some were left out. */
const IS_PART = "kind = 'trace' AND level IS DISTINCT FROM 'cut'";
/** The status page shows this many days, so that much history of the jobs is always kept. */
export const STATUS_DAYS = 90;
/** How long somebody stays signed in, at most and without a visit. */
export const SESSION = { most: 30 * 86_400_000, idle: 14 * 86_400_000 };
const COLUMNS = {
  seq: "BIGINT",
  time: "BIGINT",
  project: "INTEGER",
  kind: "VARCHAR",
  env: "VARCHAR",
  service: "VARCHAR",
  release: "VARCHAR",
  level: "VARCHAR",
  type: "VARCHAR",
  message: "VARCHAR",
  trace: "VARCHAR",
  span: "VARCHAR",
  data: "JSON",
  issue: "INTEGER",
};
/** What says nothing any more once an event is deleted. */
const TEXTS = Object.keys(COLUMNS).filter(
  (name) => !["seq", "time", "project", "kind", "issue"].includes(name),
);

/** What an event counts for when the disk is full: its texts, and a little for the rest. */
const SIZE = `20 + ${TEXTS.map((name) => `coalesce(strlen("${name}"), 0)`).join(" + ")}`;

/** What says how an issue goes on. Why it is new stays its own, as that names its place. */
const MARK = "status, changed, changed_by, alert, told, job, since, cause, until, times, more";

/** How many issues each environment has. Counted once for all events of a request. */
interface Counts {
  issues?: Map<string, number>;
  /** Hoofbeat's own errors get an issue even when an app has sent too many. */
  isOwn?: true;
  /** The browser that sent them. */
  agent?: string | undefined;
}

/** An event as JSON text. It is moved without being parsed, which could take 60 times the memory. */
interface Stored {
  seq: number;
  json: string;
}

/**
 * Makes an event small enough: each part gets the same room, and what small ones leave goes to the
 * large ones. A text and a long list lose their middle, and an object its largest parts, but not the error.
 */
function fit(data: unknown): unknown {
  if (Buffer.byteLength(JSON.stringify(data) ?? "") <= MAX_DATA) return data;
  const sizes = new Map<unknown, number>();
  const sizeOf = (value: unknown): number => {
    if (typeof value !== "object" || value === null)
      return Buffer.byteLength(JSON.stringify(value) ?? "") + 1;
    let size = sizes.get(value) ?? 2;
    if (size === 2)
      for (const [name, part] of Object.entries(value))
        size += (Array.isArray(value) ? 0 : sizeOf(name)) + sizeOf(part);
    sizes.set(value, size);
    return size;
  };
  const isError = (name: string) => Number(name.startsWith("exception"));
  const cut = (value: unknown, room: number): unknown => {
    const size = sizeOf(value);
    if (size <= room) return value;
    if (typeof value === "string") {
      let half = value.length / 2;
      let short: string = value;
      // Again when the ends take more bytes than the middle did.
      for (let now = size; now > room && half >= 1; now = sizeOf(short)) {
        half = Math.floor((half * Math.max(0, room - 20)) / now);
        short = `${value.slice(0, half)}… (cut) …${value.slice(value.length - half)}`;
      }
      return short;
    }
    if (typeof value !== "object" || value === null) return value;
    const isList = Array.isArray(value);
    const all = Object.entries(value).map(([key, part]) => {
      const name = isList ? "" : key.slice(0, 200);
      return { name, part, size: sizeOf(part), extra: sizeOf(name) };
    });
    const bySize = all.toSorted((a, b) => a.size - b.size);
    // The newest frame or step is the last one, and the oldest says where it began.
    const wanted = isList
      ? all.map((_, index) => all.at(index % 2 ? (index - 1) / 2 : -1 - index / 2)!)
      : bySize.toSorted((a, b) => isError(b.name) - isError(a.name));
    const kept = new Set<unknown>();
    let left = room;
    for (const one of wanted) {
      // Rather some parts less than a little of each.
      left -= one.extra + Math.min(isList ? 500 : 100, one.size);
      if (left < 0) break;
      kept.add(one);
    }
    left = room;
    const fitting = new Map<unknown, unknown>();
    for (const one of bySize.filter((each) => kept.has(each))) {
      const share = Math.max(0, left / (kept.size - fitting.size) - one.extra);
      fitting.set(one, cut(one.part, share));
      left -= one.extra + Math.min(share, one.size);
    }
    const parts = all.filter((one) => kept.has(one)).map((one) => [one.name, fitting.get(one)]);
    const gone = all.length - parts.length;
    if (isList) {
      const items = parts.map(([, part]) => part);
      const at = all.findIndex((one) => !kept.has(one));
      return gone ? items.toSpliced(at, 0, `… (${gone} cut) …`) : items;
    }
    return Object.fromEntries(gone ? [...parts, ["… (cut)", `${gone} more`]] : parts);
  };
  return cut(data, MAX_DATA);
}

/** JSON for an event. Half an emoji is legal in JavaScript, but DuckDB refuses it. */
const eventJson = (event: unknown) =>
  JSON.stringify(event).replace(/(?<!\\)((?:\\\\)*)\\ud[89a-f][0-9a-f]{2}/g, "$1\\ufffd");

/** The job whose run threw an error, as our SDKs name it. */
function jobOf({ data }: Event): string | undefined {
  const sent = (data as { attributes?: Record<string, unknown> } | undefined)?.attributes;
  return sent?.["hoofbeat.run"] ? text(sent["hoofbeat.job"]) : undefined;
}

/** One step per release that changes the tables. Never edit a step that has been released. */
const MIGRATIONS = [
  `CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE projects (
     id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, key TEXT NOT NULL UNIQUE);
   CREATE TABLE jobs (
     id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects, name TEXT NOT NULL,
     env TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL, UNIQUE (project, name, env));
   CREATE TABLE pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL);
   CREATE TABLE alerts (
     id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects,
     opened INTEGER NOT NULL, closed INTEGER);
   CREATE TABLE changes (
     id INTEGER PRIMARY KEY, job INTEGER NOT NULL REFERENCES jobs, time INTEGER NOT NULL,
     previous TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL,
     grouped INTEGER NOT NULL DEFAULT 0, alert INTEGER REFERENCES alerts);
   CREATE INDEX changes_alert ON changes (alert);
   CREATE INDEX changes_new ON changes (id) WHERE grouped = 0;
   CREATE TABLE deliveries (
     id INTEGER PRIMARY KEY, alert INTEGER NOT NULL REFERENCES alerts, channel TEXT NOT NULL,
     event TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, created INTEGER NOT NULL,
     next INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, done INTEGER, error TEXT);
   CREATE INDEX deliveries_open ON deliveries (channel, alert) WHERE done IS NULL;
   CREATE TABLE threads (
     alert INTEGER NOT NULL REFERENCES alerts, channel TEXT NOT NULL, ref TEXT NOT NULL,
     PRIMARY KEY (alert, channel));`,
  `ALTER TABLE jobs ADD COLUMN created INTEGER;
   UPDATE jobs SET created = unixepoch() * 1000;
   ALTER TABLE jobs ADD COLUMN public TEXT;
   CREATE INDEX changes_job ON changes (job);
   ALTER TABLE alerts ADD COLUMN env TEXT NOT NULL DEFAULT 'production';
   ALTER TABLE alerts ADD COLUMN acked INTEGER;
   ALTER TABLE alerts ADD COLUMN acked_by TEXT;
   ALTER TABLE alerts ADD COLUMN remind INTEGER;
   ALTER TABLE deliveries ADD COLUMN note TEXT;`,
  `CREATE TABLE issues (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
     env TEXT NOT NULL, hash TEXT NOT NULL, title TEXT NOT NULL, place TEXT NOT NULL,
     service TEXT, status TEXT NOT NULL DEFAULT 'open', reason TEXT NOT NULL,
     first INTEGER NOT NULL, last INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 1,
     releases TEXT NOT NULL, changed INTEGER, changed_by TEXT,
     told INTEGER NOT NULL DEFAULT 0, alert INTEGER, UNIQUE (project, env, hash));
   CREATE INDEX issues_new ON issues (id) WHERE told = 0;
   CREATE INDEX issues_alert ON issues (alert);
   CREATE INDEX issues_last ON issues (status, last);
   ALTER TABLE alerts ADD COLUMN kind TEXT NOT NULL DEFAULT 'job';`,
  // AUTOINCREMENT: a new project must never get the number, and so the events, of a deleted one.
  `CREATE TABLE keys (
     key TEXT PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects,
     created INTEGER NOT NULL, used INTEGER);
   INSERT INTO keys SELECT key, id, unixepoch() * 1000, NULL FROM projects;
   CREATE TABLE new_projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
   INSERT INTO new_projects SELECT id, name FROM projects;
   DROP TABLE projects;
   ALTER TABLE new_projects RENAME TO projects;`,
  // AUTOINCREMENT: a receiver drops a message whose ID it has seen, and a link names its alert.
  `CREATE TABLE new_alerts (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
     opened INTEGER NOT NULL, closed INTEGER, env TEXT NOT NULL DEFAULT 'production',
     acked INTEGER, acked_by TEXT, remind INTEGER, kind TEXT NOT NULL DEFAULT 'job');
   INSERT INTO new_alerts
     SELECT id, project, opened, closed, env, acked, acked_by, remind, kind FROM alerts;
   DROP TABLE alerts;
   ALTER TABLE new_alerts RENAME TO alerts;
   CREATE TABLE new_deliveries (
     id INTEGER PRIMARY KEY AUTOINCREMENT, alert INTEGER NOT NULL REFERENCES alerts,
     channel TEXT NOT NULL, event TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
     created INTEGER NOT NULL, next INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
     done INTEGER, error TEXT, note TEXT);
   INSERT INTO new_deliveries
     SELECT id, alert, channel, event, first, last, created, next, attempts, done, error, note
     FROM deliveries;
   DROP TABLE deliveries;
   ALTER TABLE new_deliveries RENAME TO deliveries;
   ALTER TABLE issues ADD COLUMN created INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX deliveries_open ON deliveries (channel, alert) WHERE done IS NULL;`,
  // The issues of certificates that expire soon. One that is deleted can be told again.
  `ALTER TABLE jobs ADD COLUMN site TEXT;
   CREATE TABLE warnings (
     issue INTEGER PRIMARY KEY REFERENCES issues ON DELETE CASCADE, job INTEGER NOT NULL,
     host TEXT NOT NULL, expires INTEGER NOT NULL);`,
  // AUTOINCREMENT: a request that is sent twice must not reach a newer job.
  `CREATE TABLE new_jobs (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
     name TEXT NOT NULL, env TEXT NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL,
     created INTEGER, public TEXT, site TEXT, UNIQUE (project, name, env));
   INSERT INTO new_jobs
     SELECT id, project, name, env, config, state, created, public, site FROM jobs;
   DROP TABLE jobs;
   ALTER TABLE new_jobs RENAME TO jobs;`,
  // What a check sends and nobody sees again, and the tools that its MCP server had. Then when
  // domain names expire.
  `CREATE TABLE check_state (
     job INTEGER PRIMARY KEY REFERENCES jobs ON DELETE CASCADE, secrets TEXT NOT NULL, tools TEXT);
   CREATE TABLE domains (name TEXT PRIMARY KEY, asked INTEGER NOT NULL, expires INTEGER);`,
  // AUTOINCREMENT: the session of somebody who was removed must not become the next one's.
  // Of links and tokens only a hash is kept.
  `CREATE TABLE people (
     id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
     role TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE TABLE links (
     hash TEXT PRIMARY KEY, person INTEGER NOT NULL REFERENCES people ON DELETE CASCADE,
     created INTEGER NOT NULL, expires INTEGER NOT NULL, next TEXT NOT NULL);
   CREATE TABLE tokens (
     id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE,
     person INTEGER NOT NULL REFERENCES people ON DELETE CASCADE, name TEXT NOT NULL,
     access TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER);`,
  "ALTER TABLE jobs ADD COLUMN source TEXT;",
  // A session without a person has the admin token. Of its secret only a hash is kept.
  `CREATE TABLE sessions (
     id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE,
     person INTEGER REFERENCES people ON DELETE CASCADE, who TEXT NOT NULL, way TEXT NOT NULL,
     name TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL);
   CREATE TABLE passkeys (
     id INTEGER PRIMARY KEY AUTOINCREMENT, credential TEXT NOT NULL UNIQUE,
     person INTEGER NOT NULL REFERENCES people ON DELETE CASCADE, name TEXT NOT NULL,
     key TEXT NOT NULL, count INTEGER NOT NULL, created INTEGER NOT NULL, used INTEGER);`,
  // An error waits for its job to fail, and is told with that.
  `ALTER TABLE issues ADD COLUMN job TEXT;
   ALTER TABLE issues ADD COLUMN since INTEGER;
   ALTER TABLE issues ADD COLUMN cause INTEGER;`,
  `CREATE TABLE deploys (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
     env TEXT NOT NULL, service TEXT NOT NULL, release TEXT NOT NULL, time INTEGER NOT NULL,
     by TEXT, url TEXT, repo TEXT, head TEXT NOT NULL, commits TEXT, base TEXT, since INTEGER);
   CREATE INDEX deploys_place ON deploys (project, env, service, id);
   ALTER TABLE issues ADD COLUMN deploy INTEGER;
   ALTER TABLE issues ADD COLUMN came_in TEXT;
   ALTER TABLE issues ADD COLUMN came_from TEXT;
   ALTER TABLE issues ADD COLUMN came INTEGER;
   CREATE INDEX issues_deploy ON issues (deploy);`,
  `CREATE TABLE maps (hash TEXT PRIMARY KEY, body BLOB NOT NULL);
   CREATE TABLE map_files (
     project INTEGER NOT NULL REFERENCES projects, release TEXT NOT NULL, file TEXT NOT NULL,
     hash TEXT NOT NULL, size INTEGER NOT NULL, used INTEGER NOT NULL,
     PRIMARY KEY (project, release, file));
   CREATE INDEX map_files_hash ON map_files (hash);
   CREATE INDEX deploys_release ON deploys (project, release);`,
  `ALTER TABLE changes ADD COLUMN broke INTEGER;
   ALTER TABLE changes ADD COLUMN noticed INTEGER;
   ALTER TABLE issues ADD COLUMN sure INTEGER;
   CREATE INDEX deploys_time ON deploys (project, env, time);`,
  // Without envs, jobs or a project, a channel hears about all of them. The owner of an error is
  // the check that raised it. A narrow delivery went to a channel for some jobs, so others may not
  // have heard of its errors.
  `CREATE TABLE channels (
     id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL,
     settings TEXT NOT NULL, changed INTEGER NOT NULL, envs TEXT, jobs TEXT, project INTEGER);
   ALTER TABLE issues ADD COLUMN owner INTEGER;
   ALTER TABLE deliveries ADD COLUMN narrow INTEGER;`,
  `CREATE TABLE activity (
     id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, who TEXT NOT NULL,
     what TEXT NOT NULL);`,
  // What people write for the status page. `affects` has the numbers of jobs, and both are JSON.
  // AUTOINCREMENT: a feed reader knows an incident by its number.
  `CREATE TABLE incidents (
     id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, affects TEXT NOT NULL,
     updates TEXT NOT NULL, resolved INTEGER);
   CREATE INDEX incidents_resolved ON incidents (resolved);`,
  // When an error last came back after it was fixed.
  "ALTER TABLE issues ADD COLUMN back INTEGER;",
  // The sessions of each release. Those of people who sign in here are in `sessions`.
  `CREATE TABLE visits (
     project INTEGER NOT NULL REFERENCES projects, env TEXT NOT NULL, release TEXT NOT NULL,
     count INTEGER NOT NULL, crashed INTEGER NOT NULL, last INTEGER NOT NULL,
     PRIMARY KEY (project, env, release));
   CREATE TABLE crashes (
     seq INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects, env TEXT NOT NULL,
     id TEXT NOT NULL, time INTEGER NOT NULL, UNIQUE (project, id));
   CREATE INDEX crashes_project ON crashes (project, seq);`,
  // The DSN that copies go to.
  "ALTER TABLE projects ADD COLUMN sentry TEXT;",
  // What was merged into an error goes away with it. Hoofbeat's own errors get an owner. Of those
  // that a deploy brought, only the title tells.
  `ALTER TABLE issues ADD COLUMN until INTEGER;
   ALTER TABLE issues ADD COLUMN times INTEGER;
   ALTER TABLE issues ADD COLUMN more INTEGER;
   ALTER TABLE issues ADD COLUMN split INTEGER;
   ALTER TABLE issues ADD COLUMN part INTEGER REFERENCES issues ON DELETE CASCADE;
   CREATE INDEX issues_part ON issues (part) WHERE part IS NOT NULL;
   UPDATE issues SET owner = 0 WHERE owner IS NULL AND (id IN (SELECT issue FROM warnings)
     OR title GLOB '* does worse: [0-9]* times in [0-9]* minutes, and at most [0-9]* in half an hour before: *');`,
  // The errors that a project drops, and how many that were.
  `CREATE TABLE filters (
     project INTEGER NOT NULL REFERENCES projects, rule TEXT NOT NULL, off INTEGER NOT NULL DEFAULT 0,
     dropped INTEGER NOT NULL DEFAULT 0, last INTEGER, PRIMARY KEY (project, rule));`,
  // The requests of each endpoint in each hour, counted by how long they took. See traces.ts. The
  // hours are counted from 1970. When an endpoint is deleted, its rows go afterwards, in steps.
  `CREATE TABLE endpoints (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
     env TEXT NOT NULL, service TEXT NOT NULL, name TEXT NOT NULL, last INTEGER NOT NULL,
     UNIQUE (project, env, service, name));
   CREATE INDEX endpoints_last ON endpoints (project, last);
   CREATE TABLE requests (
     endpoint INTEGER NOT NULL, hour INTEGER NOT NULL,
     release TEXT NOT NULL, failed INTEGER NOT NULL,
     ${Array.from({ length: 33 }, (_, step) => `d${step} INTEGER NOT NULL`).join(", ")},
     PRIMARY KEY (endpoint, hour, release)) WITHOUT ROWID;`,
  // How long they took together. Nothing for what was counted before.
  "ALTER TABLE requests ADD COLUMN ms REAL;",
  // The same for how fast each page was on each device. See vitals.ts.
  `CREATE TABLE pages (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
     env TEXT NOT NULL, name TEXT NOT NULL, device TEXT NOT NULL, last INTEGER NOT NULL,
     UNIQUE (project, env, name, device));
   CREATE INDEX pages_last ON pages (project, last);
   CREATE TABLE vitals (
     page INTEGER NOT NULL, hour INTEGER NOT NULL, release TEXT NOT NULL,
     ${["lcp", "inp", "cls"]
       .flatMap((name) => Array.from({ length: 40 }, (_, step) => name + step))
       .map((name) => `${name} INTEGER NOT NULL DEFAULT 0`)
       .join(", ")},
     PRIMARY KEY (page, hour, release)) WITHOUT ROWID;`,
  // Whether it was told which endpoints (1) and pages (2) got worse with a deploy. See slower.ts.
  "ALTER TABLE deploys ADD COLUMN told INTEGER;",
  // What apps measure themselves: each set of labels, its numbers in every 5 minutes and, with the
  // part -1, in every hour, and the last value of those that count from a start on. See metrics.ts.
  `CREATE TABLE series (
     id INTEGER PRIMARY KEY AUTOINCREMENT, project INTEGER NOT NULL REFERENCES projects,
     env TEXT NOT NULL, service TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
     unit TEXT NOT NULL, bounds TEXT NOT NULL, labels TEXT NOT NULL, dropped TEXT NOT NULL,
     last INTEGER NOT NULL, UNIQUE (project, env, service, name, kind, unit, bounds, labels));
   CREATE INDEX series_last ON series (project, last);
   CREATE TABLE points (
     series INTEGER NOT NULL, hour INTEGER NOT NULL, part INTEGER NOT NULL,
     count REAL NOT NULL, sum REAL NOT NULL, min REAL, max REAL, steps TEXT,
     PRIMARY KEY (series, hour, part)) WITHOUT ROWID;
   CREATE TABLE streams (
     project INTEGER NOT NULL REFERENCES projects, id TEXT NOT NULL, hour INTEGER NOT NULL,
     start REAL NOT NULL, time REAL NOT NULL, value TEXT NOT NULL,
     PRIMARY KEY (project, id)) WITHOUT ROWID;
   CREATE INDEX streams_hour ON streams (project, hour);`,
];

/**
 * What an error waits for: a deploy of this release to its own environment. With a service, only one
 * of exactly that, because the error is listed with a deploy of the same release already.
 */
const cameIn = (env = "production", release = "", service: string | null = null) =>
  JSON.stringify([env.toLowerCase(), release, service]);

function migrate(db: DatabaseSync) {
  const version = Number(db.prepare("PRAGMA user_version").get()?.["user_version"]);
  if (version > MIGRATIONS.length)
    throw new Error("This data was written by a newer Hoofbeat. Upgrade, or restore a backup.");
  for (const [index, step] of MIGRATIONS.entries())
    if (index >= version) db.exec(`BEGIN; ${step} PRAGMA user_version = ${index + 1}; COMMIT;`);
}

const remove = (path: string) => rmSync(path, { recursive: true, force: true });

/** Whoever deletes an environment sees no difference between " Staging" and "staging". */
export const sameEnv = (env: string) => env.trim().toLowerCase();
/** Tells what is in the chosen project and environment. */
export const isIn =
  ({ env, project }: Filter) =>
  (one: { env: string; project: number }) =>
    (!env || sameEnv(one.env) === sameEnv(env)) && (!project || one.project === project);

export class StoreError extends Error {}

/** Hoofbeat tells what it found itself once, so it wouldn't come back after a while. */
export const isOwn = ({ owner }: Issue) => owner !== null;

/** For how long an issue is ignored. With neither, for good. */
export interface Ignored {
  ms?: number | undefined;
  times?: number | undefined;
}

/** Says why an ignored issue opens again with an error of this time, if that was only for a while. */
function wasIgnored({ until, changed, times, more }: Issue, time: number): string | undefined {
  if (until && time > until)
    return `Happened again after ${duration((until - (changed ?? 0)) / 1000)} of being ignored`;
  if (!more || more > 1 || time <= (changed ?? 0)) return undefined;
  return times === 1 ? "Happened once more" : `Happened ${times} more times`;
}

interface Write {
  work: () => unknown;
  by: string | undefined;
  resolve: (value: never) => void;
  reject: (e: unknown) => void;
}

export class Store {
  /** Set while events can't reach DuckDB. They stay safe in SQLite and are tried again. */
  flushError: string | undefined;
  /** Set while events take too much of the disk and can't be deleted. */
  roomError: string | undefined;
  folder: string;
  /** When the jobs were last checked. */
  ticked = Date.now();
  /** Reports that waited for the start can still come, so no job is judged yet. */
  isWaiting = false;
  #process = randomUUID();
  #alive = 0;
  /** For reports that arrive late. */
  #past = new Map<number, Moment[]>();
  #unedited = new Map<number, Moment[]>();
  #salt = "";
  readonly maps = new SourceMaps(this);
  readonly traces = new Traces(this);
  readonly vitals = new Vitals(this);
  readonly metrics = new Metrics(this);
  /** When the results of those checks last reached the disk. */
  saved = Date.now();
  /** How long one search may take. */
  searchMs = 5000;
  #db: DatabaseSync;
  #duck: DuckDBConnection;
  /** Searches have their own connection, so a slow one holds up nothing else. */
  #reader: DuckDBConnection;
  #searches = 0;
  /** Those of them that are over within half a second, so others can wait for them. */
  #trends = 0;
  #turn: Promise<unknown> = Promise.resolve();
  #instance: DuckDBInstance;
  #cleaners = new Set<DuckDBConnection>();
  #cleaning?: Promise<void>;
  /** It is about to end, so nothing long may begin. */
  isClosing = false;
  #triedAt = -Infinity;
  #tries = 0;
  #removing = 0;
  #held = { size: Infinity, at: 0 };
  #statements = new Map<string, StatementSync>();
  #redact: ReturnType<typeof redactor>;
  #redactSettings: ReturnType<typeof redactor>;
  #last = 0;
  /** How many wait for the flush to end. */
  #waiting = 0;
  #line: Promise<unknown> = Promise.resolve();
  /** What a request does is noted under `by`, which is set once that is known. */
  readonly asker = new AsyncLocalStorage<{ by?: string }>();
  #by: string | undefined;
  #refused = new Map<string, number>();
  #queue: Write[] = [];
  /** How long the disk took for the last commit. A slow one gets more at once. */
  #synced = 0;
  #flushing: Promise<void> | undefined;

  private constructor(
    folder: string,
    db: DatabaseSync,
    instance: DuckDBInstance,
    duck: DuckDBConnection,
    reader: DuckDBConnection,
    options: RedactOptions,
  ) {
    this.folder = folder;
    this.#db = db;
    watch(db, () => this.#by ?? null);
    db.function("same_env", { deterministic: true }, (env) => sameEnv(String(env)));
    db.function("one_line", { deterministic: true }, (text) => oneLine(String(text)));
    this.#instance = instance;
    this.#duck = duck;
    this.#reader = reader;
    const salt = this.meta("salt") ?? randomBytes(16).toString("hex");
    this.meta("salt", salt);
    this.#salt = salt;
    this.#redact = redactor(salt, options);
    this.#redactSettings = redactor(salt, { ...options, keepIps: true });
  }

  static async open(folder: string, options: RedactOptions = {}): Promise<Store> {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    remove(join(dirname(folder), "backup.part")); // A backup that was cut off.
    const db = new DatabaseSync(join(folder, "state.db"));
    // FULL: a commit returns only after the log is on disk.
    // References are checked again only after the migrations, which may replace a table.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = OFF;");
    migrate(db);
    db.exec("PRAGMA foreign_keys = ON;");
    const instance = await DuckDBInstance.create(join(folder, "events.duckdb"), {
      memory_limit: "512MB",
      threads: "2",
    });
    const duck = await instance.connect();
    const columns = Object.entries({ ...COLUMNS, time: "TIMESTAMP" }).map((c) => c.join(" "));
    await duck.run(`CREATE TABLE IF NOT EXISTS events (${columns.join(", ")})`);
    await duck.run("ALTER TABLE events ADD COLUMN IF NOT EXISTS issue INTEGER");
    // Of its texts. Measuring them later would take all the memory.
    await duck.run("ALTER TABLE events ADD COLUMN IF NOT EXISTS bytes INTEGER");
    const store = new Store(folder, db, instance, duck, await instance.connect(), options);
    const [row] = await store.query("SELECT coalesce(max(seq), 0) AS last FROM events");
    store.#last = Number(row?.["last"]);
    store.run("DELETE FROM pending WHERE seq <= ?", store.#last);
    // In a backup, the events may be a little newer than the state. New ones must come after them.
    store.run(
      "INSERT INTO sqlite_sequence SELECT 'pending', 0 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'pending')",
    );
    store.run("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'pending'", store.#last);
    return store;
  }

  /** Runs `work` in the next group commit. Resolves once it is on disk. */
  write<T>(work: () => T): Promise<T> {
    return new Promise((resolve, reject) => {
      const by = this.asker.getStore()?.by;
      if (this.#queue.push({ work, by, resolve, reject }) === 1) setImmediate(() => this.#commit());
    });
  }

  /** Does a part of a write, which goes on without it when it fails. Returns why it did. */
  attempt(work: () => void): Error | undefined {
    this.#db.exec("SAVEPOINT part");
    try {
      work();
      return undefined;
    } catch (error) {
      this.#db.exec("ROLLBACK TO part");
      return error as Error;
    } finally {
      this.#db.exec("RELEASE part");
    }
  }

  #commit() {
    const end = performance.now() + Math.max(TURN_MS, this.#synced);
    const most = this.#queue.length;
    const queue: Write[] = [];
    const done: (() => void)[] = [];
    try {
      this.#db.exec("BEGIN IMMEDIATE");
      while (queue.length < most && (!queue.length || performance.now() < end)) {
        const one = this.#queue[queue.length] as Write;
        queue.push(one);
        const { work, by, resolve, reject } = one;
        this.#db.exec("SAVEPOINT one");
        try {
          this.#by = by;
          const value = work() as never;
          done.push(() => resolve(value));
        } catch (error) {
          this.#db.exec("ROLLBACK TO one");
          done.push(() => reject(error));
        }
        this.#db.exec("RELEASE one");
      }
      const start = performance.now();
      this.#db.exec("COMMIT");
      this.#synced = performance.now() - start;
      for (const settle of done) settle();
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      for (const { reject } of queue.length ? queue : this.#queue) reject(error);
      if (!queue.length) this.#queue = [];
    } finally {
      this.#by = undefined;
      this.#queue.splice(0, queue.length);
      if (this.#queue.length) setImmediate(() => this.#commit());
    }
  }

  /** Whoever asks from here on is `by`. */
  actAs(by: string) {
    const asker = this.asker.getStore();
    if (asker) asker.by = by;
  }

  /** Notes what somebody did, for admins. What Hoofbeat does by itself isn't noted. */
  note(what: string, who = this.#by) {
    if (who)
      this.run("INSERT INTO activity (time, who, what) VALUES (?, ?, ?)", Date.now(), who, what);
  }

  /** Notes that somebody unknown was refused. The same is noted once an hour, so nobody can fill the
   * disk with it. */
  refused(what: string) {
    const now = Date.now();
    if (now - (this.#refused.get(what) ?? 0) < 3_600_000) return;
    this.#refused.set(what, now);
    this.write(() => this.note(what, "Somebody")).catch((error: unknown) =>
      console.error("Can't note who was refused:", error),
    );
  }

  /** Newest first. */
  activity(limit: number, before = Number.MAX_SAFE_INTEGER): Activity[] {
    const sql = "SELECT * FROM activity WHERE id < ? ORDER BY id DESC LIMIT ?";
    return this.rows(sql, before, limit) as unknown as Activity[];
  }

  meta(name: string, value?: string): string | undefined {
    if (value !== undefined)
      this.run("INSERT OR REPLACE INTO meta (name, value) VALUES (?, ?)", name, value);
    return this.rows("SELECT value FROM meta WHERE name = ?", name)[0]?.["value"] as string;
  }

  /** The newest event of a project that was deleted early, or 0. With an environment, also when
   * somebody began to delete that one. */
  cutUntil(project: number, env?: string): number {
    const own = env === undefined ? 0 : (this.meta(`cut ${project} ${sameEnv(env)}`) ?? 0);
    return Math.max(Number(this.meta(`cut ${project}`) ?? 0), Number(own));
  }

  /** The name of a project, when there is more than one to tell apart. */
  projectName(id: number): string | undefined {
    const names = this.rows("SELECT id, name FROM projects");
    return names[1] && (names.find((row) => row["id"] === id)?.["name"] as string);
  }

  projects(): Project[] {
    return this.rows("SELECT id, name, sentry AS sentryDsn FROM projects ORDER BY id").map(
      (row) => ({
        ...(row as unknown as Project),
        keys: this.rows(
          "SELECT key, created, used FROM keys WHERE project = ? ORDER BY created, rowid",
          Number(row["id"]),
        ) as unknown as Project["keys"],
      }),
    );
  }

  addProject(name: string): number {
    const id = Number(this.run("INSERT INTO projects (name) VALUES (?)", name).lastInsertRowid);
    this.addKey(id);
    return id;
  }

  addKey(project: number) {
    const key = randomBytes(16).toString("hex");
    this.run("INSERT INTO keys (key, project, created) VALUES (?, ?, ?)", key, project, Date.now());
  }

  /** The project that a key belongs to. Asked every time, so a deleted key stops at once. */
  owner(key: string, now: number): number | undefined {
    const [found] = this.rows("SELECT project, used FROM keys WHERE key = ?", key);
    if (found && Number(found["used"]) < now - 60_000)
      this.write(() => this.run("UPDATE keys SET used = ? WHERE key = ?", now, key)).catch(
        (error: unknown) => console.error("Can't record the use of a key:", error),
      );
    return found && Number(found["project"]);
  }

  /** What only this server can work out from a text. */
  secret = (text: string) => createHmac("sha256", this.#salt).update(text).digest("hex");

  /**
   * The secret that a project reports deploys with. A browser shows the project's own key to
   * everybody, who could then say that anything was deployed. This one goes away with that key.
   */
  deployKey(key: string) {
    const hash = this.secret(`deploy ${key}`);
    // By its start, it is recognised as a secret where it is in the output of a job.
    return `hoof_deploy_${hash.slice(0, 32)}`;
  }

  deployOwner(given: string, now: number): number | undefined {
    if (!/^hoof_deploy_[0-9a-f]{32}$/.test(given)) return undefined;
    const found = this.rows("SELECT key FROM keys").find(({ key }) =>
      timingSafeEqual(Buffer.from(this.deployKey(String(key))), Buffer.from(given)),
    );
    return found && this.owner(String(found["key"]), now);
  }

  /** Those with a job, an alert, an error, a deploy, sessions, requests, visits or metrics. */
  environments(project: number): string[] {
    const from = ["jobs", "alerts", "issues", "deploys"].map(
      (table) => `SELECT same_env(env) AS env FROM ${table} WHERE project = ?1`,
    );
    // Anyone can make some up, so only the latest of these.
    for (const table of ["visits", "endpoints", "pages", "series"])
      from.push(`SELECT env FROM (SELECT same_env(env) AS env FROM ${table} WHERE project = ?1
        AND env <> '' GROUP BY 1 ORDER BY max(last) DESC LIMIT ${MAX_ENVS})`);
    return this.rows(`${from.join(" UNION ")} ORDER BY env`, project).map(({ env }) => String(env));
  }

  /** Does something while no events are moved to DuckDB. New ones wait in SQLite. */
  #alone(work: () => Promise<void>): Promise<void> {
    this.#waiting++;
    const turn = this.#line.then(async () => {
      await this.flush(); // Some get in between, also when many are in the line.
      while (this.#flushing) await this.#flushing;
      this.#waiting--;
      const done = work();
      this.#flushing = done.catch(() => undefined).then(() => (this.#flushing = undefined));
      await done;
    });
    this.#line = turn.catch(() => undefined);
    return turn;
  }

  /** Deletes a project and everything that it ever sent. */
  removeProject(id: number) {
    return this.#freeing(() => this.#removeProject(id));
  }

  async #removeProject(id: number) {
    await this.write(() => {
      this.#erase(id);
      this.run("DELETE FROM keys WHERE project = ?", id);
      this.run("DELETE FROM filters WHERE project = ?", id);
      this.run("DELETE FROM streams WHERE project = ?", id);
      this.run("DELETE FROM map_files WHERE project = ?", id);
      this.run("DELETE FROM projects WHERE id = ?", id);
      this.run("DELETE FROM meta WHERE name = ?1 OR instr(name, ?1 || ' ') = 1", `cut ${id}`);
      this.maps.dropUnused();
    });
    await this.traces.prune();
    await this.flush();
    await this.#dropOrphans();
  }

  /** Deletes one of `environments()` and everything that it ever sent. */
  removeEnvironment(id: number, env: string) {
    // The events go first. If this is interrupted, the rest is still there, to be deleted again.
    return this.#alone(async () => {
      // Until all is gone, what is left doesn't say what was usual. A full disk can refuse this, and
      // then the deletion is needed most.
      const mark = () => this.meta(`cut ${id} ${env}`, String(Date.now()));
      await this.write(mark).catch((error: unknown) =>
        console.error("It can't be noted that an environment is deleted:", error),
      );
      // What DuckDB refused was stored without one, and goes when it is old.
      const all = await this.query(
        `SELECT DISTINCT env FROM events WHERE project = ${id} AND env IS NOT NULL`,
      );
      for (const { env: one } of all as { env: string }[])
        if (sameEnv(one) === env) await this.#removeAll(`project = ${id} AND env = $1`, [one]);
      await this.write(() => {
        this.#erase(id, env);
        this.run("DELETE FROM meta WHERE name = ?", `cut ${id} ${env}`);
        const project = this.projects().find((one) => one.id === id)?.name;
        this.note(`deleted the environment ${env} of the project ${project}`);
      });
      await this.traces.prune();
    });
  }

  #erase(...place: [project: number, env?: string]) {
    const where = `WHERE project = ?${place.length > 1 ? " AND same_env(env) = ?" : ""}`;
    const values = place as SQLInputValue[];
    const alerts = `(SELECT id FROM alerts ${where})`;
    this.run(`DELETE FROM changes WHERE job IN (SELECT id FROM jobs ${where})`, ...values);
    this.run(`DELETE FROM deliveries WHERE alert IN ${alerts}`, ...values);
    this.run(`DELETE FROM threads WHERE alert IN ${alerts}`, ...values);
    for (const table of [
      "alerts",
      "crashes",
      "deploys",
      "endpoints",
      "issues",
      "jobs",
      "pages",
      "series",
      "visits",
    ])
      this.run(`DELETE FROM ${table} ${where}`, ...values);
    const waiting = `SELECT seq, event ->> 'project' AS project, event ->> 'env' AS env FROM pending`;
    this.run(`DELETE FROM pending WHERE seq IN (SELECT seq FROM (${waiting}) ${where})`, ...values);
  }

  /** Deletes the events of projects that are gone. Also runs hourly, in case it was interrupted. */
  #dropOrphans() {
    return this.#removeInSteps(
      () => `project NOT IN (${[0, ...this.projects().map(({ id }) => id)].join(", ")})`,
    );
  }

  async #removeAll(where: string, values: string[] = []) {
    await this.#apart((own) => this.#remove(own, where, values));
  }

  /** On a connection of its own, so that no page waits for it, and nobody sees emptied events. */
  async #apart(work: (own: DuckDBConnection) => Promise<void>) {
    const own = await this.#instance.connect();
    this.#cleaners.add(own);
    try {
      await work(own);
    } finally {
      this.#cleaners.delete(own);
      own.closeSync();
    }
  }

  /** Others get their turn after each step, as this can go on for long. */
  async #removeInSteps(where: () => string) {
    await this.#apart(async (own) => {
      for (let seq: number | undefined = 0; seq !== undefined;) {
        const from: number = seq;
        if (this.isClosing) throw new Error("Hoofbeat is stopping.");
        await this.#alone(async () => void (seq = await this.#removeNext(own, from, where())));
      }
    });
  }

  /** What a project drops. The usual ones have no row until they are used or turned off. */
  filters(project: number): Dropped[] {
    const sql = "SELECT rule, off, dropped, last FROM filters WHERE project = ? ORDER BY rowid";
    const rows = this.rows(sql, project) as unknown as Dropped[];
    const usual = Object.keys(BUILT_IN).map(
      (rule) => rows.find((row) => row.rule === rule) ?? { rule, off: 0, dropped: 0, last: null },
    );
    return [...usual, ...rows.filter(({ rule }) => !(rule in BUILT_IN))];
  }

  /** The latest errors that apps sent, newest first, as far as they aren't too much to read. */
  async latestErrors(project: number): Promise<Event[]> {
    await this.flushSoon();
    // What was sent is long, so it is read only of those that are wanted.
    const rows = await this.query(
      `SELECT issue, type, message, release, env, data FROM events WHERE seq IN (
         SELECT seq FROM (
           SELECT seq, sum(coalesce(bytes, 1e6)) OVER (ORDER BY seq DESC) AS size FROM (
             SELECT seq, bytes FROM events WHERE project = $1 AND kind = 'error' AND issue IS NOT NULL
             ORDER BY seq DESC LIMIT 500))
         WHERE size < 5e6)
       ORDER BY seq DESC`,
      [project],
    );
    const read = (row: object) => ({ ...row, data: JSON.parse((row as { data: string }).data) });
    const errors = rows.map(read) as unknown as (Event & { data?: { format?: string } })[];
    return errors.filter(({ data }) => data?.format !== "check");
  }

  /**
   * Returns the issue of each error, also when that was merged into another one. Nothing for one
   * that is dropped.
   */
  addEvents(project: number, events: Event[], counts: Counts = {}): (number | undefined)[] {
    const isSent = !counts.isOwn && events.some(({ kind }) => kind === "error");
    const rules = isSent ? this.filters(project).flatMap(({ rule, off }) => (off ? [] : rule)) : [];
    return events.map((sent) => {
      const event = this.#clean(sent);
      const noise = event.kind === "error" && dropping(event, rules, counts.agent);
      if (noise) {
        this.run(
          `INSERT INTO filters (project, rule, dropped, last) VALUES (?, ?, 1, ?)
           ON CONFLICT DO UPDATE SET dropped = dropped + 1, last = excluded.last`,
          project,
          noise,
          Date.now(),
        );
        return undefined;
      }
      // Its own fingerprint has nothing to hide, and a setting can remove those of apps.
      if (counts.isOwn) event.data = sent.data;
      // A run that broke a rule failed too.
      const { broke } = (event.data ?? {}) as { broke?: string };
      const isError =
        event.kind === "error" || (event.kind === "ping" && (event.level === "fail" || !!broke));
      if (event.trace && (isError || event.kind === "ping"))
        this.traces.name(project, event.trace, isError);
      const issue =
        event.kind === "error"
          ? this.#issue(
              project,
              this.maps.resolve(project, event, Date.now()).event,
              jobOf(sent),
              counts,
            )
          : undefined;
      this.run(
        "INSERT INTO pending (event) VALUES (?)",
        eventJson({ project, ...event, issue, data: fit(event.data) }),
      );
      return issue;
    });
  }

  /** Counts an error under its issue, and opens the issue if it is new or came back. */
  #issue(project: number, event: Event, job: string | undefined, counts: Counts): number {
    const { time, service, release } = event;
    let { env = "production" } = event;
    let { hash, title, place } = describe(event);
    let isShared = false;
    let isSplit = false;
    /** The releases that had the error before it was split. */
    let had: string[] = [];
    const find = (): Issue | undefined => {
      const sql = "SELECT * FROM issues WHERE project = ? AND env = ? AND hash = ?";
      const [one] = this.rows(sql, project, env, hash) as unknown as Issue[];
      if (!one?.split || isSplit || isShared) return one;
      isSplit = true;
      had = JSON.parse(this.issue(one.id)?.releases ?? "[]") as string[];
      ({ hash, title, place } = describe(event, true));
      return find();
    };
    let found = find();
    if (!found) {
      // Anyone can send with a public key, and each environment has alerts of its own.
      counts.issues ??= new Map(
        this.rows(
          "SELECT env, sum(created > ?) AS n FROM issues WHERE project = ? GROUP BY env",
          Date.now() - 86_400_000,
          project,
        ).map((row) => [String(row["env"]), Number(row["n"])]),
      );
      const total = [...counts.issues.values()].reduce((sum, n) => sum + n, 0);
      if (total >= MAX_ISSUES && !counts.isOwn) {
        // A new one each day, so the next day's flood is told again.
        const day = new Date().toISOString().slice(0, 10);
        [hash, title, place] = [`other ${day}`, `More than ${MAX_ISSUES} new errors in a day`, ""];
        env = "production";
        // That there are too many is news, whichever job it was.
        job = undefined;
        had = [];
        isShared = true;
      } else if (counts.issues.size >= MAX_ENVS && !counts.issues.has(env) && !counts.isOwn)
        env = "other";
      found = find();
    }
    // What Hoofbeat itself finds, such as a certificate that expires, comes from no deploy. Nor
    // does a flood, which can be from several environments.
    const cause = (isNone = counts.isOwn || isShared) => {
      const found = isNone ? undefined : this.#causeOf(project, event);
      // Until its own deploy is reported, the release says what to wait for.
      // A release that something else replaced long ago can also be on its way back.
      const isOwn = !service || found?.service === "" || found?.service === service;
      const isLive = found && (!found.replaced || time - found.replaced < EARLY_MS);
      const only = isLive ? service : null;
      const waits =
        (isLive && isOwn) || isNone || !release ? null : cameIn(event.env, release, only);
      // Without a release, only a deploy shortly before is likely to be the cause. With one, another
      // service's deploy isn't, unless nothing is deployed as this service, such as a machine's name.
      const isSure = release
        ? isLive && (isOwn || !this.#isDeployed(project, service))
        : found && time - found.time < EARLY_MS;
      return [found?.id ?? null, waits, waits && (service ?? null), waits && time, isSure ? 1 : 0];
    };
    const where = oneLine([service, release].filter(Boolean).join(" "));
    if (!found) {
      counts.issues?.set(env, (counts.issues.get(env) ?? 0) + 1);
      const added = this.run(
        `INSERT INTO issues (project, env, hash, title, place, service, reason, first, last, releases, created, job, since, deploy, came_in, came_from, came, sure, owner)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        project,
        env,
        hash,
        title,
        place,
        service ?? null,
        ["New", place && `at ${place}`, where && `from ${where}`].filter(Boolean).join(" "),
        time,
        time,
        // After a fix, one of them doesn't bring it back.
        JSON.stringify([...new Set([...had, ...(release ? [release] : [])])].slice(-MAX_RELEASES)),
        Date.now(),
        job ?? null,
        job ? Date.now() : null,
        // After a split, what isn't new is a new one too.
        ...cause(counts.isOwn || isShared || isSplit),
        counts.isOwn ? 0 : null,
      );
      return Number(added.lastInsertRowid);
    }
    const { id } = found;
    // One from before an upgrade doesn't say yet whose it is.
    if (counts.isOwn) this.run("UPDATE issues SET owner = coalesce(owner, 0) WHERE id = ?", id);
    if (found.part) {
      // Its own numbers are for when it is taken out again.
      this.run("UPDATE issues SET count = count + 1, last = max(last, ?) WHERE id = ?", time, id);
      found = this.issue(id) as Issue;
    }
    const releases = JSON.parse(found.releases) as string[];
    const known = !release || releases.includes(release);
    // After a fix, the old release keeps failing until it is replaced. That is not a return.
    const fixed = found.status === "fixed" ? (found.changed ?? 0) : 0;
    const back = release ? !known && time > fixed : time > fixed + 3_600_000;
    // A release that is known can't bring the issue back, so one with a slow clock isn't noted.
    if (!known && back) releases.push(release);
    this.run(
      "UPDATE issues SET count = count + 1, more = more - (?1 > changed), last = max(last, ?1), releases = ?2 WHERE id = ?3",
      time,
      JSON.stringify(releases.slice(-MAX_RELEASES)),
      found.id,
    );
    const isBack = found.status === "fixed" && back;
    const reason = isBack
      ? `Came back${release ? ` in ${oneLine(release)}` : ""} after ${found.changed_by ?? "someone"} marked it as fixed`
      : wasIgnored(found, time);
    // An error that was ignored comes from no deploy of now.
    if (reason)
      this.run(
        `UPDATE issues SET status = 'open', told = 0, cause = NULL, back = ?, reason = ?,
           until = NULL, times = NULL, more = NULL, sure = 0, came_in = NULL WHERE id = ?`,
        Date.now(),
        reason,
        found.id,
      );
    if (isBack)
      this.run(
        "UPDATE issues SET deploy = ?, came_in = ?, came_from = ?, came = ?, sure = ? WHERE id = ?",
        ...cause(),
        found.id,
      );
    // Nobody was told yet, so the message about the job can still name it.
    if (job)
      this.run(
        `UPDATE issues SET job = ?, since = coalesce(since, ?)
         WHERE id = ? AND told = 0 AND status = 'open'`,
        job,
        Date.now(),
        found.id,
      );
    return id;
  }

  issues(
    status: IssueStatus,
    { env, project, text = "" }: Filter & { text?: string | undefined } = {},
    limit = 200,
    /** These are found as well, whatever the text. */
    also: number[] = [],
  ): Issue[] {
    return this.rows(
      `SELECT * FROM issues WHERE status = ?1 AND (?2 IS NULL OR same_env(env) = same_env(?2))
         AND (?3 IS NULL OR project = ?3)
         AND (instr(lower(one_line(title || ' ' || place || ' ' || coalesce(service, ''))), lower(?5))
           OR id IN (SELECT coalesce(part, id) FROM issues
             WHERE id IN (SELECT value FROM json_each(?6))))
       ORDER BY last DESC LIMIT ?4`,
      status,
      env ?? null,
      project ?? null,
      limit,
      oneLine(text),
      JSON.stringify(also),
    ) as unknown as Issue[];
  }

  /** The issues with an error since `from` that has this tag. With "user", also those of this person. */
  async issuesWith(name: string, value: string, from: number, project?: number): Promise<number[]> {
    // DuckDB refuses NUL and half an emoji.
    const clean = (words: string) => words.replaceAll("\0", "").toWellFormed();
    // An email address is stored as a code, unless a setting keeps it. What else is stored in place
    // of a value is the same for many people, so the rest around the code must be as it was.
    const code = this.#redact.text(value);
    const rest = code.split(/\[email \w+\]/);
    const isCode = rest.length > 1 && rest.every((part) => value.includes(part));
    const wanted = [clean(value), clean(isCode ? code : value)];
    const key = clean(name).replaceAll("~", "~0").replaceAll("/", "~1");
    const paths = [`/tags/${key}`, `/attributes/${key}`, ...(name === "user" ? PERSON : [])];
    const list = paths.map((_, index) => `$${index + 7}`).join(", ");
    // Looking for the text first is faster. The rest of the test is outside, or DuckDB would do it
    // before it takes the parts apart.
    const sent = fromData(
      `issue, CASE WHEN contains(data::VARCHAR, $3) OR contains(data::VARCHAR, $4) THEN data ->> [${list}] END AS sent`,
      `kind = 'error' AND issue IS NOT NULL AND time >= epoch_ms($1::BIGINT)
       AND ($2 IS NULL OR project = $2)`,
    );
    const found = await this.#read(
      `SELECT issue FROM (${sent}) GROUP BY issue HAVING bool_or(list_has_any(sent, [$5, $6]))`,
      [
        from,
        project ?? null,
        ...wanted.map((one) => JSON.stringify(one).slice(1, -1)),
        ...wanted,
        ...paths,
      ],
    );
    return found.flatMap(({ issue }) => issue ?? []);
  }

  /** How many people an issue hit since `from`, or why that isn't known. Its page waits for this. */
  async people(issue: number, from: number): Promise<number | string> {
    if (this.#searches > this.#trends)
      return "The people weren't counted, because a search is running. Try again soon.";
    const names = PERSON.map((_, index) => `sent[${index + 1}]`)
      .map(
        (one) =>
          `CASE WHEN ${one} <> '' AND NOT regexp_matches(${one}, '${SHARED.source}', 'i') THEN ${one} END`,
      )
      .join(", ");
    const sent = fromData(
      `data ->> ['${PERSON.join("', '")}'] AS sent`,
      `issue IN (${this.family(issue)}) AND time >= epoch_ms($1::BIGINT)`,
    );
    try {
      const [row] = await this.#read(
        `SELECT count(DISTINCT coalesce(${names}))::INTEGER AS n FROM (${sent})`,
        [from],
        1000,
      );
      return Number((row as { n?: number } | undefined)?.n);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      return "These are too many errors to count the people in them.";
    }
  }

  countIssues({ env, project }: Filter, status: IssueStatus = "open"): number {
    const sql = `SELECT count(*) AS n FROM issues WHERE status = ?3
      AND (?1 IS NULL OR same_env(env) = same_env(?1)) AND (?2 IS NULL OR project = ?2)`;
    return Number(this.rows(sql, env ?? null, project ?? null, status)[0]?.["n"]);
  }

  /** What needs somebody now, for the side bar of every page. */
  counts(filter: Filter) {
    const fits = "(?1 IS NULL OR same_env(env) = same_env(?1)) AND (?2 IS NULL OR project = ?2)";
    const count = (from: string) =>
      Number(
        this.rows(
          `SELECT count(*) AS n FROM ${from} AND ${fits}`,
          filter.env ?? null,
          filter.project ?? null,
        )[0]?.["n"],
      );
    return {
      jobs: count("jobs WHERE state ->> '$.status' IN ('late', 'failing')"),
      errors: this.countIssues(filter),
      alerts: count("alerts WHERE closed IS NULL"),
    };
  }

  /** How often each issue happened on each of the days up to now, the last one last. Nothing if that
   * isn't known soon, as a list doesn't wait for it. */
  async trends(issues: number[], days: number, now: number): Promise<Map<number, number[]>> {
    const found = new Map<number, number[]>();
    if (this.#searches || !issues.length) return found;
    const all = JSON.stringify(issues);
    const parts = this.rows(
      "SELECT id, part FROM issues WHERE part IN (SELECT value FROM json_each(?))",
      all,
    );
    const whole = new Map(parts.map(({ id, part }) => [Number(id), Number(part)]));
    const first = Math.floor(now / 86_400_000) - days + 1;
    this.#trends++;
    try {
      const rows = await this.#read(
        `SELECT issue, (epoch_ms(time) // 86400000 - ${first})::INTEGER AS day, count(*)::INTEGER AS n
         FROM events WHERE time >= epoch_ms(${first * 86_400_000}::BIGINT)
           AND issue IN (${[...issues, ...whole.keys()].join(", ")}) GROUP BY ALL`,
        [],
        500,
      );
      for (const { issue, day, n } of rows as unknown as Record<"issue" | "day" | "n", number>[]) {
        const id = whole.get(Number(issue)) ?? Number(issue);
        const counts = found.get(id) ?? Array.from({ length: days }, () => 0);
        if (day < days) counts[day] = (counts[day] ?? 0) + n;
        found.set(id, counts);
      }
    } catch (error) {
      // A list of errors comes without it, whatever is wrong.
      if (!(error instanceof StoreError))
        console.error("Can't count the errors of each day:", error);
    } finally {
      this.#trends--;
    }
    return found;
  }

  /** Of one that was merged, this is the error that it is part of now. */
  issue(id: number): Issue | undefined {
    const sql =
      "SELECT * FROM issues WHERE id = coalesce((SELECT part FROM issues WHERE id = ?1), ?1)";
    return this.rows(sql, id)[0] as unknown as Issue | undefined;
  }

  /** What was merged into an error. */
  parts(issue: number): Issue[] {
    const sql = "SELECT * FROM issues WHERE part = ? ORDER BY id";
    return this.rows(sql, issue) as unknown as Issue[];
  }

  /** The numbers of an error and its parts, for a query of the events, which keep their own. */
  family = (issue: number) => [issue, ...this.parts(issue).map(({ id }) => id)].join(", ");

  /** The latest errors of an issue, newest first. */
  async samples(issue: number, limit: number) {
    const rows = await this.query(
      `SELECT seq::DOUBLE AS seq, epoch_ms(time)::DOUBLE AS time, type, message, release, service, trace,
         data, project FROM events WHERE issue IN (${this.family(issue)}) ORDER BY seq DESC LIMIT $1`,
      [limit],
    );
    return rows.map((row, index) => {
      const sent = { ...row, data: JSON.parse(row["data"] as string) as unknown };
      const { project, ...event } = sent as unknown as Event & { seq: number; project: number };
      // Its map can have come after it. Nobody reads more than a few.
      const { event: readable, missing } =
        index < 3 ? this.maps.resolve(project, event) : { event, missing: undefined };
      return { ...event, stack: stackOf(readable), readable, missing };
    });
  }

  /**
   * When the latest runs of a job were first heard of: their start, or their end if it sends no
   * starts. None if these are too few days to see that it rests in the weekend.
   */
  async starts(job: Job, limit: number): Promise<number[]> {
    const pings = "FROM events WHERE kind = 'ping' AND project = $1 AND type = $2 AND env = $3";
    const names = [job.project, job.name, job.env];
    const rows = await this.query(
      `SELECT epoch_ms(time)::DOUBLE AS time, level ${pings} AND level IN ('run', 'ok', 'fail')
         -- Some can be later when the clock was ahead for a while.
         AND epoch_ms(time) < $5
       ORDER BY time DESC LIMIT $4`,
      [...names, limit * 2, Date.now() + 600_000],
    );
    // Many ends in a row without a start: it sends none, or no longer.
    const first = rows.findIndex(({ level }) => level === "run");
    const isStarted = first !== -1 && first < 5;
    const all = isStarted
      ? rows.filter(({ level }) => level === "run")
      : rows.slice(0, first === -1 ? rows.length : first);
    // Not all of them are looked at, and those that are can lie between two weekends.
    const latest = all.slice(0, limit).map(({ time }) => Number(time));
    const [newest = 0, oldest = 0] = [latest[0], latest.at(-1)];
    const isCut = all.length > limit || rows.length === limit * 2;
    if (isCut && newest - oldest < 8 * 86_400_000) {
      const [rest] = await this.query(
        `SELECT max(gap)::DOUBLE AS longest FROM (
           SELECT time, epoch_ms(time) - lag(epoch_ms(time)) OVER (ORDER BY time) AS gap
           ${pings} AND level IN (${isStarted ? "'run'" : "'ok', 'fail'"}))
         WHERE time > epoch_ms($4::BIGINT) AND time <= epoch_ms($5::BIGINT)`,
        [...names, newest - 8 * 86_400_000, newest],
      );
      if (Number(rest?.["longest"]) > 3_600_000) return [];
    }
    return latest;
  }

  /** The latest finished runs of a job, newest first. */
  async runs(job: Job, limit: number): Promise<Run[]> {
    const rows = await this.query(
      `SELECT seq::DOUBLE AS seq, epoch_ms(time)::DOUBLE AS time, level, message, trace, data
       FROM events WHERE kind = 'ping' AND project = $1 AND type = $2 AND env = $3
         AND level IN ('ok', 'fail')
       -- Not first when the clock was ahead for a while.
       ORDER BY epoch_ms(time) > $5, time DESC, seq DESC LIMIT $4`,
      [job.project, job.name, job.env, limit, Date.now() + 600_000],
    );
    return rows.map(({ data, ...row }) => {
      const {
        broke,
        seconds = null,
        ...sent
      } = JSON.parse(data as string) as Record<string, unknown>;
      const numbers = Object.entries(sent).filter(([, value]) => typeof value === "number");
      const isFine = job.state.fine?.includes(Number(row["time"]));
      return {
        ...row,
        broke: isFine ? undefined : broke,
        seconds,
        numbers: new Map(numbers),
      } as unknown as Run;
    });
  }

  /** The conditions of a search in these times, and their values. */
  #matching(wanted: Partial<Search>, ranges: (readonly [from: number, to: number])[]) {
    const { before, project, kind, env, service, level, text } = wanted;
    const where = [
      ranges
        .map(
          (_, at) =>
            `time BETWEEN epoch_ms($${2 * at + 1}::BIGINT) AND epoch_ms($${2 * at + 2}::BIGINT)`,
        )
        .join(" OR "),
    ];
    const values: (string | number)[] = ranges.flat();
    const add = (value: string | number | undefined, test: (name: string) => string) => {
      // DuckDB refuses NUL and half an emoji.
      const clean = typeof value === "string" ? value.replaceAll("\0", "").toWellFormed() : value;
      if (!clean) return;
      values.push(clean);
      where.push(test(`$${values.length}`));
    };
    add(before, (value) => `seq < ${value}::BIGINT`);
    add(project, (value) => `project = ${value}::BIGINT`);
    add(kind ?? "trace", (value) => (kind ? `kind = ${value}` : `kind <> ${value}`));
    // Whatever their case, and as `sameEnv` does, without a line break from a file.
    add(env && sameEnv(env), (value) => `lower(trim(env, E' \\t\\r\\n')) = lower(${value})`);
    add(service, (value) => `service = ${value}`);
    add(level, (value) => `starts_with(lower(level), lower(${value}))`);
    add(text, (value) =>
      ["message", "type"].map((name) => `contains(lower(${name}), lower(${value}))`).join(" OR "),
    );
    return { where, values };
  }

  /** How many errors and logs of apps match, for each `size` ms before `end`: 0 is the last. */
  async tally(
    wanted: Partial<Search>,
    size: number,
    end: number,
    ranges: (readonly [from: number, to: number])[],
  ): Promise<Map<number, number>> {
    const { where, values } = this.#matching(wanted, ranges);
    where.push("kind IN ('error', 'log') AND service IS DISTINCT FROM 'hoofbeat'");
    const which = where.join(") AND (");
    const rows = await this.count(
      `SELECT ((${end} - epoch_ms(time)) // ${size})::DOUBLE AS place, count(*)::DOUBLE AS n
       FROM events WHERE (${which}) AND seq NOT IN (
         -- What Hoofbeat wrote itself, as a warning can name what is looked for. The rest comes
         -- first: the data of other errors is long, and reading it all would take the memory.
         SELECT seq FROM events WHERE (${which}) AND kind = 'error' AND level = 'warning'
           AND (type IS NULL OR type = 'Slower') AND bytes < 4000 AND (data ->> '$.format') = 'check')
       GROUP BY place`,
      values,
    );
    return new Map(rows.map(({ place, n }) => [Number(place), Number(n)]));
  }

  /** Is all that has arrived until now in the event database? It waits a second for that at most. */
  async isCaughtUp(): Promise<boolean> {
    const [row] = this.rows("SELECT max(seq) AS last FROM pending");
    await this.flushSoon();
    return this.#last >= Number(row?.["last"] ?? 0);
  }

  /** Searches what was sent, the last to arrive first. */
  search(wanted: Search, limit: number): Promise<Found[]> {
    const { where, values } = this.#matching(wanted, [[wanted.from, wanted.to]]);
    return this.#read(
      `SELECT ${LISTED} FROM events WHERE (${where.join(") AND (")})
       ORDER BY events.seq DESC LIMIT ${limit}`,
      values,
    );
  }

  /** The events closest in time to this one, newest first: of its service, with the job runs. */
  async around({ seq, time, project, env, service }: Found, span: number): Promise<Found[]> {
    const found = await this.#read(
      `SELECT ${LISTED} FROM events
       WHERE time BETWEEN epoch_ms($1::BIGINT) AND epoch_ms($2::BIGINT) AND project = $3
         AND kind <> 'trace' AND lower(env) IS NOT DISTINCT FROM lower($4) AND ($5 IS NULL OR service = $5 OR kind IN ('ping', 'deploy'))
       ORDER BY abs(epoch_ms(events.time) - $6::BIGINT), abs(events.seq - $7::BIGINT) LIMIT 41`,
      [time - span, time + span, project, env ?? null, service ?? null, time, seq],
    );
    return found.sort((a, b) => b.time - a.time || b.seq - a.seq);
  }

  /** One event, with everything that was sent. */
  async event(seq: number): Promise<Found | undefined> {
    const [row] = await this.query(
      `SELECT * REPLACE (seq::DOUBLE AS seq, epoch_ms(time)::DOUBLE AS time) FROM events
       WHERE events.seq = $1::BIGINT`,
      [seq],
    );
    if (!row) return undefined;
    const data: unknown = JSON.parse((row["data"] as string | null) ?? "null");
    return { ...(row as unknown as Found), data };
  }

  /** Those of the traces of these events that have details that were kept, in the same order. */
  async keptTraces(events: Pick<Event, "trace" | "time">[]): Promise<string[]> {
    const ids = [...new Set(events.flatMap(({ trace }) => trace?.toLowerCase() ?? []))];
    if (!ids.length) return [];
    const times = events.map(({ time }) => time);
    const found = await this.query(
      `SELECT DISTINCT trace FROM events WHERE ${IS_PART}
         AND time BETWEEN epoch_ms($1::BIGINT) AND epoch_ms($2::BIGINT)
         AND trace IN (${ids.map((_, index) => `$${index + 3}`).join(", ")})`,
      [Math.min(...times) - ERROR_AFTER_MS, Math.max(...times) + ERROR_BEFORE_MS, ...ids],
    );
    const kept = new Set(found.map(({ trace }) => trace));
    return ids.filter((id) => kept.has(id));
  }

  /** What came with a trace, around the time of these spans and of all that was kept: the first 20
   * errors, where merged ones are one, and the first 100 job runs and logs, by time. */
  async belongingTo(trace: string, spans: TraceSpan[]) {
    const [whole] = await this.query(
      `SELECT epoch_ms(min(time))::DOUBLE AS first, epoch_ms(max(time))::DOUBLE AS last
       FROM events WHERE kind = 'trace' AND trace = $1`,
      [trace],
    );
    const [first, last] = [Number(whole?.["first"]), Number(whole?.["last"])];
    const from = spans.reduce((least, { time }) => Math.min(least, time), first);
    const to = spans.reduce((most, { time, ms }) => Math.max(most, time + ms), last);
    const where = `lower(trace) = $1 AND time BETWEEN epoch_ms($2::BIGINT) AND epoch_ms($3::BIGINT)`;
    const values = [trace, from - ERROR_BEFORE_MS, to + ERROR_AFTER_MS];
    const [found, events] = await Promise.all([
      this.query(
        `SELECT DISTINCT issue FROM events WHERE kind = 'error' AND ${where} ORDER BY issue LIMIT 21`,
        values,
      ),
      this.query(
        `SELECT ${LISTED} FROM events WHERE kind IN ('ping', 'log') AND ${where}
         ORDER BY kind = 'log', events.time, events.seq LIMIT 101`,
        values,
      ) as Promise<unknown> as Promise<Found[]>,
    ]);
    const all = found.slice(0, 20).flatMap(({ issue }) => this.issue(Number(issue)) ?? []);
    const errors = [...new Map(all.map((issue) => [issue.id, issue])).values()];
    return {
      errors,
      hasMoreErrors: found.length > 20,
      events: events.slice(0, 100).sort((a, b) => a.time - b.time || a.seq - b.seq),
      hasMoreEvents: events.length > 100,
    };
  }

  /** The spans of a trace that were kept, by time. `cut` says that some are left out. The last to come
   * are read, as what began a trace comes at its end. */
  async trace(id: string): Promise<{ spans: TraceSpan[]; cut?: true }> {
    const parts = await this.#read(
      `SELECT project, env, service, release, epoch_ms(time)::DOUBLE AS time, data FROM events
       WHERE ${IS_PART} AND trace = $1 ORDER BY seq DESC LIMIT ${MAX_PARTS + 1}`,
      [id],
    );
    const said = await this.query(
      "SELECT 1 FROM events WHERE kind = 'trace' AND level = 'cut' AND trace = $1 LIMIT 1",
      [id],
    );
    let isCut = parts.length > MAX_PARTS || said.length > 0;
    const spans: object[] = [];
    for (const { time, data, ...place } of parts.slice(0, MAX_PARTS)) {
      if (spans.length >= MAX_SPANS) {
        isCut = true;
        break;
      }
      // One that was too large says in between how many were cut.
      const some = (JSON.parse(String(data)) as { spans: (Span | string)[] }).spans;
      for (const span of some.toReversed()) {
        isCut ||= typeof span === "string" || spans.length >= MAX_SPANS;
        if (typeof span === "string") continue;
        if (spans.length >= MAX_SPANS) break;
        const { ids, at, ...rest } = span;
        const [own, parent] = ids.split("-");
        spans.push({ id: own, parent: parent || null, ...place, time: time + at, ...rest });
      }
    }
    // Those of the same time stay in the order in which they came.
    const all = (spans as TraceSpan[]).reverse().sort((a, b) => a.time - b.time);
    return { spans: all, ...(isCut && { cut: true }) };
  }

  /** For what nobody waits for. No page and no event waits for it either. */
  async count(sql: string, values: (string | number)[]): Promise<Record<string, unknown>[]> {
    let rows: Record<string, unknown>[] = [];
    await this.#apart(async (own) => {
      const end = Date.now() + 2 * this.searchMs;
      // Again and again: one that arrives before the query has started does nothing.
      const timer = setInterval(() => {
        if (this.isClosing || Date.now() > end) own.interrupt();
      }, 50);
      const found = own.runAndReadAll(sql, values).finally(() => clearInterval(timer));
      rows = (await found).getRowObjectsJson();
    });
    return rows;
  }

  /** Reads one after the other. One that takes too long is stopped. */
  async #read(sql: string, values: (string | number | null)[], most = 5000): Promise<Found[]> {
    if (this.#searches >= MAX_SEARCHES)
      throw new StoreError("Too many searches are waiting. Try again soon.");
    this.#searches++;
    const result = this.#turn.then(async () => {
      const read = () => {
        // Again and again: one that arrives before the query has started does nothing.
        const timer = setInterval(() => this.#reader.interrupt(), Math.min(most, this.searchMs));
        return this.#reader.runAndReadAll(sql, values).finally(() => clearInterval(timer));
      };
      try {
        const found = await read();
        return found.getRowObjectsJson() as unknown as Found[];
      } catch (error) {
        if (!/INTERRUPT|Out of Memory/.test(String(error))) throw error;
        throw new StoreError("This search took too long. Choose a shorter time or fewer events.");
      } finally {
        this.#searches--;
      }
    });
    this.#turn = result.catch(() => undefined);
    return result;
  }

  /** Marks an issue by hand, or ignores it only for some milliseconds or so many times. An alert is
   * over when none of its issues is open. */
  resolve(id: number, status: IssueStatus, by: string, now: number, { ms, times }: Ignored = {}) {
    const issue = this.issue(id);
    if (!issue) return;
    if ((ms || times) && isOwn(issue))
      throw new StoreError("What Hoofbeat itself found can only be ignored for good.");
    this.run(
      `UPDATE issues SET status = ?, changed = ?, changed_by = ?, until = ?, times = ?5, more = ?5
       WHERE id = ?`,
      status,
      now,
      by,
      ms ? now + ms : null,
      times ?? null,
      issue.id,
    );
    this.#closeAlerts(now);
  }

  /** Makes several issues one, which is the oldest. The others keep their events and their own
   * numbers, so that they can be taken out again. */
  merge(ids: number[], now: number) {
    const all = [...new Set(ids.flatMap((id) => this.issue(id)?.id ?? []))]
      .sort((a, b) => a - b)
      .flatMap((id) => this.issue(id) ?? []);
    const [main] = all;
    if (!main || all.length < 2) throw new StoreError("Choose two or more errors to merge.");
    // Spelled the same too, because alerts and quiet environments go by that.
    const isNear = ({ project, env }: Issue) => project === main.project && env === main.env;
    if (!all.every(isNear))
      throw new StoreError("Only errors of the same project and environment can be merged.");
    // Others would need rules for whose mark counts.
    if (all.some(({ status }) => status !== "open"))
      throw new StoreError("Only open errors can be merged. Open the others again first.");
    if (all.some(isOwn)) throw new StoreError("What Hoofbeat itself found can't be merged.");
    // That ends with the job, also when the error goes on.
    const inJob = "SELECT 1 FROM alerts WHERE id = ? AND kind = 'job' AND closed IS NULL";
    const told = all.find(({ alert }) => this.rows(inJob, alert).length);
    if (told)
      throw new StoreError(
        `"${told.title}" is part of the alert of a job. Merge it when that is over.`,
      );
    const chosen = JSON.stringify(all.map(({ id }) => id));
    const those = "(SELECT value FROM json_each(?1))";
    // The latest of each come last, as only so many are kept.
    const releases = all
      .flatMap((one) => [...(JSON.parse(one.releases) as string[]).toReversed().entries()])
      .sort(([a], [b]) => a - b)
      .map(([, release]) => release);
    // It goes on in an alert that people were told of and that is open, so they aren't told twice.
    // Without one, they are told if they don't know one of them yet. The message about a job that
    // broke last can still get lost, and then the whole is told instead.
    // The deploy of that one didn't bring this one, nor the other way around.
    this.run(
      `UPDATE issues SET releases = ?2, (count, first, last) = (
           SELECT sum(count), min(first), max(last) FROM issues WHERE id IN ${those}),
         (${MARK}, back, sure, came_in) = (
           SELECT ${MARK}, max(created, coalesce(back, 0)), iif(id = issues.id, sure, 0),
             iif(id = issues.id, came_in, NULL)
           FROM issues AS one WHERE id IN ${those}
           ORDER BY told AND EXISTS (
             SELECT 1 FROM alerts WHERE id = one.alert AND closed IS NULL) DESC, told, cause DESC, id LIMIT 1)
       WHERE id = ?3`,
      chosen,
      JSON.stringify([...new Set(releases)].slice(0, MAX_RELEASES).toReversed()),
      main.id,
    );
    // What was merged into one of the others is now beside it, with a number of its own.
    this.run(
      `UPDATE issues SET count = count - (
         SELECT coalesce(sum(count), 0) FROM issues AS own WHERE own.part = issues.id)
       WHERE id IN ${those} AND id <> ?2`,
      chosen,
      main.id,
    );
    this.run(
      `UPDATE issues SET part = ?2, told = 1, status = 'merged'
       WHERE (id IN ${those} OR part IN ${those}) AND id <> ?2`,
      chosen,
      main.id,
    );
    this.#closeAlerts(now);
  }

  /** Undoes a merge for one part. It goes on as the whole is now, also in its alert: what people
   * were told, or marked, was about both. */
  takeOut(issue: number, part: number) {
    const own = "(SELECT count FROM issues WHERE id = ?2 AND part = ?1)";
    this.run(`UPDATE issues SET count = count - coalesce(${own}, 0) WHERE id = ?1`, issue, part);
    this.run(
      `UPDATE issues SET part = NULL, sure = 0, came_in = NULL, (${MARK}, releases, back) = (
         SELECT ${MARK}, releases, max(back, coalesce(issues.back, 0))
         FROM issues AS main WHERE id = ?1)
       WHERE id = ?2 AND part = ?1`,
      issue,
      part,
    );
  }

  /** From now on, each message of an issue is one of its own. */
  split(issue: number) {
    // The messages of another would be told as new ones, though somebody has dealt with them.
    if (this.issue(issue)?.status !== "open")
      throw new StoreError("Only open errors can be split. Open it again first.");
    // It finds its own again, and would have two.
    if (isOwn(this.issue(issue)!))
      throw new StoreError("What Hoofbeat itself found can't be split.");
    this.run("UPDATE issues SET split = 1 WHERE id = ?1 OR part = ?1", issue);
  }

  #closeAlerts(now: number) {
    this.run(
      `UPDATE alerts SET closed = ? WHERE closed IS NULL AND CASE kind
         WHEN 'error' THEN NOT EXISTS (
           SELECT 1 FROM issues WHERE alert = alerts.id AND status = 'open')
         ELSE NOT EXISTS (
           SELECT 1 FROM changes JOIN jobs ON jobs.id = job
           WHERE alert = alerts.id AND json_extract(state, '$.status') IN ('late', 'failing'))
         -- A recovery that isn't grouped yet closes the alert itself, with a message.
         AND NOT EXISTS (
           SELECT 1 FROM changes WHERE grouped = 0
             AND job IN (SELECT job FROM changes AS own WHERE own.alert = alerts.id)) END`,
      now,
    );
  }

  /** Settings without the secrets that they may hold. The team's own servers are no secret. */
  redact<T>(settings: T): T {
    return this.#redactSettings.clean(settings);
  }

  /** As events are cleaned, for what is cut before it becomes one. */
  redactData<T>(data: T): T {
    return this.#redact.clean(data);
  }

  /** Everything that is stored comes through here. The name of a job or a release is kept. */
  #clean<T extends Event>(event: T): T {
    // Spans are cleaned before they are cut. The message is how long a request took, and one that
    // took very long could look like a card number.
    if (event.kind === "trace") return { ...event };
    // The numbers that a job reports are its own.
    const data = event.kind === "ping" ? event.data : this.#redact.clean(event.data);
    const body = (data as { body?: unknown } | undefined)?.body;
    const message = event.message
      ? this.#redact.text(event.message)
      : body && JSON.stringify(body).slice(0, 10_000);
    return { ...event, ...(message ? { message } : {}), data };
  }

  /** Records a ping and updates its job, creating the job on its first ping. */
  /** `at` is when the ping was made, if it had to wait for Hoofbeat. */
  ping(project: number, sent: Ping, now: number, at = now): Job {
    // The message also ends up in the job's reason, and from there in alerts.
    // JSON is cleaned by the names of its fields first.
    const { output } = sent;
    const why = sent.why && this.#redact.text(sent.why);
    const printed = typeof output === "string" ? output.slice(0, MAX_MESSAGE) : output;
    const cleaned = this.#redact.clean(printed);
    const parts = [
      why,
      sent.message && this.#redact.text(sent.message),
      typeof cleaned === "string" ? cleaned : JSON.stringify(cleaned),
    ];
    const message = parts.filter(Boolean).join("\n").slice(0, MAX_MESSAGE);
    const ping = { ...sent, ...(message && { message }), ...(why && { why }) };
    const found = this.find(project, ping.job, ping.env);
    // The key may be public, and only Hoofbeat knows how its own checks went.
    if (found?.site && !ping.isCheck)
      throw new StoreError("A website check has this name. Give the job another one.");
    // The first 300 characters of a message are enough for the reason.
    const short = {
      ...ping,
      output: undefined,
      ...(message && { message: message.trimStart().slice(0, 400) }),
    };
    const first = firstMoment({ ...DEFAULTS, ...ping.config }, at);
    const { mine, moments } = hear(
      found ? this.#pastOf(found) : [first],
      short,
      now,
      at,
      !this.isWaiting,
    );
    const { config, state } = moments.at(-1)!;
    const job = found ?? this.#createJob(project, ping, config, first.state, now);
    this.#save(job, config, state, now);
    if (!ping.isCheck) this.#past.set(job.id, moments);
    const run = ping.run ?? mine.open?.id;
    this.addEvents(project, [
      {
        // As in `state.last`: a late end can have moved to its start.
        time: Math.floor(mine.at),
        kind: "ping",
        env: ping.env,
        level: ping.state,
        type: ping.job,
        message: ping.message,
        trace: ping.trace,
        data: {
          ...ping.metrics,
          run: run && this.#redact.text(run),
          seconds: mine.timed.duration ?? null,
          broke: broken(mine.config, mine.before, mine.timed),
        },
      },
    ]);
    return { ...job, config, state };
  }

  /** How a job was in the last minutes. Forgotten when something else has changed it. */
  #pastOf({ id, config, state }: Job): Moment[] {
    const now = JSON.stringify([config, state]);
    const isSame = (past?: Moment[]) =>
      JSON.stringify([past?.at(-1)?.config, past?.at(-1)?.state]) === now;
    // A change by hand can be undone, as when it was only tried.
    const past = [this.#past.get(id), this.#unedited.get(id)].find(isSame);
    return past ?? [{ at: 0, config, state }];
  }

  find(...place: [project: number, name: string, env: string]): Job | undefined {
    return this.#jobs("WHERE project = ? AND name = ? AND env = ?", place)[0];
  }

  jobs(): Job[] {
    return this.#jobs("ORDER BY name, env", []);
  }

  job(id: number): Job | undefined {
    return this.#jobs("WHERE id = ?", [id])[0];
  }

  /** Changes a job by hand. */
  update(job: Job, config: JobConfig, state: JobState, now: number) {
    const moved =
      config.schedule !== job.config.schedule || config.timezone !== job.config.timezone;
    const due = nextDue(config, now);
    const next = afresh({ ...state, ...(state.status === "paused" ? { planned: due } : { due }) });
    const after = moved && state.due === job.state.due ? next : state;
    const past = this.#pastOf(job);
    this.#unedited.set(job.id, past);
    this.#save(job, config, after, now);
    const isResumed = job.state.status === "paused" && after.status !== "paused";
    const resumed = isResumed ? now : past.at(-1)!.resumed;
    this.#past.set(job.id, [{ at: 0, config, state: after, edited: now, resumed }]);
  }

  /** Adds a job before its first ping. */
  addJob(project: number, ping: Ping, now: number, due?: number): Job {
    if (this.find(project, ping.job, ping.env))
      throw new StoreError("This project already has a job with this name.");
    const config = { ...DEFAULTS, ...ping.config };
    const state = newJob(config, now);
    return this.#createJob(project, ping, config, { ...state, due: due ?? state.due }, now);
  }

  /** Adds a website check, which runs at once. */
  addCheck(project: number, ping: Ping, site: Site, now: number, secrets?: Secrets): number {
    const { id } = this.addJob(project, ping, now, now);
    this.setSite(id, site, secrets);
    return id;
  }

  setSite(job: number, site: Site, secrets: Secrets = {}) {
    this.run("UPDATE jobs SET site = ? WHERE id = ?", JSON.stringify(site), job);
    const sql = "INSERT OR REPLACE INTO check_state (job, secrets) VALUES (?, ?)";
    this.run(sql, job, JSON.stringify(secrets));
  }

  /** Not a part of the job, so nothing that lists jobs can show them. */
  secrets(job: number): Secrets {
    const [row] = this.rows("SELECT secrets FROM check_state WHERE job = ?", job);
    return JSON.parse(String(row?.["secrets"] ?? "{}")) as Secrets;
  }

  /** When a domain name was last looked up, and when it expires if that is known. */
  domain(name: string) {
    const [row] = this.rows("SELECT asked, expires FROM domains WHERE name = ?", name);
    return row as { asked: number; expires: number | null } | undefined;
  }

  /** What a check said about certificates, of one host or all. */
  warnings(job: number, host: string | null = null) {
    const sql = "SELECT issue, expires FROM warnings WHERE job = ?1 AND (?2 IS NULL OR host = ?2)";
    return this.rows(sql, job, host) as { issue: number; expires: number }[];
  }

  closeWarnings(job: number, now: number, host: string | null = null) {
    for (const { issue } of this.warnings(job, host)) {
      if (this.issue(issue)?.status === "open") this.resolve(issue, "fixed", "Hoofbeat", now);
      this.run("DELETE FROM warnings WHERE issue = ?", issue);
    }
  }

  /** The website checks that should run now, the longest overdue first, and how many there are. */
  dueChecks(now: number): { jobs: Job[]; total: number } {
    const due = "json_extract(state, '$.due')";
    const [row] = this.rows(`SELECT count(${due}) AS n FROM jobs WHERE site IS NOT NULL`);
    const jobs = this.#jobs(`WHERE site IS NOT NULL AND ${due} <= ? ORDER BY ${due}, id`, [now]);
    return { jobs, total: Number(row?.["n"]) };
  }

  publish(job: Job, name: string | null) {
    this.run("UPDATE jobs SET public = ? WHERE id = ?", name, job.id);
  }

  /** Forgets a job. Its past runs stay in the event database. */
  remove(job: Job, now: number) {
    this.closeWarnings(job.id, now);
    // An error whose message still waits gets an alert of its own. Without any message, because the
    // environment is quiet, max() is NULL.
    const caused = "cause IN (SELECT id FROM changes WHERE job = ?)";
    this.run(
      `UPDATE issues SET told = 0 WHERE status = 'open' AND ${caused}
         AND alert IN (SELECT id FROM alerts WHERE acked IS NULL)
         AND (SELECT max(done IS NOT NULL AND error IS NULL AND narrow IS NOT 1) FROM deliveries
           WHERE alert = issues.alert AND event IN ('opened', 'updated')
             AND cause BETWEEN first AND last) = 0`,
      job.id,
    );
    this.run(`UPDATE issues SET cause = NULL WHERE ${caused}`, job.id);
    this.run("DELETE FROM changes WHERE job = ?", job.id);
    this.run("DELETE FROM jobs WHERE id = ?", job.id);
    this.#closeAlerts(now);
  }

  /** When a job was broken: pairs of times, oldest first. An open one ends at `now`. */
  outages(job: Job, now: number): [number, number][] {
    const outages: [number, number][] = [];
    let from: number | undefined;
    const changes = this.rows("SELECT time, status FROM changes WHERE job = ? ORDER BY id", job.id);
    for (const { time, status } of changes as unknown as { time: number; status: Status }[]) {
      if (isBroken(status)) from ??= time;
      else if (from !== undefined) {
        outages.push([from, time]);
        from = undefined;
      }
    }
    if (from !== undefined) outages.push([from, now]);
    return outages;
  }

  changes(limit = 100, { env, project }: Filter = {}) {
    return this.rows(
      `SELECT changes.id, jobs.name AS job, project, env, time, previous, status, reason
       FROM changes JOIN jobs ON jobs.id = job
       WHERE (?1 IS NULL OR same_env(env) = same_env(?1)) AND (?2 IS NULL OR project = ?2)
       ORDER BY changes.id DESC LIMIT ?3`,
      env ?? null,
      project ?? null,
      limit,
    );
  }

  /** Issues that are new since then, came back or were marked by somebody, latest first. */
  movedIssues(since: number, limit: number, env?: string): (Issue & { latest: number })[] {
    return this.rows(
      // One that comes back gets a new alert, or is in the one of a job that has just failed.
      `SELECT issues.*, max(issues.created, coalesce(changed, 0),
           coalesce(changes.time, opened, 0)) AS latest
       FROM issues LEFT JOIN alerts ON alerts.id = issues.alert LEFT JOIN changes ON changes.id = cause
       WHERE latest > ?1 AND part IS NULL AND (?2 IS NULL OR same_env(issues.env) = same_env(?2)) ORDER BY latest DESC LIMIT ?3`,
      since,
      env ?? null,
      limit,
    ) as unknown as (Issue & { latest: number })[];
  }

  /**
   * Records a deploy, and says what is missing from it. The same one again, such as from each of
   * several machines, changes nothing.
   */
  deploy(project: number, sent: DeployInput, now: number): string | undefined {
    const { release, service = "", commits: all } = sent;
    // Hosts write Production, and SDKs production.
    const env = sent.env.toLowerCase();
    this.#correctDeploys(now);
    let [last] = this.rows(
      // What runs there now: a deploy of everything replaces one of a service, and the other way around.
      `SELECT id, service, release, head, time, commits, base FROM deploys
       WHERE project = ?1 AND env = ?2 AND (?3 = '' OR service IN ('', ?3))
       ORDER BY time DESC, id DESC LIMIT 1`,
      project,
      env,
      service,
    );
    const head = all[0]?.id ?? release;
    const time = Math.min(sent.time ?? now, now);
    // GitHub can send one again long after, when a newer one is there.
    const [newer] = this.rows(
      `SELECT 1 FROM deploys WHERE project = ? AND env = ? AND service IN ('', ?)
         AND (time > ? OR (time = ? AND release = ?)) LIMIT 1`,
      project,
      env,
      service,
      time,
      time,
      release,
    );
    if (sent.time && newer) return "This isn't newer than the last deploy, so it isn't recorded.";
    // A release can keep its name while its code changes. When one machine only knew the name, what
    // another one adds soon after belongs to the same deploy.
    const isWide = ["", service].includes(String(last?.["service"]));
    const isSame = last?.["release"] === release && isWide;
    const lacks =
      isSame && last?.["commits"] === null && [head, release].includes(String(last["head"]));
    const same = lacks && all.length && time - Number(last?.["time"]) < EARLY_MS && last?.["id"];
    if (isSame && !same && (!all.length || last?.["head"] === head)) return;
    // After one of a single service, the others can run anything.
    if (!isWide) last = undefined;
    if (same) last = last?.["base"] ? { head: last["base"] } : undefined;
    // What the deploy before had: its head, and all that this was made from.
    const had = new Set([last?.["head"]]);
    for (const [index, { id, parents = [all[index + 1]?.id] }] of all.entries())
      if (had.has(id)) for (const parent of parents) had.add(parent);
    const fresh = all.filter(({ id }) => !had.has(id));
    // A branch that was merged can begin before the oldest that was sent.
    const listed = new Set(all.map(({ id }) => id));
    const isKnown =
      listed.has(String(last?.["head"])) &&
      fresh.every(({ parents = [] }) => parents.every((id) => had.has(id) || listed.has(id)));
    const problem =
      last && all.length && !isKnown
        ? `The commits don't all go back to the last deploy (${String(last["head"])}), so what is new isn't known.`
        : undefined;
    // The team's own servers are no secret, but an address in a message can be a person's.
    const links = this.redact({ url: sent.url, repo: sent.repo });
    const cleaned = this.#redact.clean({
      by: sent.by,
      // They are cut only afterwards: half a secret can't be recognised.
      commits: isKnown ? fresh.map(({ id, author, message }) => ({ id, author, message })) : null,
    });
    const cut = (words: string, most: number) => words.slice(0, most).toWellFormed();
    // A setting can take out whole fields, which leaves only words in their place.
    const link = (given?: string) => (given && URL.canParse(given) ? given : null);
    const [by, url, repo] = [cleaned.by ?? null, link(links.url), link(links.repo)];
    const commits = Array.isArray(cleaned.commits)
      ? cleaned.commits.map(({ id, author, message }) => ({
          id,
          author: cut(author, 50),
          message: cut(message, 100),
        }))
      : null;
    const stored = commits && JSON.stringify(commits);
    if (same) {
      this.run(
        `UPDATE deploys SET head = ?, commits = ?, by = coalesce(by, ?), url = coalesce(url, ?),
           repo = coalesce(repo, ?) WHERE id = ?`,
        head,
        stored,
        by,
        url,
        repo,
        Number(same),
      );
      return problem;
    }
    const added = this.run(
      `INSERT INTO deploys (project, env, service, release, time, by, url, repo, head, commits, base, since)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      project,
      env,
      service,
      release,
      time,
      by,
      url,
      repo,
      head,
      stored,
      last?.["head"] ?? null,
      last?.["time"] ?? null,
    );
    // A new version already runs, and can fail, before its deploy is over. A name that was used
    // long ago says nothing.
    this.run(
      `UPDATE issues SET deploy = ?1, came_in = NULL, sure = 1
       WHERE project = ?2 AND came >= ?5 AND (came_in = ?6
         OR came_in = ?3 AND (?4 = '' OR came_from IS NULL OR came_from = ?4))`,
      Number(added.lastInsertRowid),
      project,
      cameIn(env, release),
      service,
      time - EARLY_MS,
      cameIn(env, release, service),
    );
    // Beyond the most, the oldest go first, and the last one of each place only after them.
    this.run(
      `DELETE FROM deploys WHERE project = ?1 AND id NOT IN (
         SELECT id FROM (
           SELECT id, row_number() OVER (PARTITION BY env, service ORDER BY id DESC) AS n
           FROM deploys WHERE project = ?1)
         WHERE n <= ?2 ORDER BY n > 1, id DESC LIMIT ?3)`,
      project,
      MAX_IN_PLACE,
      MAX_DEPLOYS,
    );
    // As its type, the release is kept as it was sent, and is found by a search.
    const message = by ? `Deployed by ${by}` : "Deployed";
    const event = { time, kind: "deploy" as const, env: sent.env, service: sent.service, release };
    this.addEvents(project, [{ ...event, type: release, message, data: { url, commits } }]);
    return problem;
  }

  /** After a clock that was ahead, the next deploys would be older than one that is over. */
  #correctDeploys(now: number) {
    this.run("UPDATE deploys SET time = ?1 WHERE time > ?1", now);
  }

  /** Counts sessions, and keeps nothing about who it was. */
  visit(project: number, all: Visits[], now: number) {
    for (const { env: given, release, count, crashed, id } of all) {
      const env = sameEnv(given);
      // Reports of one session can come twice, or its second one first.
      const add = "INSERT OR IGNORE INTO crashes (project, env, id, time) VALUES (?, ?, ?, ?)";
      const isKnown = (key: string) => !this.run(add, project, env, key, now).changes;
      const isRepeated = crashed && id && isKnown(id);
      const hasBegun = crashed && id && count && isKnown(`${id} began`);
      // Anyone can send any number, and one beyond 2^53 couldn't be read again.
      this.run(
        `INSERT INTO visits (project, env, release, count, crashed, last) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET count = min(count + excluded.count, 1000000000000000),
           crashed = min(crashed + excluded.crashed, 1000000000000000), last = excluded.last`,
        project,
        env,
        release,
        hasBegun ? 0 : count,
        isRepeated ? 0 : crashed,
        now,
      );
    }
    this.run(
      `DELETE FROM crashes WHERE project = ?1 AND seq <= (
         SELECT seq FROM crashes WHERE project = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2)`,
      project,
      MAX_CRASHED,
    );
    const [kept] = this.rows("SELECT count(*) AS n FROM visits WHERE project = ?", project);
    if (Number(kept?.["n"]) <= MAX_VISITED) return;
    // Anyone can make releases up, so those that were deployed stay longest. It makes room for
    // some more, or each new one would do this again.
    this.run(
      `DELETE FROM visits WHERE rowid IN (
         SELECT rowid FROM visits WHERE project = ?1
         ORDER BY (env, release) IN (SELECT same_env(env), release FROM deploys WHERE project = ?1) DESC,
           last DESC LIMIT -1 OFFSET ?2)`,
      project,
      MAX_VISITED * 0.9,
    );
  }

  /** Those of the last other release in the same place that had any. */
  sessionsBefore({ project, env, service, release, id }: Deploy) {
    const [found] = this.rows(
      `SELECT deploys.release, count AS sessions, min(crashed, count) AS crashed
       FROM deploys JOIN visits ON ${SAME_PLACE}
       WHERE deploys.project = ? AND deploys.env = ? AND service = ? AND deploys.release <> ?
         AND id < ? AND count > 0
       ORDER BY id DESC LIMIT 1`,
      project,
      env,
      service,
      release,
      id,
    );
    return found as Pick<Deploy, "release" | "sessions" | "crashed"> | undefined;
  }

  /** The latest deploys, newest first. */
  deploys(limit: number, { env, project }: Filter = {}): Deploy[] {
    return this.rows(
      `SELECT deploys.*, coalesce(count, 0) AS sessions, coalesce(min(crashed, count), 0) AS crashed
       FROM deploys LEFT JOIN visits ON ${SAME_PLACE}
       WHERE (?1 IS NULL OR same_env(deploys.env) = same_env(?1)) AND (?2 IS NULL OR deploys.project = ?2)
       ORDER BY time DESC, id DESC LIMIT ?3`,
      env ?? null,
      project ?? null,
      limit,
    ).map((row) => ({
      ...(row as unknown as Deploy),
      commits: JSON.parse((row["commits"] as string | null) ?? "null") as Commit[] | null,
    }));
  }

  /** The errors that a deploy brought or brought back, at most 101, and the open ones first. For one
   * that was merged, it is the one that it is part of. */
  brought(deploy: number): Issue[] {
    const sql = `SELECT * FROM issues WHERE id IN (SELECT coalesce(part, id) FROM issues WHERE deploy = ?)
       ORDER BY status = 'open' DESC, count DESC LIMIT 101`;
    return this.rows(sql, deploy) as unknown as Issue[];
  }

  #isDeployed = (project: number, service: string) =>
    this.rows("SELECT 1 FROM deploys WHERE project = ? AND service = ? LIMIT 1", project, service)
      .length > 0;

  /**
   * The deploy that an error comes from, as it arrives: the last one of its release, or without one
   * the last before it. One of its own service or of all of them goes first. Sentry's SDKs say the
   * name of the machine as the service, so any other one with the same release will do.
   */
  #causeOf(project: number, { env = "production", release, service, time }: Event) {
    const [found] = this.rows(
      // When it was replaced is looked up only for the one that is found: a flood of errors asks often.
      `SELECT id, service, time, (SELECT min(time) FROM deploys AS other WHERE ?3 IS NOT NULL
           AND project = ?1 AND env = ?2 AND other.service IN ('', ?4, found.service)
             AND (other.time, other.id) > (found.time, found.id)
         ) AS replaced
       FROM (SELECT id, service, time FROM deploys WHERE project = ?1 AND env = ?2 AND CASE WHEN ?3 IS NULL
           THEN time <= ?5 AND service IN ('', ?4) ELSE release = ?3 END
         ORDER BY service IN ('', ?4) DESC, time <= ?5 + ?6 DESC, time DESC, id DESC LIMIT 1) AS found`,
      project,
      env.toLowerCase(),
      release ?? null,
      service ?? "",
      time,
      EARLY_MS,
    );
    return found as
      { id: number; service: string; time: number; replaced: number | null } | undefined;
  }

  /** Checks every job against the clock. */
  tick(now: number) {
    this.ticked = Date.now();
    // Kept with what it changes, as this can fail and be undone.
    const isFirst = this.meta("process") !== this.#process;
    if (isFirst) this.meta("process", this.#process);
    const alive = Number(this.meta("alive") ?? now);
    this.#alive = now;
    const outage = now - alive > OUTAGE_MS;
    if (outage) this.meta("outage", String(now));
    // The clock was ahead, and is right again.
    const isBack = now < alive;
    if (isBack) {
      this.run(
        "UPDATE meta SET value = ?1 WHERE (name IN ('outage', 'pruned') OR name LIKE 'cut %') AND CAST(value AS REAL) > ?1",
        String(now),
      );
      this.#correctDeploys(now);
      this.traces.setBack(now);
      this.#past.clear();
    }
    if (isBack || outage || now - alive >= 10_000 || now === alive) this.meta("alive", String(now));
    for (const job of this.jobs()) {
      try {
        let state = wake(job.config, job.state, now, Boolean(job.site));
        const isFar = isBack && Number(state.due) > (nextDue(job.config, now) ?? Infinity);
        // Hoofbeat starts checks itself, so a late one says nothing about the site. See health.ts.
        if (job.site) {
          if (isFar) state = { ...state, due: now };
          if (isBack && (state.calm ?? 0) > now) state = { ...state, calm: now };
          const { quiet, ...rest } = state;
          const window = maintenanceOf(job.config, now);
          const isOpen = window && window.from <= now;
          if (isOpen && quiet !== window.until) state = { ...state, quiet: window.until };
          // What it found didn't count, so it runs again when the work is done.
          if (!isOpen && quiet)
            state = {
              ...rest,
              calm: Math.min(quiet, now),
              due: rest.due && canRepeat(job.site) ? now : rest.due,
            };
        } else {
          const skip = (one: JobState) => (isFirst ? onRestart(job.config, one, alive, now) : one);
          state = outage ? onOutage(job.config, state, alive, now) : skip(state);
          // Again, as the end of a maintenance can bring another one.
          const next = skip(onTick(job.config, state, now));
          // What seems wrong is judged at the next tick, when all that waited for the start is here.
          if (!isFirst || now === alive || next.bad <= state.bad) state = next;
        }
        if (state === job.state) continue;
        this.#save(job, job.config, state, now);
        if (!isFirst && !outage && !job.site)
          this.#past.set(
            job.id,
            trim(
              [
                ...this.#pastOf(job),
                { ...this.#pastOf(job).at(-1)!, ping: undefined, at: now, state },
              ],
              now,
            ),
          );
      } catch (error) {
        // One broken job must not stop the checks of the others.
        console.error(`Can't check the job "${job.name}":`, error);
      }
    }
  }

  /** Moves committed events to DuckDB. `seq` makes a repeat after a crash harmless. */
  flush(): Promise<void> {
    this.#flushing ??= this.#flush()
      .then(
        () => (this.flushError = undefined),
        (error: unknown) => {
          this.flushError = String(error);
          console.error("Events are waiting in SQLite; DuckDB refused them:", error);
        },
      )
      .then(() => (this.#flushing = undefined));
    return this.#flushing;
  }

  /** Holds nobody up for long, as other work, or steady traffic, can take a while. */
  flushSoon(): Promise<unknown> {
    return Promise.race([this.flush(), pause(1000, undefined, { ref: false })]);
  }

  async #flush() {
    for (;;) {
      const batch: Stored[] = [];
      let size = 0;
      const sql = "SELECT seq, event FROM pending WHERE seq > ? ORDER BY seq LIMIT ?";
      for (const { seq, event } of this.#db.prepare(sql).iterate(this.#last, BATCH)) {
        let json = String(event);
        // Version 0.3 can have left larger ones here.
        if (json.length > 2 * MAX_DATA) {
          const old = JSON.parse(json) as Event & { project: number };
          json = eventJson({ ...old, data: fit(old.data) });
        }
        batch.push({ seq: Number(seq), json: `{"seq":${Number(seq)},${json.slice(1)}` });
        size += String(event).length;
        if (size > BATCH_SIZE) break;
      }
      if (!batch.length) return;
      await this.#insert(batch);
      await this.write(() => this.run("DELETE FROM pending WHERE seq <= ?", this.#last));
      // Under steady traffic, there would always be more.
      if (this.#waiting) return;
    }
  }

  /** Deletes what is older than `days`. What is still broken or unanswered stays. */
  prune(days: number, now: number) {
    return this.#freeing(() => this.#prune(days, now));
  }

  /** Nothing is deleted early meanwhile, as this may make enough room. */
  async #freeing(work: () => Promise<void>) {
    this.#removing++;
    await work().finally(() => this.#removing--);
  }

  async #prune(days: number, now: number) {
    const before = now - days * 86_400_000;
    const history = now - Math.max(days, STATUS_DAYS) * 86_400_000;
    await this.write(() => {
      const old = "(SELECT id FROM alerts WHERE closed < ?)";
      this.run(`DELETE FROM deliveries WHERE alert IN ${old}`, before);
      this.run(`DELETE FROM threads WHERE alert IN ${old}`, before);
      this.run(`UPDATE changes SET alert = NULL WHERE alert IN ${old}`, before);
      this.run(`UPDATE issues SET alert = NULL, cause = NULL WHERE alert IN ${old}`, before);
      this.run("DELETE FROM alerts WHERE closed < ?", before);
      const over = "DELETE FROM sessions WHERE created <= ? OR used <= ?";
      this.run(over, now - SESSION.most, now - SESSION.idle);
      // The last one of each place can still run, and says what the next one changes. After a year,
      // it is more likely from a preview that is gone.
      this.run(
        `DELETE FROM deploys WHERE time < ?1 AND (time < ?2 OR id NOT IN (
           SELECT max(id) FROM deploys GROUP BY project, env, service))`,
        before,
        now - 366 * 86_400_000,
      );
      this.run("DELETE FROM visits WHERE last < ?", before);
      this.run("DELETE FROM crashes WHERE time < ?", before);
      // Those a day older than the last one of the project, as after an outage all are only late.
      // If one comes again, it isn't new: "" keeps the last start of what is gone.
      this.run(
        `INSERT OR REPLACE INTO streams
           SELECT project, '', newest, max(min(start, (hour + 1) * 3600000)), 0, '[]'
           FROM (SELECT *, max(hour) OVER (PARTITION BY project) AS newest FROM streams)
           WHERE hour < newest - 24 OR id = '' GROUP BY project`,
      );
      this.run(
        `DELETE FROM streams WHERE
           hour < (SELECT max(hour) FROM streams AS other WHERE project = streams.project) - 24`,
      );
      this.maps.prune(before);
      this.meta("pruned", String(Math.max(before, Number(this.meta("pruned") ?? 0))));
      this.run("DELETE FROM activity WHERE time < ?", before);
      this.run("DELETE FROM incidents WHERE resolved < ?", history);
      // An ignored issue is kept, or it would come back as a new one. So is one that was split, or
      // its messages would be one again.
      this.run(
        `DELETE FROM issues WHERE last < ? AND status <> 'ignored' AND part IS NULL
           AND id NOT IN (SELECT coalesce(part, id) FROM issues WHERE split = 1)`,
        before,
      );
      this.#closeAlerts(now);
      // The last change before that day says how the job was when the history starts.
      const cuts = "SELECT job, max(id) AS cut FROM changes WHERE time < ? GROUP BY job";
      for (const { job, cut } of this.rows(cuts, history))
        this.run(
          "DELETE FROM changes WHERE job = ? AND id < ? AND grouped = 1 AND alert IS NULL",
          job as number,
          cut as number,
        );
    });
    await this.traces.prune(before);
    // Not while events are being moved: an event that is in both places must stay in both.
    await this.flush();
    await this.#removeInSteps(() => `time < epoch_ms(${before}::BIGINT)`);
    await this.#dropOrphans();
    await this.#alone(async () => {
      // Makes the space free for new events. The file itself doesn't shrink.
      await this.#duck.run("CHECKPOINT");
    });
  }

  /**
   * Deletes events early when they take more than `most` bytes, or a quarter of the disk: the oldest
   * of the project that holds the most text, before compression, so that a flood never empties a
   * small one. Traces go before anything else, until they are 1% of the text: a few that keep coming
   * must not save a flood of errors. What else is on the disk doesn't matter, or a backup would cost
   * events.
   */
  async makeRoom(now: number, most?: number): Promise<void> {
    const { blocks, bsize } = statfsSync(this.folder);
    const limit = most ?? (blocks * bsize) / 4;
    if (!limit) return; // Some file systems don't say how large they are.
    this.#cleaning = this.#apart(async (own) => {
      if ((await this.#used(own)) <= limit || !(await this.#measure(own))) return;
      await this.#alone(async () => {
        if (!this.#removing) await this.#shrink(own, limit, now);
      });
    });
    await this.#cleaning.then(
      () => (this.roomError = undefined),
      (error: unknown) => {
        this.roomError = String(error);
        throw error;
      },
    );
  }

  async #used(own: DuckDBConnection): Promise<number> {
    const sql = "SELECT used_blocks * block_size AS n FROM pragma_database_size()";
    return Number((await own.runAndReadAll(sql)).getRowObjectsJson()[0]?.["n"]);
  }

  async #shrink(own: DuckDBConnection, limit: number, now: number) {
    // A search may have kept what was deleted a minute ago, or something else has deleted more.
    const over = async () => {
      await own.run("CHECKPOINT");
      const all = await this.#used(own);
      return all > limit ? all : 0;
    };
    // Once a disk is full, this stops DuckDB until there is room again. So it has to come before.
    const all = await over();
    if (!all) return;
    // A search that is still running can keep all that the last round deleted. Then wait a little.
    if (all >= this.#held.size && Date.now() - this.#held.at < 60_000) return;
    const one = async (sql: string) =>
      Object.values((await own.runAndReadAll(sql)).getRowObjectsJson()[0] ?? {}).map(Number);
    const [count = 1] = await one("SELECT count(*)::DOUBLE FROM events");
    const sizes = "sum(bytes)::DOUBLE AS size";
    const isTrace = "coalesce(kind = 'trace', false)";
    // The traces of all projects are one, or each would need a round of its own.
    const [project = 0, size = 0, total = 0] = await one(
      `SELECT * FROM (
         SELECT if(${isTrace}, -1, project) AS project, ${sizes}, (sum(size) OVER ())::DOUBLE AS total
         FROM events GROUP BY ALL)
       ORDER BY project = -1 AND size > total / 100 DESC, size DESC LIMIT 1`,
    );
    const isProject = project !== -1;
    const whose = isProject ? `project = ${project} AND NOT ${isTrace}` : isTrace;
    // Of the project with the most text, the oldest go. At most half of it, as another one may hold
    // the most after that, and 1 GB. It goes on 10 seconds later. A flood of several megabytes a
    // second can be faster than that.
    const most = Math.min(size / 2, total * (1 - (0.9 * limit) / all), 1e9);
    const [last = 0] = await one(
      `SELECT last FROM (
         SELECT last, sum(size) OVER (ORDER BY last) AS until FROM (
           SELECT max(seq)::DOUBLE AS last, ${sizes} FROM events WHERE ${whose}
           GROUP BY seq // ${Math.max(50, Math.ceil(count / 1e6))}))
       WHERE until >= ${most}::DOUBLE ORDER BY last LIMIT 1`,
    );
    if (!project) return;
    const which = `${whose} AND seq <= ${last}`;
    const [until = 0] = await one(`SELECT epoch_ms(max(time))::DOUBLE FROM events WHERE ${which}`);
    // The clock may have been ahead.
    const cut = Math.min(Date.now(), Math.max(this.cutUntil(project), until));
    // A full disk can refuse this, and then the deletion is needed most.
    await this.write(() => {
      if (isProject) this.meta(`cut ${project}`, String(cut));
      this.#tellFull(now);
    }).catch((error: unknown) =>
      console.error("Nobody can be told that events are deleted early:", error),
    );
    await this.#remove(own, which);
    await own.run("CHECKPOINT");
    const left = await this.#used(own);
    this.#held = { size: left < all ? Infinity : left, at: Date.now() };
  }

  async #remove(own: DuckDBConnection, where: string, values: string[] = []) {
    for (let seq: number | undefined = 0; seq !== undefined;)
      seq = await this.#removeNext(own, seq, where, values);
  }

  /** The first event at `from` or later without a size, as version 0.3 stored them. */
  async #unsized(own: DuckDBConnection, from = 0): Promise<number | undefined> {
    const sql = `SELECT min(seq)::DOUBLE AS seq FROM events WHERE bytes IS NULL AND seq >= ${from}`;
    const [row] = (await own.runAndReadAll(sql)).getRowObjectsJson();
    return typeof row?.["seq"] === "number" ? row["seq"] : undefined;
  }

  /**
   * Notes the size of events of version 0.3, once. Those could be up to 1 MB, and DuckDB takes 2,048
   * into its memory at once. It fails when that isn't enough, and then they can't be emptied either.
   */
  async #measure(own: DuckDBConnection): Promise<boolean> {
    let next = await this.#unsized(own);
    if (next === undefined) return true;
    // Others can also have taken the memory for a moment.
    const failed = () => {
      if (this.#tries < 3) return false;
      throw new Error("The events of version 0.3 are too large to be deleted early.");
    };
    if (performance.now() - this.#triedAt < (this.#tries > 2 ? 600_000 : 5000)) return failed();
    try {
      for (; next !== undefined; next = await this.#unsized(own, next + 200_000)) {
        const these = `bytes IS NULL AND seq >= ${next} AND seq < ${next + 200_000}`;
        if (this.isClosing) throw new Error("Hoofbeat is stopping.");
        await this.#alone(async () => {
          await own.run(`UPDATE events SET bytes = ${SIZE} WHERE ${these}`);
        });
      }
      return true;
    } catch (error) {
      if (!String(error).includes("Out of Memory")) throw error;
      this.#tries++;
      this.#triedAt = performance.now();
      return failed();
    }
  }

  /** Deletes some that start at `seq` or later. Returns where to go on. */
  async #removeNext(own: DuckDBConnection, seq: number, where: string, values: string[] = []) {
    if (this.isClosing) throw new Error("Hoofbeat is stopping.");
    const sql = `SELECT min(seq)::DOUBLE AS seq FROM events WHERE ${where} AND seq >= ${seq}`;
    const [next] = (await own.runAndReadAll(sql, values)).getRowObjectsJson();
    if (typeof next?.["seq"] !== "number") return undefined;
    // Millions of rows at once might not fit in the memory. Their texts hardly need any: 2.3 GB
    // in one go took 85 MB.
    const from = next["seq"];
    const these = `${where} AND seq >= ${from} AND seq < ${from + 200_000}`;
    // DuckDB keeps the space of deleted rows until most of those around them are deleted too, but
    // not that of what they held before.
    const canEmpty = (await this.#unsized(own)) === undefined;
    await own.run("BEGIN");
    const texts = TEXTS.filter((name) => name !== "env"); // `where` can ask for it.
    const empty = texts.map((name) => `${name} = NULL`).join(", ");
    if (canEmpty) await own.run(`UPDATE events SET ${empty} WHERE ${these}`, values);
    await own.run(`DELETE FROM events WHERE ${these}`, values);
    await own.run("COMMIT");
    return from + 200_000;
  }

  /** As an error of the first project, once a day, so that it reaches the alert channels. */
  #tellFull(now: number) {
    const [project] = this.projects();
    const message =
      "Events take more of Hoofbeat's disk than they may, so the oldest are deleted early. Give it a bigger disk, send less, or set HOOFBEAT_MAX_GB.";
    if (project) this.tellOnce(project.id, "full", message, now);
  }

  /** Warns with an error of Hoofbeat's own, once a day for each project. */
  tellOnce(
    project: number,
    what: "full" | "endpoints" | "pages" | "labels" | "metrics" | "streams",
    message: string,
    now: number,
  ) {
    const told = what === "full" ? "told full" : `told ${what} ${project}`;
    if (Math.abs(now - Number(this.meta(told) ?? 0)) < 86_400_000) return;
    // Nobody else can know it, and send an error that this one would be counted under.
    const print = this.secret(what === "full" ? "disk" : what);
    const data = { format: "check", fingerprint: [print] };
    const event = { time: now, kind: "error" as const, service: "hoofbeat", level: "warning" };
    const [issue] = this.addEvents(project, [{ ...event, message, data }], { isOwn: true });
    // One that was marked as fixed a moment ago stays so for an hour. Then this is tried again.
    const isFixed = this.issue(issue ?? 0)?.status === "fixed";
    this.meta(told, String(isFixed ? now - 23 * 3_600_000 : now));
  }

  /** One event that DuckDB refuses must not hold up the rest, so a refused batch is split. */
  async #insert(events: Stored[]): Promise<void> {
    const names = Object.keys(COLUMNS);
    const values = names.map((name) => (name === "time" ? "epoch_ms(r.time)" : `r."${name}"`));
    const insert = (rows: string[]) =>
      this.#duck.run(
        `INSERT INTO events (${names.join(", ")}, bytes) SELECT ${values.join(", ")}, ${SIZE}
         FROM (SELECT unnest(from_json($1::JSON, '[${JSON.stringify(COLUMNS)}]'), recursive := true)) AS r`,
        [`[${rows.join(",")}]`],
      );
    try {
      await insert(events.map(({ json }) => json));
    } catch (error) {
      const half = events.length >> 1;
      if (half) {
        await this.#insert(events.slice(0, half));
        return this.#insert(events.slice(half));
      }
      // If this fails too, DuckDB itself is the problem: keep everything and try again later.
      const [only] = events;
      if (!only) return;
      const { kind, project } = JSON.parse(only.json) as { kind: string; project: number };
      const data = { refused: String(error), event: only.json };
      const row = { seq: only.seq, kind, project, time: Date.now(), data };
      await insert([JSON.stringify(row)]);
    }
    this.#last = events.at(-1)?.seq ?? this.#last;
  }

  async query(sql: string, values: (string | number)[] = []) {
    const read = async () => (await this.#duck.runAndReadAll(sql, values)).getRowObjectsJson();
    try {
      return await read();
    } catch (error) {
      if (!String(error).includes("Out of Memory")) throw error;
      // A search can take all of it for a moment. Once more in its line, so that none runs then.
      const again = this.#turn.then(read);
      this.#turn = again.catch(() => undefined);
      return again;
    }
  }

  /** Copies everything to `target`, in place of what is there, while Hoofbeat keeps working. */
  async backup(target: string): Promise<void> {
    // Alone, so no event can be in neither copy.
    return this.#alone(() => this.#copy(target).finally(() => remove(`${target}.part`)));
  }

  async #copy(target: string) {
    const part = `${target}.part`;
    const files = readdirSync(this.folder).map((file) => statSync(join(this.folder, file)).size);
    const disk = statfsSync(this.folder);
    // A backup must never fill the disk, or new events would be refused.
    if (files.reduce((sum, size) => sum + size, MIN_FREE) > disk.bavail * disk.bsize)
      throw new StoreError("There isn't enough free space for a backup next to the data.");
    mkdirSync(part, { recursive: true, mode: 0o700 });
    // All pages in one step, on a connection of its own: one moment in time, and nobody waits.
    const state = new DatabaseSync(join(this.folder, "state.db"), { readOnly: true });
    try {
      await backup(state, join(part, "state.db"), { rate: 2 ** 31 - 1 });
    } finally {
      state.close();
    }
    const duck = await this.#instance.connect();
    try {
      await duck.run(`ATTACH '${join(part, "events.duckdb").replaceAll("'", "''")}' AS saved`);
      const copied = duck.run("COPY FROM DATABASE events TO saved");
      await copied.finally(() => duck.run("DETACH saved"));
    } finally {
      duck.closeSync();
    }
    remove(target);
    renameSync(part, target);
  }

  pending(): number {
    return Number(this.rows("SELECT count(*) AS n FROM pending")[0]?.["n"]);
  }

  /** Long deletions end at their next step, and go on after the start. */
  stop() {
    this.isClosing = true;
  }

  async close() {
    if (this.#alive)
      await this.write(() => this.meta("alive", String(this.#alive))).catch(() => undefined);
    const empty = async () => {
      while (this.#queue.length) await this.write(() => undefined).catch(() => undefined);
    };
    this.stop();
    // Again and again, as it does nothing between two queries.
    const stop = setInterval(() => {
      for (const own of this.#cleaners) own.interrupt();
    }, 20);
    await this.#cleaning?.catch(() => undefined);
    await this.#line;
    clearInterval(stop);
    await this.#turn;
    await empty();
    await this.flush();
    await empty(); // What came in meanwhile.
    this.#reader.closeSync();
    this.#duck.closeSync();
    this.#instance.closeSync();
    this.#db.close();
  }

  run(sql: string, ...values: SQLInputValue[]) {
    return this.#statement(sql).run(...values);
  }

  rows(sql: string, ...values: SQLInputValue[]) {
    return this.#statement(sql).all(...values);
  }

  /** Preparing a statement takes longer than running it. */
  #statement(sql: string): StatementSync {
    const found = this.#statements.get(sql) ?? this.#db.prepare(sql);
    this.#statements.set(sql, found);
    return found;
  }

  #jobs(where: string, values: SQLInputValue[]): Job[] {
    return this.rows(`SELECT * FROM jobs ${where}`, ...values).map((row) => ({
      ...(row as unknown as Job),
      config: JSON.parse(String(row["config"])),
      state: JSON.parse(String(row["state"])),
      site: JSON.parse(String(row["site"])),
      source: JSON.parse(String(row["source"])),
    }));
  }

  #createJob(project: number, ping: Ping, config: JobConfig, state: JobState, now: number): Job {
    // Only counted, as somebody can send a hundred new names at once.
    const [used] = this.rows(
      `SELECT count(*) AS jobs, count(DISTINCT env) AS envs, max(env = ?2) AS known
       FROM jobs WHERE project = ?1`,
      project,
      ping.env,
    );
    if (Number(used?.["jobs"]) >= MAX_JOBS)
      throw new StoreError(`This project already has ${MAX_JOBS} jobs. Is an ID in the job name?`);
    if (Number(used?.["envs"]) >= MAX_ENVS && !used?.["known"])
      throw new StoreError(`This project already has ${MAX_ENVS} environments.`);
    const { lastInsertRowid } = this.run(
      "INSERT INTO jobs (project, name, env, config, state, created) VALUES (?, ?, ?, ?, ?, ?)",
      project,
      ping.job,
      ping.env,
      JSON.stringify(config),
      JSON.stringify(state),
      now,
    );
    const id = Number(lastInsertRowid);
    const { job: name, env } = ping;
    const none = { public: null, site: null, source: null };
    return { id, project, name, env, config, state, created: now, ...none };
  }

  #save(job: Job, config: JobConfig, state: JobState, now: number) {
    this.run(
      "UPDATE jobs SET config = ?, state = ? WHERE id = ?",
      JSON.stringify(config),
      JSON.stringify(state),
      job.id,
    );
    const { status: previous } = job.state;
    if (previous === state.status || (previous === "new" && !isBroken(state.status))) return;
    this.run(
      // One that was failing and is late now broke before, and was noticed then.
      `INSERT INTO changes (job, time, previous, status, reason, broke, noticed)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, coalesce(iif(?7,
         (SELECT coalesce(noticed, time) FROM changes WHERE job = ?1 ORDER BY id DESC LIMIT 1), NULL), ?2))`,
      job.id,
      now,
      previous,
      state.status,
      state.reason,
      isBroken(state.status) ? (state.broke ?? now) : null,
      isBroken(previous) ? 1 : 0,
    );
  }
}
