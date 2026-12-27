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
  /** Hoofbeat was down during this run, so its finish may have been lost. Or a maintenance may have
   * stopped it. */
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
  /** A maintenance goes on, and is planned until then. */
  quiet?: number;
  /** When a maintenance or a pause of a check was over. The first can end earlier than planned. */
  calm?: number;
  /** Its interval began again after a maintenance, and no run has started since. */
  isAgain?: true;
  /** Was a run excused that was due during a restart? Only once, or a dead job would never be late. */
  isExcused?: true;
  /** When a run was due that was missed just before a maintenance. It is told after it. Several are
   * one. */
  owed?: number;
  /** The numbers with a rule that a finished run has sent. Only those are missed. */
  sent?: string[];
  /** When its pings last brought a setting, which replaces what somebody sets by hand. */
  brings?: Record<string, number>;
  /** The latest numbers of good runs that must be as usual, newest first. */
  seen?: Record<string, number[]>;
  /** The numbers of the last run that weren't, until somebody says that they are fine. */
  odd?: Record<string, number>;
  /** When the runs finished that somebody accepted, as they aren't bad ones any more. */
  fine?: number[];
  /**
   * Set when nothing else was wrong with that run: how the job was before it, how many were bad with
   * it, and when something went wrong since. A job that was paused since starts again anyway.
   */
  undo?: { was?: Before; bad: number; next?: number };
}

type Before = Pick<JobState, "status" | "reason" | "since" | "bad" | "good" | "broke">;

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
/** How many runs say what is usual, and how many are needed. */
export const USUAL_RUNS = 50;
export const MIN_USUAL = 10;
/** The most broken rules that a reason names. */
const MAX_BROKEN = 5;
/** What Hoofbeat itself stores next to the numbers of a run. */
const TAKEN = ["run", "seconds", "broke"];
export const isNumberName = (name: string) =>
  /^[\p{L}\p{N}_.-]{1,50}$/u.test(name) && !TAKEN.includes(name);

export interface Rule {
  name: string;
  /** "usual" has no limit of its own. */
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
      /^([^\s<>=]+)\s*([<>]=?|=)\s*([-+.\de]+)$/i.exec(part) ??
      /^(\S+) (usual)()$/.exec(part) ??
      [];
    if (TAKEN.includes(name))
      throw new Error(
        `no number can be called "${name}". The seconds that a run took are "duration"`,
      );
    if (!isNumberName(name) || !Number.isFinite(Number(limit)))
      throw new Error(
        `"${part.slice(0, 60)}" is not a rule. Write a name, one of > >= < <= =, and a number, with a comma between two rules: "rows > 0, queue < 500". Or "rows usual"`,
      );
    return { name, is, limit: Number(limit) };
  });
}

/** `is` can be both, as in >=. */
const holds = (value: number, { is, limit }: Rule) =>
  (is.includes(">") && value > limit) ||
  (is.includes("<") && value < limit) ||
  (is.includes("=") && value === limit);

/** What is usual for a number, and the limits that are far outside it. */
export function usualOf(state: JobState, name: string) {
  const values = seenOf(state, name).toSorted((a, b) => a - b);
  const at = (part: number) => values[Math.round((values.length - 1) * part)] as number;
  if (values.length < MIN_USUAL) return undefined;
  const [from, to] = [at(0), at(1)];
  // One that was far off once doesn't make everything usual.
  const isTime = name === "duration";
  // Nearly always 0, and a few times up to 5: then 6 isn't far off.
  const spread =
    Math.max(at(0.9) - at(0.1), Math.abs(at(0.5)) / 5, isTime ? 10 : 0) || Math.max(-from, to);
  const low = from - spread;
  return { from, to, low: isTime ? Math.max(0, low) : low, high: to + spread };
}

export const seenOf = ({ seen = {} }: JobState, name: string) =>
  Object.hasOwn(seen, name) ? (seen[name] as number[]) : [];

/** Notes the numbers of a finished run that must be as usual. */
function learn(
  config: JobConfig,
  before: JobState,
  ping: PingInput,
  isGood: boolean,
): Partial<JobState> {
  const names = parseRules(config.rules).flatMap(({ name, is }) => (is === "usual" ? name : []));
  if (!names.length) return {};
  const odd: [string, number][] = [];
  const seen = names.map((name) => {
    const value = valueOf(ping, name);
    const old = seenOf(before, name);
    const usual = usualOf(before, name);
    if (value === undefined) return [name, old] as const;
    if (usual && (value < usual.low || value > usual.high)) odd.push([name, value]);
    return [name, isGood ? [value, ...old].slice(0, USUAL_RUNS) : old] as const;
  });
  const next = { seen: Object.fromEntries(seen) };
  return odd.length ? { ...next, odd: Object.fromEntries(odd) } : next;
}

/** Somebody says that the odd numbers of the last run are fine, so it was a good one after all. */
export function accept(config: JobConfig, { undo, ...before }: JobState, now: number): JobState {
  const state = withOdd(before);
  const [run, ...older] = state.last ?? [];
  if (!run || !undo) return state;
  const fine = [Math.floor(run.time), ...(state.fine ?? [])].slice(0, USUAL_RUNS);
  const lastGood = Math.max(run.time, state.lastGood ?? 0);
  const next: JobState = { ...state, fine, lastGood, last: [{ ...run, ok: true }, ...older] };
  if (!undo.was || state.status === "paused") return next;
  const past: JobState = { ...next, ...undo.was };
  if (!undo.was.broke) delete past.broke;
  const ok = { ...good(config, past, now), lastGood };
  // What has gone wrong since still counts, and can be too little for an alert.
  const count = state.bad - undo.bad;
  // Whoever knows of it isn't told of another problem.
  if (count <= 0) return isBroken(ok.status) ? { ...ok, status: state.status } : ok;
  const since = { bad: count, good: 0, broke: undo.next ?? now };
  if (isBroken(ok.status)) return { ...next, bad: ok.bad + count };
  return { ...(count < config.failures ? ok : next), ...since };
}

function withOdd({ odd = {}, ...state }: JobState): JobState {
  const added = Object.entries(odd).map(
    ([name, value]) => [name, [value, ...seenOf(state, name)].slice(0, USUAL_RUNS)] as const,
  );
  return { ...state, seen: { ...state.seen, ...Object.fromEntries(added) } };
}

/** What is wrong with the numbers of a finished run, in words for people. */
export function broken(config: JobConfig, state: JobState, ping: PingInput): string | undefined {
  if (ping.state !== "ok") return undefined;
  const all = parseRules(config.rules).flatMap((rule) => {
    const { name, is, limit } = rule;
    const isTime = name === "duration";
    const value = valueOf(ping, name);
    // Hoofbeat measures the duration itself, so only a start that got lost can leave it out.
    if (value === undefined && (isTime || !state.sent?.includes(name))) return [];
    if (is === "usual") {
      const usual = usualOf(state, name);
      if (!usual || (value !== undefined && value >= usual.low && value <= usual.high)) return [];
      const [from, to] = [usual.from, usual.to].map((one) => (isTime ? Math.round(one) : one));
      const range = from === to ? from : `${from} to ${to}`;
      const now = value === undefined ? "wasn't sent" : `is ${isTime ? Math.round(value) : value}`;
      return `${name} ${now} and is usually ${range}${isTime ? " seconds" : ""}`;
    }
    if (value !== undefined && holds(value, rule)) return [];
    const found = value === undefined ? "wasn't sent" : `is ${value}${isTime ? " seconds" : ""}`;
    return `${name} ${found} and must be ${is} ${limit}`;
  });
  const more = all.length > MAX_BROKEN ? `, and ${all.length - MAX_BROKEN} more` : "";
  return all.slice(0, MAX_BROKEN).join(", ") + more || undefined;
}

const numberOf = ({ metrics = {} }: PingInput, name: string) =>
  Object.hasOwn(metrics, name) ? metrics[name] : undefined;

const valueOf = (ping: PingInput, name: string) =>
  name === "duration" ? ping.duration : numberOf(ping, name);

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
  { until, planned, isAgain, isExcused: _, owed: _2, broke: _3, undo, ...state }: JobState,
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
  const due = stays ? planned : next;
  const kept = {
    ...state,
    ...(stays && isAgain && { isAgain }),
    ...(undo && { undo: { bad: 0 } }),
    ...(atOnce && { calm: end }),
  };
  // Nobody watched the open runs, so one that never finishes says nothing.
  const runs = state.runs.map((run) => ({ ...run, unsure: true as const }));
  return { ...kept, status, reason, since, bad, good, runs, due: atOnce ? now : due };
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
const windows = new Map<string, Window & { at: number; end: number }>();

/** The window that is open, or else the next one. */
export function maintenanceOf(config: JobConfig, now: number): Window | undefined {
  if (!config.maintenance) return undefined;
  const key = `${config.timezone} ${config.maintenance}`;
  let next = windows.get(key);
  if (!next || now < next.at || now >= next.end) {
    const all = windowsOf(config, now).toSorted((a, b) => a.from - b.from);
    const open = all.filter(({ from }) => from <= now).toSorted((a, b) => b.until - a.until);
    const known = open[0] ?? all[0] ?? { from: Infinity, until: Infinity };
    // Another one can begin during this one, and go on for longer.
    const later = all.find(({ from }) => from > now)?.from ?? Infinity;
    next = { ...known, at: now, end: open[0] ? Math.min(known.until, later) : known.from };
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

/** Notes that a maintenance goes on, also for a paused job. What is due then is asked when it ends. */
function enter(config: JobConfig, state: JobState, { from, until }: Window): JobState {
  if (state.quiet !== undefined) return state.quiet === until ? state : { ...state, quiet: until };
  // The planned work may have stopped the open runs.
  const runs = state.runs.map((run) => ({ ...run, unsure: true as const }));
  const next = { ...state, runs, quiet: until };
  // A minute is for clocks and slow starts, but a cron slot was missed.
  const early = intervalSeconds(config.schedule ?? "") ? 60_000 : 0;
  const { due } = state;
  if (due === null || due >= from - early || isQuiet(config, due)) return next;
  return { ...next, owed: state.owed ?? due, due: nextDue(config, due) };
}

/** What was known about the last time a run was due is over. */
export function afresh(state: JobState): JobState {
  const next = { ...state };
  delete next.isAgain;
  delete next.isExcused;
  delete next.owed;
  return next;
}

/** Says what is due after a maintenance that is over. */
function leave(config: JobConfig, { quiet, ...state }: JobState, now: number): JobState {
  if (quiet === undefined) return { ...state };
  const end = Math.min(quiet, now);
  const isPaused = state.status === "paused";
  let due = isPaused ? (state.planned ?? null) : state.due;
  const interval = intervalSeconds(config.schedule ?? "");
  if (due !== null && interval) {
    // Only once until the next run, or a dead job would never be late. One that ended early was
    // perhaps moved.
    due = Math.max(due, state.isAgain ? end : end + interval * 1000);
    if (now >= quiet) state.isAgain = true;
  } else if (due !== null && due < end) due = nextDue(config, end - 1);
  return { ...state, ...(isPaused ? { planned: due } : { due }) };
}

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
  const next: JobState = { ...state, bad: state.bad + 1, good: 0, broke };
  if (state.undo) next.undo = { ...state.undo, next: Math.min(state.undo.next ?? at, at) };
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
  // A late report can tell of a time before the alert.
  const since = Math.max(now, state.since);
  const reason = `Recovered after ${duration((since - state.since) / 1000)}.`;
  return { ...next, bad: 0, status: "ok", reason, since };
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
  /** When it can have begun to fail, if that was before the run. */
  broke?: number | undefined;
  /** It began during a maintenance that is over, so how it went doesn't count. */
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
  // A check has its own way in Store.tick().
  if (!ping.isCheck && !isQuiet(config, now)) state = leave(config, state, now);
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
  if (startsSlot) state = afresh({ ...state, due: dueAfterPing(config, now) });

  if (ping.state === "run") {
    const id = ping.run ?? "";
    const same = before.runs.find((run) => run.id === id);
    if (same && id) return state;
    if (same && !same.unsure) {
      const reason = `The run that started ${clock(config, same.at)} never finished: the next one has started.`;
      state = bad(config, state, "failing", reason, now, same.at);
    }
    const started = { id, at: now, ...(isQuiet(config, now) && { unsure: true as const }) };
    state.runs = [...before.runs.filter((run) => run !== same), started];
    state.runs = state.runs.slice(-MAX_OPEN_RUNS);
    return state;
  }

  if (ping.isExcused) return state;
  state.runs = before.runs.filter((run) => run !== open);
  const broke = ping.state === "ok" ? broken(config, before, ping) : undefined;
  const run = { time: now, ok: ping.state === "ok" && !broke, seconds: ping.duration ?? null };
  state.last = [run, ...(before.last ?? [])].slice(0, RECENT);
  delete state.odd;
  delete state.undo;
  const finished = ping.run ?? open?.id;
  if (finished) state.done = { id: finished, state: ping.state, at: now };
  if (ping.state === "ok") {
    delete state.seen;
    Object.assign(state, learn(config, before, ping, !broke));
    if (config.rules || before.sent)
      state.sent = parseRules(config.rules)
        .map(({ name }) => name)
        .filter((name) => before.sent?.includes(name) || numberOf(ping, name) !== undefined);
    if (broke) {
      const isOnlyOdd = state.odd && !broken(config, withOdd({ ...before, ...state }), ping);
      // It stays a bad one, so nobody is asked.
      if (!isOnlyOdd) delete state.odd;
      state = bad(config, state, "failing", `The run finished, but ${broke}.`, now, open?.at);
      if (!isOnlyOdd) return state;
      const { status, reason, since, bad: count, good: row, broke: from } = before;
      const was = { status, reason, since, bad: count, good: row, ...(from && { broke: from }) };
      return { ...state, undo: { was, bad: state.bad } };
    }
    return good(config, state, now);
  }
  if (ping.why) return bad(config, state, "failing", `${ping.why}.`, now, open?.at ?? ping.broke);
  const message = ping.message?.trim().slice(0, 300);
  const detail = message ? `: ${message}${/[.!?]$/.test(message) ? "" : "."}` : ".";
  return bad(config, state, "failing", `The run reported a failure${detail}`, now, open?.at);
}

/** Called every second: finds runs that took too long and runs that never started. */
export function onTick(config: JobConfig, before: JobState, now: number): JobState {
  const window = maintenanceOf(config, now);
  if (window && window.from <= now) return enter(config, before, window);
  let state = before.quiet === undefined ? before : leave(config, before, now);
  if (state.status === "paused") return state;
  for (const run of before.runs) {
    if (now <= run.at + config.limit * 1000) continue;
    state = { ...state, runs: state.runs.filter((other) => other !== run) };
    const reason = `The run that started ${clock(config, run.at)} has not finished within ${duration(config.limit)}.`;
    if (!run.unsure) state = bad(config, state, "failing", reason, now, run.at);
  }
  const slot = state.owed ?? state.due;
  if (slot !== null && now > slot + config.grace * 1000) {
    const heard =
      state.lastPing && state.lastPing !== state.lastGood
        ? `Last heard from ${clock(config, state.lastPing)}.`
        : "";
    const reason = `Expected a run ${clock(config, slot)} (${config.schedule}), and none started within ${duration(config.grace)}. ${heard}`;
    const due = state.owed ? state.due : nextDue(config, slot);
    state = { ...bad(config, state, "late", reason.trim(), now, slot), due };
    delete state.owed;
  }
  return state;
}

/** The last maintenance that began between two times, or a late one if there were very many. */
function lastWork(config: JobConfig, from: number, to: number): Window | undefined {
  let last: Window | undefined;
  let next = maintenanceOf(config, from);
  for (let tries = 0; next && next.from < to && tries < 1000; tries++) {
    last = next;
    next = maintenanceOf(config, next.until);
  }
  return last;
}

/** Was it due while Hoofbeat was down, or could it still be late then? */
const isHidden = (config: JobConfig, from: number, to: number, due?: number | null) =>
  Boolean(due && due < to && due + config.grace * 1000 > from);

/** Hoofbeat was down: skip what it could not have seen, instead of alerting on every job. */
export function onOutage(config: JobConfig, before: JobState, from: number, to: number): JobState {
  const runs = before.runs.map((run) => ({ ...run, unsure: true as const }));
  let state: JobState = { ...before, runs };
  const work = lastWork(config, from, to);
  if (work) state = enter(config, state, work);
  if (!work || work.until <= to) state = leave(config, state, to);
  // Also when it was due after a maintenance, and still during the outage.
  return skipHidden(
    config,
    { ...state, due: isHidden(config, from, to, before.due) ? before.due : state.due },
    from,
    to,
  );
}

/** After a short restart, as a start that was sent during it can be lost. */
export function onRestart(config: JobConfig, state: JobState, from: number, to: number): JobState {
  if (state.isExcused) return state;
  // What was due long before was missed. It takes a job a moment to start.
  const next = skipHidden({ ...config, grace: Math.min(config.grace, 10) }, state, from, to);
  return next.due === state.due ? next : { ...next, isExcused: true };
}

function skipHidden(config: JobConfig, before: JobState, from: number, to: number): JobState {
  const state = { ...before };
  if (isHidden(config, from, to, state.due)) {
    state.due = nextDue(config, to);
    delete state.isAgain;
  }
  if (isHidden(config, from, to, state.owed)) delete state.owed;
  return state;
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
