import { describe, oneLine } from "./grouping.ts";
import type { Deploy, Event, Store } from "./store.ts";

const MINUTE = 60_000;
const DAY = 86_400_000;
/** An error is counted in parts of this length, beginning with the deploy. */
const PART = 30 * MINUTE;
/** What came at the same time of the day can have come a little earlier, or an hour when the clocks
 * change. */
const EARLY = 3 * PART;

/** An error that comes much more often since a deploy. */
interface Risen {
  issue: number;
  /** How often since the deploy, and at most in one part before it. */
  since: number;
  before: number;
}

/**
 * Tells once when errors that were there before a deploy come much more often in its first half
 * hour. New ones and those that came back are told anyway.
 */
export async function compareDeploys(store: Store, now: number): Promise<void> {
  const deploys = store.rows(
    `SELECT * FROM deploys WHERE time BETWEEN ?1 AND ?2 AND NOT EXISTS (
       SELECT 1 FROM deploys AS other WHERE other.project = deploys.project AND same_env(other.env) = same_env(deploys.env)
         AND (other.service IN ('', deploys.service) OR deploys.service = '')
         AND (other.time, other.id) > (deploys.time, deploys.id))`,
    now - PART,
    now - 5 * MINUTE,
  ) as unknown as Deploy[];
  for (const deploy of deploys) {
    if (store.isClosing) return;
    await compare(store, deploy, now).catch((error: unknown) =>
      console.error(`The errors before and after ${deploy.release} can't be compared:`, error),
    );
  }
}

async function compare(store: Store, deploy: Deploy, now: number) {
  const { id, project, env, service, release } = deploy;
  const data = { format: "check", fingerprint: [store.secret(`worse ${id}`)] };
  const event: Event = { time: now, kind: "error", env, release, level: "warning", data };
  if (service) event.service = service;
  const { hash } = describe(event);
  const find =
    "SELECT id FROM issues WHERE project = ? AND same_env(env) = same_env(?) AND hash = ?";
  if (store.rows(find, project, env, hash).length) return;
  const [worst, ...more] = await risen(store, deploy, now);
  if (!worst) return;
  const minutes = Math.round((now - deploy.time) / MINUTE);
  const name = /^[0-9a-f]{40,}$/.test(release) ? release.slice(0, 7) : release.slice(0, 50);
  await store.write(() => {
    const known = store.issue(worst.issue);
    // Its project or environment can be gone by now, and somebody can have dealt with the error.
    if (known?.status !== "open" || !store.rows("SELECT 1 FROM deploys WHERE id = ?", id).length)
      return;
    // Its environment is spelled as the app does, and that decides who hears of it.
    // The event itself is redacted, and 10.0.3.17 can also be an address.
    const others = more.length ? `, and ${more.length} more` : "";
    const message = `${worst.since} times in ${minutes} minutes, and at most ${worst.before} in half an hour before: ${known.title.slice(0, 70)}${others}`;
    const [issue = 0] = store.addEvents(project, [{ ...event, env: known.env, message }], {
      isOwn: true,
    });
    const said = oneLine(`${name} does worse: ${message}`);
    store.run("UPDATE issues SET title = ?, deploy = ?, sure = 1 WHERE id = ?", said, id, issue);
  });
}

/** Whether no deploy before had this name. One such as "latest" is that of the version before too.
 * `nameOf` says how names are compared, as requests keep less of them than errors. */
export function hasNewName(store: Store, deploy: Deploy, nameOf = (name: string) => name): boolean {
  const { id, project, env, service, release, time } = deploy;
  const before = store.rows(
    // One of another service that is an hour old at most can be from the same rollout.
    `SELECT DISTINCT release FROM deploys WHERE project = ?1 AND same_env(env) = same_env(?2) AND id < ?5
       AND (service = ?4 OR time < ?3 AND (service = '' OR ?4 = ''))`,
    project,
    env,
    time - 2 * PART,
    service,
    id,
  );
  return before.every((one) => nameOf(String(one["release"])) !== nameOf(release));
}

/** Those that rose, the one with the most first. */
async function risen(store: Store, deploy: Deploy, now: number): Promise<Risen[]> {
  const { id, project, env, service, release, time } = deploy;
  // Without all of them, nobody knows what is usual.
  const isCut = () => store.cutUntil(project, env) > time - 7 * DAY - EARLY;
  if (isCut()) return [];
  // The same goes for an error that is new, or came back, since then.
  const all = store.rows(
    `SELECT id, coalesce(part, id) AS main, status FROM issues WHERE project = ? AND same_env(env) = same_env(?)
       AND (status = 'open' OR part IS NOT NULL) AND max(created, coalesce(back, 0)) < ?
       AND deploy IS NOT ? AND owner IS NULL`,
    project,
    env,
    time - DAY,
    id,
  );
  // What was merged into an error counts for it.
  const open = new Set(all.filter(({ status }) => status === "open").map((row) => row["id"]));
  const known = all.filter(({ main }) => open.has(main));
  if (!known.length) return [];
  const isNew = hasNewName(store, deploy);
  const names = store
    .rows("SELECT DISTINCT service FROM deploys WHERE project = ?", project)
    .map((row) => row["service"]);
  // When several services have this release, nobody knows which of them a machine runs.
  const isAlone = !store.rows(
    "SELECT 1 FROM deploys WHERE project = ? AND same_env(env) = same_env(?) AND release = ? AND service <> ? LIMIT 1",
    project,
    env,
    release,
    service,
  ).length;
  const others = JSON.stringify(isAlone ? names : []);
  // A new version runs already before its deploy is over. What came before began before that.
  const [first] = isNew
    ? await store.count(
        `SELECT min(epoch_ms(time))::DOUBLE AS time FROM events WHERE project = $1 AND release = $2
           AND lower(trim(coalesce(env, 'production'), $7)) = lower(trim($3, $7))
           AND time BETWEEN epoch_ms($4::BIGINT - ${2 * PART}) AND epoch_ms($4::BIGINT)
           AND ($5 = '' OR service = $5 OR $6 <> '[]' AND (service IS NULL
             OR service NOT IN (SELECT unnest(from_json($6::JSON, '["VARCHAR"]')))))`,
        [project, release, env, time, service, others, " \t\r\n"],
      )
    : [];
  const start = Number(first?.["time"] ?? time);
  // The day before says what is usual, and the same day a week ago what is after a weekend.
  const rows = await store.count(
    `WITH parts AS (
       SELECT main AS issue, floor((epoch_ms(time) - $2) / ${PART}) AS part, count(*) AS n,
         -- How often it came just before the version ran, and in the others before the deploy.
         count(*) FILTER (epoch_ms(time) >= $7 - ${2 * MINUTE} AND epoch_ms(time) < $7) AS early,
         count(*) FILTER (epoch_ms(time) >= $2 - ${2 * MINUTE} AND epoch_ms(time) < $2) AS late
       FROM events JOIN (
         SELECT unnest(from_json($3::JSON, '[{"id": "INTEGER", "main": "INTEGER"}]'), recursive := true)
       ) ON issue = id
       WHERE time >= epoch_ms($2::BIGINT - ${7 * DAY + EARLY}) AND kind = 'error' AND project = $1
         AND CASE WHEN time >= epoch_ms($2::BIGINT)
           -- The version before can still run somewhere, such as in open pages.
           THEN time <= epoch_ms($6::BIGINT) AND (release IS NULL OR release = $5)
             -- What came before counts from any service, as one can have got another name.
             AND ($4 = '' OR service = $4
               -- Some name none, and Sentry's SDKs the machine, as which nothing is deployed.
               OR $8 <> '[]' AND release = $5 AND (service IS NULL
                 OR service NOT IN (SELECT unnest(from_json($8::JSON, '["VARCHAR"]')))))
           ELSE release IS DISTINCT FROM $5 OR epoch_ms(time) < $7 END
         AND (time >= epoch_ms($2::BIGINT - ${DAY + EARLY})
           OR time BETWEEN epoch_ms($2::BIGINT - ${7 * DAY + EARLY}) AND epoch_ms($2::BIGINT - ${6 * DAY}))
       GROUP BY ALL)
     SELECT issue, sum(n) FILTER (part >= 0)::DOUBLE AS since,
       coalesce(max(n) FILTER (part < 0), 0)::DOUBLE AS before
     FROM parts GROUP BY issue HAVING since >= 2 * greatest(before,
       greatest(sum(early), sum(late)) * ($6 - $2) / ${2 * MINUTE}) + 10 ORDER BY since DESC`,
    [
      project,
      time,
      JSON.stringify(known.map(({ id: one, main }) => ({ id: one, main }))),
      service,
      release,
      now,
      start,
      others,
    ],
  );
  // They can be deleted while they are counted.
  return isCut() ? [] : (rows as unknown as Risen[]);
}
