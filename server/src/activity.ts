// The activity log: who signed in, and who changed what. SQLite writes it together with the change,
// so a new page or route can't forget it. Changes to jobs are noted where they are recorded.
import type { DatabaseSync } from "node:sqlite";

export interface Activity {
  id: number;
  time: number;
  who: string;
  what: string;
}

const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
/** With the address, because two people can have the same name. */
const nameOf = (row: string) =>
  `(SELECT name || ' (' || email || ')' FROM people WHERE id = ${row}.person)`;
/** What goes away with its person isn't listed one by one. */
const isAlone = `${nameOf("old")} IS NOT NULL`;
const projectOf = (row: string) => `(SELECT name FROM projects WHERE id = ${row}.project)`;

/** When, and what to say then. */
const CHANGES: [on: string, what: string, when?: string][] = [
  ["INSERT ON people", "'added ' || new.name || ' (' || new.email || ') as ' || new.role"],
  [
    "UPDATE OF role ON people",
    "'changed the role of ' || new.name || ' (' || new.email || ') from ' || old.role || ' to ' || new.role",
    "old.role <> new.role",
  ],
  ["DELETE ON people", "'removed ' || old.name || ' (' || old.email || ')'"],
  // Those in mails were made later than 0.
  ["INSERT ON links", `'made a sign-in link for ' || ${nameOf("new")}`, "new.created = 0"],
  ["INSERT ON passkeys", `'added the passkey ' || new.name || ' of ' || ${nameOf("new")}`],
  [
    "DELETE ON passkeys",
    `'removed the passkey ' || old.name || ' of ' || ${nameOf("old")}`,
    isAlone,
  ],
  [
    "INSERT ON tokens",
    `'added the token ' || new.name || ' of ' || ${nameOf("new")} || iif(new.access = 'role', ', with their role', ', which only reads')`,
  ],
  ["DELETE ON tokens", `'removed the token ' || old.name || ' of ' || ${nameOf("old")}`, isAlone],
  [
    "DELETE ON sessions",
    `'ended a session of ' || coalesce(${nameOf("old")}, old.who || ', with the admin token') || ', in ' || old.name`,
    `(old.person IS NULL OR ${isAlone})`,
  ],
  ["INSERT ON projects", "'added the project ' || new.name"],
  [
    "UPDATE OF name ON projects",
    "'renamed the project ' || old.name || ' to ' || new.name",
    "old.name <> new.name",
  ],
  [
    "UPDATE OF sentry ON projects",
    `iif(new.sentry IS NULL, 'stopped the copies to Sentry', 'changed where copies go in Sentry') || ' of the project ' || new.name`,
    "old.sentry IS NOT new.sentry",
  ],
  [
    "INSERT ON filters",
    `iif(new.off, 'turned off', 'added') || ' the filter "' || new.rule || '" of the project ' || ${projectOf("new")}`,
  ],
  [
    "UPDATE OF off ON filters",
    `iif(new.off, 'turned off', 'turned on') || ' the filter "' || new.rule || '" of the project ' || ${projectOf("new")}`,
    "old.off <> new.off",
  ],
  [
    "DELETE ON filters",
    `'removed the filter "' || old.rule || '" of the project ' || ${projectOf("old")}`,
  ],
  ["DELETE ON projects", "'deleted the project ' || old.name"],
  [
    "INSERT ON keys",
    `'added the key ' || substr(new.key, 1, 6) || '… to the project ' || ${projectOf("new")}`,
  ],
  [
    "DELETE ON keys",
    `'deleted the key ' || substr(old.key, 1, 6) || '… of the project ' || ${projectOf("old")}`,
  ],
  ["INSERT ON channels", "'added the channel ' || new.name"],
  [
    "UPDATE ON channels",
    `'changed the channel ' || new.name || iif(old.settings <> new.settings, ', also its settings', '')`,
    "(old.kind, old.settings, old.envs, old.jobs, old.project) IS NOT (new.kind, new.settings, new.envs, new.jobs, new.project)",
  ],
  ["DELETE ON channels", "'removed the channel ' || old.name"],
  // By number, so that a title with something secret in it can be corrected.
  ["INSERT ON incidents", "'added the incident ' || new.id"],
  [
    "UPDATE ON incidents",
    `iif(json_array_length(new.updates) > json_array_length(old.updates), 'added an update to', 'changed') || ' the incident ' || old.id || ', which is ' || (new.updates ->> '$[#-1].state')`,
    "(old.title, old.affects, old.updates) IS NOT (new.title, new.affects, new.updates)",
  ],
  ["DELETE ON incidents", "'deleted the incident ' || old.id"],
];

/** `who` says who asks. What Hoofbeat does by itself is nobody's, and isn't noted. */
export function watch(db: DatabaseSync, who: () => string | null) {
  db.function("asker", who);
  const add = (name: string, on: string, when: string, by: string, what: string) =>
    // Only for this connection, so other programs can still open the file.
    db.exec(`CREATE TEMP TRIGGER ${name} AFTER ${on} WHEN ${when} BEGIN
      INSERT INTO activity (time, who, what) VALUES (${NOW}, ${by}, ${what}); END`);
  for (const [index, [on, what, when = "true"]] of CHANGES.entries())
    add(`activity_${index}`, on, `asker() IS NOT NULL AND ${when}`, "asker()", what);
  // Nobody is known until this is stored.
  const email = "(SELECT email FROM people WHERE id = new.person)";
  const by = `new.who || coalesce(' (' || ${email} || ')', ', with the admin token')`;
  add(
    "activity_sign_in",
    "INSERT ON sessions",
    "true",
    by,
    "'signed in with ' || new.way || ' in ' || new.name",
  );
}
