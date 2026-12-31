// The charts on a job's page: the response time of a check, and the numbers that a job sends.
import { MAX_NUMBERS, MIN_USUAL, parseRules, usualOf, type Rule } from "./rules.ts";
import type { Job, Run } from "./store.ts";
import { html, took, type Html } from "./web.ts";

/** How many runs the chart of a check shows. */
export const CHARTED = 300;
/** The charts that are open. The others are folded away. */
const OPEN = 6;
/** Anybody with the public key can invent more names. */
const MAX_CHARTS = MAX_NUMBERS;
/** Seconds between the lines of a scale that people can read at a glance, up to four weeks. */
const TIMES = [
  1, 2, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 7200, 21_600, 43_200, 86_400, 172_800, 604_800,
  1_209_600,
];

const at = (time: number) => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const isPlain = (value: number) => !value || (Math.abs(value) >= 1e-6 && Math.abs(value) < 1e15);
const exact = (value: number) =>
  isPlain(value) ? value.toLocaleString("en", { maximumSignificantDigits: 15 }) : String(value);

/** Nobody needs to know a learned limit exactly. */
const near = (value: number) => Number(value.toPrecision(3));

/** The difference between two values must be a number too. */
const inside = (value: number) => Math.max(-1e300, Math.min(1e300, value));

/** Three round values, from the lowest to the highest: a scale that has 0 and all `values`. */
function scale(values: number[], isTime: boolean): number[] {
  const low = Math.min(0, ...values.map(inside));
  const high = Math.max(0, ...values.map(inside)) || (low ? 0 : 1);
  const power = 10 ** Math.floor(Math.log10(high - low));
  const start = (step: number) => Math.floor(low / step) * step || 0;
  const fits = (step: number) => start(step) + 2 * step >= high;
  const steps = [0.5, 1, 2, 5].map((one) => one * power);
  const step = (isTime && high > 2 && TIMES.find(fits)) || steps.find(fits) || 10 * power;
  return [0, 1, 2].map((index) => start(step) + index * step);
}

function label(value: number, all: number[]): string {
  const most = Math.max(...all.map(Math.abs));
  if (!isPlain(value) || !isPlain(most)) return String(Number(value.toPrecision(3)));
  return value.toLocaleString("en", {
    maximumSignificantDigits: 3,
    ...(most >= 10_000 && { notation: "compact" }),
  });
}

interface Drawing<T> {
  /** What it shows, for who can't see it. */
  words: string;
  /** Newest first, as the store gives them. */
  runs: T[];
  /** Nothing leaves a gap. */
  valueOf: (run: T) => number | undefined;
  /** What the value has to be is a dashed line, if it is near the values. */
  rules?: Rule[];
  isTime: boolean;
  /** How a value is said, or a line of the scale. */
  say?: (value: number, isLine: boolean) => string;
}

/** One line, with a mark for each run that went wrong. A step is a run. */
export function draw<T extends { time: number; level: string; broke?: string }>({
  words,
  runs,
  valueOf,
  rules = [],
  isTime,
  say = (value) => (isTime ? took(value) : exact(value)),
}: Drawing<T>): Html {
  const all = runs.toReversed();
  const values = all.map(valueOf);
  const known = values.filter((value) => value !== undefined);
  const span = Math.max(0, ...known) - Math.min(0, ...known);
  // A limit that is far away would make the line flat.
  const drawn = rules
    .map(({ limit }) => limit)
    .filter((limit) => Math.max(span, limit) - Math.min(0, limit) <= 3 * span);
  const lines = scale([...known, ...drawn], isTime);
  const [low = 0, , high = 1] = lines;
  const y = (value: number) => (156 - ((inside(value) - low) / (high - low)) * 148).toFixed(1);
  const width = 960 / all.length;
  let line = "";
  let dots = "";
  const marks = all.map(({ level, broke, time }, index) => {
    const x = ((index + 0.5) * width).toFixed(1);
    const value = values[index];
    if (value !== undefined) {
      const [before, after] = [values[index - 1], values[index + 1]];
      line += `${before === undefined ? "M" : "L"}${x} ${y(value)}h0`;
      // A line of no length is a dot, for a run that stands alone.
      if (before === undefined && after === undefined) dots += `M${x} ${y(value)}h0`;
    }
    const isBad = level === "fail" || broke;
    const shown = value !== undefined && say(value, false);
    const how = level === "fail" ? ", failed" : broke && ", broke a rule";
    const title = `${at(time)}: ${shown || "not sent"}${how || ""}`;
    return html`<g>
      <title>${title}</title>
      <rect x="${(index * width).toFixed(1)}" y="0" width="${width.toFixed(1)}" height="160" />
      ${isBad && html`<path class="fail" d="M${x} 144V160" />`}
    </g>`;
  });
  return html`<div class="plot">
    <small>
      ${lines.toReversed().map((value) => html`<span>${isTime && value ? say(value, true) : label(value, lines)}</span>`)}
    </small>
    <svg
      class="chart"
      viewBox="0 0 960 160"
      preserveAspectRatio="none"
      role="img"
      aria-label="${words}"
    >
      <path class="grid" d="M0 8H960M0 82H960M0 156H960" />
      ${drawn.map((limit) => html`<path class="limit" d="M0 ${y(limit)}H960" />`)} ${marks}
      <path class="line" d="${line}" />
      <path class="dots" d="${dots}" />
    </svg>
    <p class="row">
      <small>${at(all[0]?.time ?? 0)}</small>
      ${all.length > 1 && html`<small>${at(all.at(-1)?.time ?? 0)}</small>`}
    </p>
  </div>`;
}

/** The response time of the good runs of a check. A failure is not a response time. */
export function responseTime(runs: Run[]): Html | false {
  const valueOf = ({ level, seconds }: Run) => (level === "ok" && seconds) || undefined;
  const good = runs.flatMap((run) => valueOf(run) ?? []).toSorted((a, b) => a - b);
  if (good.length < 2) return false;
  const words = `Typical ${took(good[good.length >> 1] as number)}, slowest ${took(good.at(-1) as number)}`;
  const name = `Response time of the last ${runs.length} runs. ${words}.`;
  return html`<h2>Response time</h2>
    <p>${words}</p>
    ${draw({ words: name, runs, valueOf, isTime: true })}
    ${runs.some(({ level }) => level === "fail") && html`<small>A gap with a red mark is a failed run.</small>`}`;
}

/** The duration and each number of a job. Those with a rule come first, then the most sent. */
export function numberCharts({ config, state }: Job, runs: Run[], canLearn: boolean): Html {
  const rules = parseRules(config.rules);
  const counts = new Map<string, number>();
  for (const { numbers } of runs)
    for (const name of numbers.keys()) counts.set(name, (counts.get(name) ?? 0) + 1);
  const of = (name: string) => rules.filter((rule) => rule.name === name);
  const names = [...counts.keys()].toSorted(
    (a, b) =>
      Number(of(b).length > 0) - Number(of(a).length > 0) ||
      (counts.get(b) ?? 0) - (counts.get(a) ?? 0) ||
      a.localeCompare(b, "en", { numeric: true }),
  );
  const isTimed = runs.some(({ seconds }) => seconds !== null);
  const one = (name: string) => {
    const isTime = name === "duration";
    const valueOf = ({ seconds, numbers }: Run) =>
      isTime ? (seconds ?? undefined) : numbers.get(name);
    const values = runs.flatMap((run) => valueOf(run) ?? []);
    const say = (value: number) => (isTime ? took(value) : exact(value));
    const [low, high] = [Math.min(...values), Math.max(...values)];
    const range = low === high ? "" : `, from ${say(low)} to ${say(high)}`;
    const words = `Last ${say(values[0] as number)}${range}`;
    const own = of(name);
    const fixed = own.filter(({ is }) => is !== "usual");
    const must = fixed.map(({ is, limit }) => `${is} ${exact(limit)}`).join(" and ");
    const isLearned = own.length > fixed.length;
    const usual = isLearned ? usualOf(state, name) : undefined;
    const learned = usual
      ? `Usually ${say(usual.from)} to ${say(usual.to)}. Alerts ${isTime && !usual.low ? "" : `below about ${say(near(usual.low))} and `}above ${say(near(usual.high))}.`
      : isLearned && "Still learning what is usual.";
    const limits = [isTime ? usual?.low || undefined : usual?.low, usual?.high].map(
      (limit = NaN) => ({ name, is: "", limit }),
    );
    // One that is sent only sometimes would be missed. A start that got lost leaves out the duration.
    const good = runs.filter(({ level }) => level === "ok");
    const isSent = (run: Run) => valueOf(run) !== undefined;
    const sent = good.filter(isSent).length;
    const most = isTime ? good.length * 0.9 : good.findLastIndex(isSent) + 1;
    const isSteady = sent >= MIN_USUAL && sent >= most;
    return html`<section>
      <div class="row">
        <h3>${isTime ? "Duration" : name}</h3>
        ${
          canLearn &&
          isSteady &&
          !own.length &&
          html`<form method="post">
            <input type="hidden" name="number" value="${name}" />
            <button name="action" value="learn" class="quiet">Tell me when it is unusual</button>
          </form>`
        }
      </div>
      <small>${words}.${must && ` Must be ${must}${isTime ? " seconds" : ""}.`} ${learned}</small>
      ${draw({ words: `${name} of the last ${runs.length} runs. ${words}.`, runs, valueOf, rules: [...fixed, ...limits], isTime })}
    </section>`;
  };
  const shown = [...(isTimed ? ["duration"] : []), ...names.slice(0, MAX_CHARTS)];
  const unseen = new Set(
    rules
      .map(({ name }) => name)
      .filter((name) => name !== "duration" && !state.sent?.includes(name)),
  );
  const isMarked = runs.some(({ level, broke }) => level === "fail" || broke);
  return html`${
    unseen.size > 0 &&
    html`<p>
      No finished run has sent <strong>${[...unseen].join(", ")}</strong> since this got a rule.
      Until one does, the rule can't be broken.
    </p>`
  }
  ${
    shown.length > 0 &&
    html`<h2>Numbers</h2>
      <small>
        Each step is one run, with the newest on the right.
        ${isMarked && "A red mark is a run that failed or broke a rule."}
        ${rules.length > 0 && "A dashed line is what a rule asks for."} The list of runs below has
        every value.
      </small>
      <div class="plots">${shown.slice(0, OPEN).map(one)}</div>
      ${
        shown.length > OPEN &&
        html`<details>
          <summary>Show ${shown.length - OPEN} more</summary>
          <div class="plots">${shown.slice(OPEN).map(one)}</div>
          ${names.length > MAX_CHARTS && html`<p>These are ${MAX_CHARTS} of ${names.length} numbers.</p>`}
        </details>`
      }`
  }`;
}
