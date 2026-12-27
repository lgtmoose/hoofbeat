import {
  afresh,
  isBroken,
  matchRun,
  newJob,
  nextDue,
  onPing,
  onTick,
  wake,
  type JobConfig,
  type JobState,
  type PingInput,
} from "./rules.ts";

/** How a job was after a ping, or after the clock changed it. */
export interface Moment {
  /** 0 is for what was known before Hoofbeat started. */
  at: number;
  config: JobConfig;
  state: JobState;
  ping?: Heard | undefined;
  isLate?: boolean;
  /** When somebody last changed it by hand, and when it was resumed. */
  edited?: number;
  resumed?: number | undefined;
}

/** `made` is when it was sent, also when it counts from its arrival, as it was hardly late. */
type Heard = PingInput & { config?: Partial<JobConfig>; made?: number };

/** A late report is put in its place among the others of this time. Our SDKs try for 90 seconds. */
const KEPT_MS = 120_000;
const MAX_MOMENTS = 20;
/** Our SDKs give up a request after 2 seconds. */
const SLOW_MS = 3000;

function step(
  { config: old, state, edited = 0, resumed = 0 }: Moment,
  sent: Heard,
  at: number,
  isLate = false,
) {
  const config = { ...old, ...(at >= edited && sent.config) };
  const isMoved = config.schedule + config.timezone !== old.schedule + old.timezone;
  const all = isMoved ? afresh({ ...state, due: nextDue(config, at) }) : state;
  // Runs that started after a late report are not its own, unless their start was slow to arrive.
  const isLater = (run: { id: string; at: number }) =>
    isLate && run.at > at && !(run.id === sent.run && run.at - at < SLOW_MS);
  const before = { ...all, runs: all.runs.filter((run) => !isLater(run)) };
  const open = sent.state === "run" ? undefined : matchRun(before, sent.run);
  const ping = { ...sent };
  if (open && ping.state !== "log") ping.duration ??= Math.max(0, at - open.at) / 1000;
  let next = onPing(config, before, ping, at);
  // What came before the first one that is known can be newer, and what was due then was excused.
  const { status, last } = before;
  // An end whose start was lost can be the run that was missing.
  const since = (status === "late" && !open && before.broke) || before.since;
  const newest = Math.max(last?.[0]?.time ?? 0, isBroken(status) ? since : resumed);
  if (isLate && ping.state !== "run" && newest > at) next = { ...before, runs: next.runs };
  else if (isLate && next.due && before.due)
    next = { ...next, due: Math.max(next.due, before.due) };
  const later = all.runs.filter(
    (run) => isLater(run) && !next.runs.some(({ id }) => id === run.id),
  );
  if (later.length) next = { ...next, runs: [...next.runs, ...later] };
  // The end of a run brings none.
  if (sent.state !== "log") {
    const brings = [...((open && next.brings) || []), ...Object.keys(sent.config ?? {})];
    next = { ...next, brings: [...new Set(brings)] };
  }
  return {
    at,
    config,
    before,
    open,
    timed: ping,
    ping: sent,
    isLate,
    edited,
    resumed,
    state: next,
  };
}

/** The state before the first ping of a job. */
export function firstMoment(config: JobConfig, at: number): Moment {
  return { at, config, state: newJob(config, at) };
}

/**
 * Adds a ping that was made at `made` and arrived at `now`. When others came first, everything after
 * it is worked out again, so the result is the same as if it had been on time.
 * Others can still come right after a start, so nothing is found late or too long then.
 */
export function hear(past: Moment[], ping: Heard, now: number, made = now, canJudge = true) {
  let at = made;
  if (at >= now) {
    const mine = step(past.at(-1)!, ping, at);
    return { mine, moments: trim([...past, mine], now) };
  }
  const placeOf = (time: number) =>
    Math.max(
      0,
      past.findLastIndex((one) => one.at <= time),
    );
  // A start that was slow to arrive has that time, but no end comes before its start.
  const starts = past.filter((one) => one.ping?.state === "run" && one.ping.run === ping.run);
  const start = starts.at(-1);
  const isOpen = past[placeOf(at)]!.state.runs.some(({ id }) => id === (ping.run ?? ""));
  if (ping.state !== "run" && !isOpen && start && start.at > at) {
    const isSlow = starts.length < 2 || start.at - at < SLOW_MS;
    // Without an ID, it can also be the end of a run before, whose start was lost.
    if (ping.run ? isSlow : Number(start.ping?.made) <= at) at = start.at;
  }
  const index = placeOf(at);
  const mine = step(past[index]!, ping, at, true);
  const moments: Moment[] = [...past.slice(0, index + 1), mine];
  const tick = (at: number) => {
    const last = moments.at(-1)!;
    const state = onTick(last.config, wake(last.config, last.state, at), at);
    if (canJudge && state !== last.state) moments.push({ ...last, ping: undefined, at, state });
  };
  const tickUntil = (end: number) => {
    for (let time = moments.at(-1)!.at + 1000; time <= end; time += 1000) tick(time);
  };
  for (const later of past.slice(index + 1)) {
    if (!later.ping) continue;
    tickUntil(later.at - 1000); // The next one may not have come before it.
    moments.push(step(moments.at(-1)!, later.ping, later.at, later.isLate));
  }
  tickUntil(now);
  // What a real tick has found stays found, unless this ping explains it.
  const seen = past.findLast((one) => !one.ping)?.at ?? 0;
  if (seen > moments.at(-1)!.at) tick(seen);
  return { mine, moments: trim(moments, now) };
}

/** The first one that is kept says how the job was before the others. */
export function trim(moments: Moment[], now: number): Moment[] {
  const first = moments.findLastIndex(({ at }) => at < now - KEPT_MS);
  return moments.slice(Math.max(0, first, moments.length - MAX_MOMENTS));
}
