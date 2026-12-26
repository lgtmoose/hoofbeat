// The rule engine: "expected X, got Y". Pure functions, so every rule is a plain unit test.
// Times are epoch milliseconds from the server's clock; a client's clock is never used.
import { Cron } from "croner";

export interface JobConfig {
  /** A cron expression, or "every 5 minutes". Without one, only failures and overruns count. */
  schedule?: string | undefined;
  timezone: string;
  /** Seconds a run may start late. */
  grace: number;
  /** Seconds a run may take. */
  limit: number;
  /** Bad results in a row before the job counts as broken. */
  failures: number;
  /** Good results in a row before it counts as recovered. */
  recoveries: number;
  /** What the numbers of a finished run must be: "rows > 0, queue < 500". */
  rules?: string | undefined;
  /** When nothing that goes wrong counts: "0 2 * * 0 for 2 hours; 2026-01-31T22:00 for 90 minutes". */
  maintenance?: string | undefined;
}

export type Status = "new" | "ok" | "late" | "failing" | "paused";
export type PingState = "run" | "ok" | "fail" | "log";

interface OpenRun {
  id: string;
  at: number;
  /** Hoofbeat was down during this run, so its finish may have been lost. Or it started during a
   * maintenance, which may have stopped it. */
  unsure?: true;
}

export interface Recent {
  time: number;
  /** It finished, and broke no rule. */
  ok: boolean;
  seconds: number | null;
}
/** How many finished runs a job remembers. */
export const RECENT = 24;

export interface JobState {
  status: Status;
  reason: string;
  since: number;
  /** When the next run should start. */
  due: number | null;
  bad: number;
  /** When the first of the bad runs went wrong, which can be long before it was noticed. */
  broke?: number;
  good: number;
  runs: OpenRun[];
  /** The latest runs that finished, newest first, for lists of jobs. */
  last?: Recent[];
  /** How the last run with an ID ended, so a ping that was sent twice counts once. */
  done?: { id: string; state: PingState; at: number };
  lastPing: number | null;
  /** When a paused job would be due without the pause. */
  planned?: number | null;
  lastGood: number | null;
  /** When a paused job resumes by itself. */
  until?: number;
  /** When a ping last said that a run started. */
  met?: number;
  /** The end of the maintenance after which the interval began again. The next ping clears it. */
  moved?: number;
  /** When a run was due that was missed just before a maintenance. It is told after it. */
  owed?: number;
  /** The numbers with a rule that a finished run has sent. Only those are missed. */
  sent?: string[];
}

export const DEFAULTS: JobConfig = {
  timezone: "UTC",
  grace: 300,
  limit: 86_400,
  failures: 1,
  recoveries: 1,
};

/** A longer gap in Hoofbeat's own clock is an outage: pings sent during it may be lost. */
export const OUTAGE_MS = 60_000;
const MAX_OPEN_RUNS = 100;
/** A ping of a run that ended this recently was sent twice, or arrived late. */
const REPEAT_MS = 30_000;
const UNITS = { second: 1, minute: 60, hour: 3600, day: 86_400, week: 604_800 };

/** The most numbers that a run may have, and the most rules of a job. */
export const MAX_NUMBERS = 30;
const MAX_RULES = 20;
export const MAX_RULE_TEXT = 2000;
/** The most broken rules that a reason names. */
const MAX_BROKEN = 5;
/** What Hoofbeat itself stores next to the numbers of a run. */
const TAKEN = ["run", "seconds", "broke"];
export const isNumberName = (name: string) =>
  /^[\p{L}\p{N}_.-]{1,50}$/u.test(name) && !TAKEN.includes(name);

export interface Rule {
  name: string;
  is: string;
  limit: number;
}

/** Throws when one of the rules can't be read. */
export function parseRules(text = ""): Rule[] {
  const given = text.split(/[,\n]/).flatMap((part) => part.trim() || []);
  if (given.length > MAX_RULES || text.length > MAX_RULE_TEXT)
    throw new Error(`a job can have ${MAX_RULES} rules, in ${MAX_RULE_TEXT} characters`);
  return given.map((part) => {
    const [, name = "", is = "", limit = "none"] =
      /^([^\s<>=]+)\s*([<>]=?|=)\s*([-+.\de]+)$/i.exec(part) ?? [];
    if (TAKEN.includes(name))
      throw new Error(
        `no number can be called "${name}". The seconds that a run took are "duration"`,
      );
    if (!isNumberName(name) || !Number.isFinite(Number(limit)))
      throw new Error(
        `"${part.slice(0, 60)}" is not a rule. Write a name, one of > >= < <= =, and a number, with a comma between two rules: "rows > 0, queue < 500"`,
      );
    return { name, is, limit: Number(limit) };
  });
}

/** `is` can be both, as in >=. */
const holds = (value: number, { is, limit }: Rule) =>
  (is.includes(">") && value > limit) ||
  (is.includes("<") && value < limit) ||
  (is.includes("=") && value === limit);

/** What is wrong with the numbers of a finished run, in words for people. */
export function broken(config: JobConfig, state: JobState, ping: PingInput): string | undefined {
  if (ping.state !== "ok") return undefined;
  const all = parseRules(config.rules).flatMap((rule) => {
    const { name, is, limit } = rule;
    const isTime = name === "duration";
    const value = isTime ? ping.duration : numberOf(ping, name);
    // Hoofbeat measures the duration itself, so only a start that got lost can leave it out.
    if (value === undefined && (isTime || !state.sent?.includes(name))) return [];
    if (value !== undefined && holds(value, rule)) return [];
    const found = value === undefined ? "wasn't sent" : `is ${value}${isTime ? " seconds" : ""}`;
    return `${name} ${found} and must be ${is} ${limit}`;
  });
  const more = all.length > MAX_BROKEN ? `, and ${all.length - MAX_BROKEN} more` : "";
  return all.slice(0, MAX_BROKEN).join(", ") + more || undefined;
}

const numberOf = ({ metrics = {} }: PingInput, name: string) =>
  Object.hasOwn(metrics, name) ? metrics[name] : undefined;

export function intervalSeconds(schedule: string): number | undefined {
  const match = /^every (\d+) (second|minute|hour|day|week)s?$/.exec(schedule.trim());
  return match ? Number(match[1]) * UNITS[match[2] as keyof typeof UNITS] || undefined : undefined;
}

/** The first scheduled start after `from`. Throws when the schedule or timezone is invalid. */
export function nextDue(config: JobConfig, from: number): number | null {
  if (!config.schedule) return null;
  const seconds = intervalSeconds(config.schedule);
  if (seconds) return from + seconds * 1000;
  const cron = new Cron(config.schedule, { timezone: config.timezone, paused: true });
  return cron.nextRun(new Date(from))?.getTime() ?? null;
}

/** A run that starts just before its slot (clock skew) counts for that slot, not the one before. */
function dueAfterPing(config: JobConfig, now: number): number | null {
  const due = nextDue(config, now);
  if (due === null || intervalSeconds(config.schedule ?? "")) return due;
  const following = nextDue(config, due);
  if (following === null) return due;
  return due - now <= Math.min(60_000, (following - due) / 10) ? following : due;
}

export function newJob(config: JobConfig, now: number): JobState {
  return {
    status: "new",
    reason: "Waiting for the first finished run.",
    since: now,
    due: nextDue(config, now),
    bad: 0,
    good: 0,
    runs: [],
    lastPing: null,
    lastGood: null,
  };
}

const plannedOf = ({ due, planned = null }: JobState) => due ?? planned;

/** Stops the checks, and closes the job's open alert. Runs stay open, or their end looks like a start. */
export function pause(
  config: JobConfig,
  { until: _, ...state }: JobState,
  by: string,
  now: number,
  until?: number,
): JobState {
  const end = until ? ` until ${clock(config, until).slice(3)}` : "";
  const reason = `Paused by ${by}${end}.`;
  const planned = plannedOf(state);
  const paused = { ...state, status: "paused" as const, reason, since: now, due: null, planned };
  return until ? { ...paused, until } : paused;
}

/**
 * Starts again as a new job that keeps its history: what the pings said is still true. `atOnce` is
 * for what Hoofbeat runs itself.
 */
export function resume(
  config: JobConfig,
  { until, planned, moved, owed: _, broke: __, ...state }: JobState,
  now: number,
  atOnce = false,
): JobState {
  // Also when the end is noticed later.
  const end = until && until <= now ? until : now;
  const { status, reason, since, bad, good } = newJob(config, now);
  // What was due during the pause may have been stopped on purpose. What is due later stays, or a job
  // with an interval that is paused often would never be late.
  const isInterval = intervalSeconds(config.schedule ?? "");
  const next = nextDue(config, isInterval ? end : end - 1); // A slot at the very end counts.
  const stays = planned && planned >= end;
  let resumed: JobState = {
    ...state,
    due: stays ? planned : next,
    ...(stays && moved && { moved }),
  };
  // An interval began when the job was heard last, maybe during the pause.
  const heard = Math.max(state.since, Number(planned) - (isInterval ?? 0) * 1000);
  if (stays) for (const work of worksOf(config, heard, end)) resumed = skip(config, resumed, work);
  // Nobody watched the open runs, so one that never finishes says nothing.
  const runs = state.runs.map((run) => ({ ...run, unsure: true as const }));
  const due = atOnce ? now : resumed.due;
  return { ...resumed, status, reason, since, bad, good, runs, due };
}

/** Resumes a job whose pause is over. */
export const wake = (config: JobConfig, state: JobState, now: number, atOnce = false): JobState =>
  state.status === "paused" && state.until && state.until <= now
    ? resume(config, state, now, atOnce)
    : state;

/** A planned maintenance. */
export interface Window {
  from: number;
  until: number;
}

const MAX_WINDOW = 7 * 86_400_000;

/** The windows that are open or come next, one for each part of the setting. Throws when it can't be read. */
export function windowsOf({ maintenance = "", timezone }: JobConfig, now: number): Window[] {
  const parts = maintenance.split(/[;\n]/).flatMap((part) => part.trim() || []);
  return parts.flatMap((part) => {
    const [, start = "", count, unit = ""] =
      /^(\d{4}-\d\d-\d\dT\d\d:\d\d|(?:[^\s:]+\s+){4}[^\s:]+) for (\d+) (minute|hour)s?$/.exec(
        part,
      ) ?? [];
    const length = Number(count) * UNITS[unit as "hour"] * 1000;
    const isRight = length > 0 && length <= MAX_WINDOW;
    const from = isRight
      ? new Cron(start, { timezone, paused: true }).nextRun(new Date(now - length))?.getTime()
      : undefined;
    if (from) return { from, until: from + length };
    // One that happens once may be over.
    if (isRight && start.includes(":")) return [];
    throw new Error(
      `"${part.slice(0, 60)}" is not a time for maintenance. Write when it starts and how long it takes, a week at most, with a semicolon between two: "0 2 * * 0 for 2 hours; 2026-01-31T22:00 for 90 minutes"`,
    );
  });
}

/** Asked every second for every job, and working it out takes long. */
const windows = new Map<string, Window & { at: number }>();

/** The window that is open, or else the next one. */
export function maintenanceOf(config: JobConfig, now: number): Window | undefined {
  if (!config.maintenance) return undefined;
  const key = `${config.timezone} ${config.maintenance}`;
  let next = windows.get(key);
  if (!next || now < next.at || now >= next.from) {
    const all = windowsOf(config, now).toSorted((a, b) => a.from - b.from);
    const open = all.filter(({ from }) => from <= now).toSorted((a, b) => b.until - a.until);
    next = { ...(open[0] ?? all[0] ?? { from: Infinity, until: Infinity }), at: now };
    if (windows.size > 1000) windows.clear();
    windows.set(key, next);
  }
  return next.from < Infinity ? next : undefined;
}

/** Nothing that goes wrong at such a time counts. */
export function isQuiet(config: JobConfig, at: number): boolean {
  const window = maintenanceOf(config, at);
  return window !== undefined && window.from <= at;
}

/** What would be due during a maintenance that has begun is due after it. */
function dueAfterWork(config: JobConfig, due: number | null, now: number): number | null {
  const isInterval = intervalSeconds(config.schedule ?? "");
  let window = due === null ? undefined : maintenanceOf(config, due);
  // Another may follow directly.
  while (due !== null && window && window.from <= Math.min(due, now)) {
    due = isInterval ? window.until : nextDue(config, window.until - 1);
    window = due === null ? undefined : maintenanceOf(config, due);
  }
  return due;
}

/** Moves it at once, so an outage or another setting finds it there. An interval begins again
 * after the first maintenance since the last ping. After each, a dead job would never be late. */
function skip(config: JobConfig, state: JobState, { from, until }: Window): JobState {
  if (state.due === null) return state;
  const interval = intervalSeconds(config.schedule ?? "");
  // This one was missed before the work began. The minute is for clocks and slow starts.
  const isMissed = state.due < from - (interval ? 60_000 : 0) && !isQuiet(config, state.due);
  const next = isMissed ? (nextDue(config, state.due) ?? from) : state.due;
  let due = dueAfterWork(config, Math.max(next, from), from);
  if (state.due >= until) due = state.due;
  let { moved } = state;
  if (interval ? from <= (moved ?? from) : due !== state.due) moved = until;
  if (interval && moved === until) due = Math.max(due ?? 0, until + interval * 1000);
  if (due === state.due && moved === state.moved) return state;
  const owed = isMissed && { owed: state.owed ?? state.due };
  return { ...state, due, ...(moved && { moved }), ...owed };
}

/** Each maintenance between two times. So many that this isn't all of them says enough. */
function worksOf(config: JobConfig, from: number, to: number): Window[] {
  const found: Window[] = [];
  let next = maintenanceOf(config, from);
  for (; next && next.from < to && found.length < 1000; next = maintenanceOf(config, next.until))
    found.push(next);
  return found;
}

/** Expects the next run as if the job were heard from now. */
export function restart(config: JobConfig, before: JobState, now: number): JobState {
  // The last run may have started just before its slot.
  const met = dueAfterPing(config, Math.min(before.met ?? now, now));
  const due = nextDue(config, now) && Math.max(Number(nextDue(config, now)), Number(met));
  const state = before.status === "paused" ? { ...before, planned: due } : { ...before, due };
  delete state.moved;
  // The clock may have been ahead.
  if (Number(state.owed) > now) delete state.owed;
  return state;
}

/** Nobody can say why such a run didn't finish. */
const isExcused = (config: JobConfig, run: OpenRun) => run.unsure || isQuiet(config, run.at);

export const isBroken = (status: Status) => status === "late" || status === "failing";

function bad(
  config: JobConfig,
  state: JobState,
  status: Status,
  reason: string,
  now: number,
  at = now,
) {
  if (isQuiet(config, now)) return state;
  // A run that hangs can be noticed after a later one that didn't start.
  const known = (state.bad && state.broke) || (isBroken(state.status) ? state.since : at);
  const broke = Math.min(known, at);
  const next = { ...state, bad: state.bad + 1, good: 0, broke };
  if (next.bad < config.failures && !isBroken(state.status)) return next;
  if (state.lastGood) reason += ` Last good run: ${clock(config, state.lastGood).slice(3)}.`;
  return { ...next, status, reason, since: state.status === status ? state.since : now };
}

function good(config: JobConfig, state: JobState, now: number): JobState {
  const next = { ...state, good: state.good + 1, lastGood: now };
  if (!isBroken(state.status))
    return {
      ...next,
      bad: 0,
      status: "ok",
      reason: "The last run finished.",
      since: state.status === "ok" ? state.since : now,
    };
  if (next.good < config.recoveries) return next;
  const reason = `Recovered after ${duration((now - state.since) / 1000)}.`;
  return { ...next, bad: 0, status: "ok", reason, since: now };
}

export interface PingInput {
  state: PingState;
  run?: string;
  message?: string;
  /** The whole reason of a failure, in words for people. */
  why?: string;
  /** Seconds that the run took. */
  duration?: number;
  /** Hoofbeat itself sends this, as the result of a website check. */
  isCheck?: true;
  /** It may run once more when a maintenance ends. An order must not be placed twice. */
  isRepeatable?: boolean;
  /** It ran during a maintenance that has ended early, so how it went doesn't count. */
  isExcused?: boolean;
  /** The other numbers that the job sent. */
  metrics?: Record<string, number>;
}

/** The open run that a ping finishes. A finish with no run ID belongs to the latest one. */
export const matchRun = (state: JobState, run: string | undefined) =>
  run === undefined ? state.runs.at(-1) : state.runs.find((open) => open.id === run);

export function onPing(config: JobConfig, sent: JobState, ping: PingInput, now: number): JobState {
  const before = wake(config, sent, now);
  if (before.status === "paused") {
    // The history is kept up to date for resume(), and nothing is judged.
    const { status, reason, since } = before;
    const running = { ...before, status: "ok" as const, due: plannedOf(before) };
    const { due: planned, ...next } = onPing(config, running, ping, now);
    return { ...next, status, reason, since, due: null, planned };
  }
  let state: JobState = { ...before, lastPing: now };
  const open = matchRun(before, ping.run);
  // The same ID may also be a second run: a script can use the date.
  const { done } = before;
  const repeated =
    ping.run !== undefined &&
    ping.run === done?.id &&
    now - done.at < REPEAT_MS &&
    (ping.state === "run" || (!open && ping.state === done.state));
  if (ping.state === "log" || repeated) return state;
  // An interval counts from the last sign of life. A cron slot is only met by a start.
  const startsSlot = ping.state === "run" || !open || intervalSeconds(config.schedule ?? "");
  if (startsSlot) {
    state = { ...state, due: dueAfterPing(config, now), met: now };
    delete state.moved;
    delete state.owed;
    // One each night may always be during the work, and would never tell anything.
    const window = ping.isRepeatable && maintenanceOf(config, now);
    if (window && window.from <= now && state.due) state.due = Math.min(state.due, window.until);
  }

  if (ping.state === "run") {
    const id = ping.run ?? "";
    const same = before.runs.find((run) => run.id === id);
    if (same && id) return state;
    if (same && !isExcused(config, same)) {
      const reason = `The run that started ${clock(config, same.at)} never finished: the next one has started.`;
      state = bad(config, state, "failing", reason, now, same.at);
    }
    state.runs = [...before.runs.filter((run) => run !== same), { id, at: now }];
    // The planned work may have stopped those before it, and may stop this one.
    if (isQuiet(config, now)) state.runs = state.runs.map((run) => ({ ...run, unsure: true }));
    state.runs = state.runs.slice(-MAX_OPEN_RUNS);
    return state;
  }

  if (ping.isExcused) return state;
  state.runs = before.runs.filter((run) => run !== open);
  const broke = ping.state === "ok" ? broken(config, before, ping) : undefined;
  const run = { time: now, ok: ping.state === "ok" && !broke, seconds: ping.duration ?? null };
  state.last = [run, ...(before.last ?? [])].slice(0, RECENT);
  const finished = ping.run ?? open?.id;
  if (finished) state.done = { id: finished, state: ping.state, at: now };
  if (ping.state === "ok") {
    if (config.rules || before.sent)
      state.sent = parseRules(config.rules)
        .map(({ name }) => name)
        .filter((name) => before.sent?.includes(name) || numberOf(ping, name) !== undefined);
    if (broke)
      return bad(config, state, "failing", `The run finished, but ${broke}.`, now, open?.at);
    return good(config, state, now);
  }
  if (ping.why) return bad(config, state, "failing", `${ping.why}.`, now, open?.at);
  const message = ping.message?.trim().slice(0, 300);
  const detail = message ? `: ${message}${/[.!?]$/.test(message) ? "" : "."}` : ".";
  return bad(config, state, "failing", `The run reported a failure${detail}`, now, open?.at);
}

/** Called every second: finds runs that took too long and runs that never started. */
export function onTick(config: JobConfig, before: JobState, now: number): JobState {
  if (before.status === "paused") return before;
  const window = maintenanceOf(config, now);
  if (window && window.from <= now) return skip(config, before, window);
  let state = before;
  for (const run of before.runs) {
    if (now <= run.at + config.limit * 1000) continue;
    state = { ...state, runs: state.runs.filter((other) => other !== run) };
    const reason = `The run that started ${clock(config, run.at)} has not finished within ${duration(config.limit)}.`;
    if (!isExcused(config, run)) state = bad(config, state, "failing", reason, now, run.at);
  }
  const slot = state.owed ?? state.due;
  if (slot !== null && now > slot + config.grace * 1000) {
    const heard =
      state.lastPing && state.lastPing !== state.lastGood
        ? `Last heard from ${clock(config, state.lastPing)}.`
        : "";
    const reason = `Expected a run ${clock(config, slot)} (${config.schedule}), and none started within ${duration(config.grace)}. ${heard}`;
    const due = state.owed ? state.due : dueAfterWork(config, nextDue(config, slot), now);
    state = { ...bad(config, state, "late", reason.trim(), now, slot), due };
    delete state.owed;
  }
  return state;
}

/** Hoofbeat was down: skip what it could not have seen, instead of alerting on every job. */
export function onOutage(config: JobConfig, before: JobState, from: number, to: number): JobState {
  // The last one, because a ping between two may have been lost.
  const week = worksOf(config, Math.max(from, to - MAX_WINDOW), to);
  const last = (week.length ? week : worksOf(config, from, to)).at(-1);
  const known = last ? skip(config, before, last) : before;
  const isHidden = (due?: number | null) =>
    Boolean(due && due < to && due + config.grace * 1000 > from);
  const state =
    isHidden(before.due) || isHidden(known.due) ? restart(config, known, to) : { ...known };
  if (isHidden(state.owed)) delete state.owed;
  const runs = state.runs.map((run) => ({ ...run, unsure: true as const }));
  return { ...state, due: dueAfterWork(config, state.due, to), runs };
}

export function duration(seconds: number): string {
  const [unit, size] = Object.entries(UNITS)
    .reverse()
    .find(([, size]) => seconds >= size && (seconds % size === 0 || seconds >= size * 10)) ?? [
    "second",
    1,
  ];
  const count = Math.round(seconds / size);
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** Making one takes long. There are only so many time zones. */
const formats = new Map<string, Intl.DateTimeFormat>();

export function clock({ timezone }: Pick<JobConfig, "timezone">, at: number): string {
  let format = formats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    });
    if (formats.size > 100) formats.clear();
    formats.set(timezone, format);
  }
  return `at ${format.format(at)}`;
}
