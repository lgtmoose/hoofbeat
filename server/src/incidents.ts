// Incidents that people write for the public status page. Nothing here is written or shown by itself.
import { isDeepStrictEqual } from "node:util";
import { BadInput } from "./ingest.ts";
import { may, type User } from "./people.ts";
import { check, fromText, refusal, type Fields, type Shape } from "./setup.ts";
import type { Store } from "./store.ts";
import { html, html as xml, page, redirect, type Html, type Page } from "./web.ts";

const STATES = {
  investigating: "Investigating",
  identified: "Identified",
  "fixed-and-watching": "Fixed, and watching",
  resolved: "Resolved",
};
/** Anybody can ask for the status page and the feed, so all of it stays small. */
const MAX_OPEN = 10;
const MAX_PAST = 20;
const MAX_UPDATES = 30;
const MAX_AFFECTED = 50;
export const PAST_DAYS = 14;

interface Update {
  time: number;
  /** When a correction said that this one ended it. */
  ended?: number | undefined;
  state: keyof typeof STATES;
  text: string;
}
interface Incident {
  id: number;
  title: string;
  /** When it ended. */
  resolved: number | null;
  /** The public names that its jobs have now. */
  affects: string[];
  /** Oldest first. None is ever removed, so each keeps its number. */
  updates: Update[];
}

export const INCIDENT = {
  title: { type: "string", maxLength: 150, description: "Everybody can read it" },
  affects: {
    type: ["array", "null"],
    items: { type: "string" },
    maxLength: 100,
    description: "Public names of jobs and checks. Null is none",
  },
  text: { type: "string", maxLength: 2000, description: "Everybody can read it" },
  state: { type: "string", enum: Object.keys(STATES), description: "resolved ends it" },
} satisfies Shape;
export const CHANGE: Shape = {
  ...INCIDENT,
  update: {
    type: "integer",
    minimum: 1,
    description: "The update to correct: 1 is the oldest. Without it, text and state are a new one",
  },
};

const find = (store: Store, rest: string, ...values: (string | number | null)[]) =>
  store
    .rows(
      `SELECT id, title, resolved, updates, (
         SELECT json_group_array(DISTINCT public) FROM jobs
         WHERE public IS NOT NULL AND id IN (SELECT value FROM json_each(affects))) AS affects
       FROM incidents ${rest}`,
      ...values,
    )
    .map((row) => ({
      ...(row as unknown as Incident),
      affects: JSON.parse(String(row["affects"])) as string[],
      updates: JSON.parse(String(row["updates"])) as Update[],
    }));
export const list = (store: Store, limit: number) => find(store, "ORDER BY id DESC LIMIT ?", limit);

function incidentOf(store: Store, id: number): Incident {
  const [found] = find(store, "WHERE id = ?", id);
  if (!found) throw new BadInput(`There is no incident ${id}.`, 404);
  return found;
}

/** What everybody may see, newest first. */
export function shown(store: Store, now: number) {
  const past = "WHERE resolved > ? ORDER BY resolved DESC, id DESC LIMIT ?";
  return {
    open: find(store, "WHERE resolved IS NULL ORDER BY id DESC LIMIT ?", MAX_OPEN),
    past: find(store, past, now - PAST_DAYS * 86_400_000, MAX_PAST),
  };
}

/** The public names of what is broken now in an open alert. */
export const affectedBy = (store: Store, alert: number) =>
  store
    .rows(
      `SELECT DISTINCT public FROM jobs WHERE public IS NOT NULL
         AND state ->> 'status' IN ('late', 'failing') AND id IN (
           SELECT job FROM changes JOIN alerts ON alerts.id = alert
           WHERE alert = ? AND closed IS NULL)
       LIMIT ?`,
      alert,
      MAX_AFFECTED,
    )
    .map((row) => String(row["public"]));

/** The numbers of the jobs with these public names, which can get other names later. */
function idsOf(store: Store, names: string[], id = 0) {
  if (names.length > MAX_AFFECTED)
    throw new BadInput(`An incident can affect ${MAX_AFFECTED} jobs at most.`);
  const ids = names.flatMap((name) => {
    const found = store.rows("SELECT id FROM jobs WHERE public = ?", name);
    if (!found.length) throw new BadInput(`Nothing has the public name "${name}".`);
    return found.map((row) => row["id"]);
  });
  // Whoever chose these didn't see the ones that are hidden now.
  const hidden = store.rows(
    `SELECT value AS id FROM incidents, json_each(affects) JOIN jobs ON jobs.id = value
     WHERE incidents.id = ? AND public IS NULL`,
    id,
  );
  return JSON.stringify([...ids, ...hidden.map((row) => row["id"])]);
}

/** What a form shows. Saved from an old page, it would take back what somebody else did meanwhile. */
const seenOf = ({ title, affects, updates }: Incident, update = 0) =>
  JSON.stringify(updates[update - 1] ?? [title, affects]);

/** Adds an incident, or changes the one with this `id`. `given` went through `check()`. */
export const save = (store: Store, given: Fields, now: number, id?: number, seen?: string | null) =>
  store.write(() => {
    const { title, affects, update, text, state } = given as Partial<
      Omit<Incident, "updates"> & Update & { update: number }
    >;
    const before = id === undefined ? undefined : incidentOf(store, id);
    const updates = before?.updates ?? [];
    const latest = updates.at(-1);
    // A form that is sent twice adds one update, or one incident.
    const isSame = (one: Update | undefined) =>
      one?.text === text && one?.state === state && (one?.time ?? 0) > now - 60_000;
    const isAgain = !update && isSame(latest);
    const jobs = affects === undefined ? null : idsOf(store, affects ?? [], id);
    const [twin] = before
      ? []
      : find(
          store,
          "WHERE title = ? AND affects = coalesce(?, '[]') ORDER BY id DESC LIMIT 1",
          String(title),
          jobs,
        );
    if (twin?.updates.length === 1 && isSame(twin.updates[0])) return twin;
    const at = update ? update - 1 : updates.length;
    const old = updates[at];
    if (update && !old) throw new BadInput(`There is no update ${update}.`, 404);
    // Sent twice, it is done already.
    const isDone = old
      ? isDeepStrictEqual([old.text, old.state], [text, state])
      : before &&
        isDeepStrictEqual([before.title, new Set(before.affects)], [title, new Set(affects ?? [])]);
    if (seen && before && isDone) return before;
    const about = text === undefined ? 0 : (update ?? updates.length);
    if (seen && before && !isAgain && seen !== seenOf(before, about))
      throw new BadInput("Somebody else has changed this meanwhile. Look at it again first.", 409);
    if ((text ?? state) !== undefined && !isAgain) {
      // When it ended is when somebody says so.
      const isEnd = old && old.state !== "resolved" && state === "resolved";
      const next = { time: now, ...old, ...(text && { text }), ...(state && { state }) };
      if (isEnd) next.ended = now;
      else if (next.state !== "resolved") delete next.ended;
      if (!next.text || !next.state) throw new BadInput("A new update needs a text and a state.");
      updates[at] = next as Update;
    }
    if (updates.length > MAX_UPDATES)
      throw new BadInput(`An incident can have ${MAX_UPDATES} updates at most.`, 409);
    if (updates.slice(0, -1).some((one) => one.state === "resolved"))
      throw new BadInput("Nothing comes after the update that resolves it. Correct that one.", 409);
    const last = updates.at(-1);
    const [row] = store.rows("SELECT count(*) AS open FROM incidents WHERE resolved IS NULL");
    const opens = (!latest || latest.state === "resolved") && last?.state !== "resolved";
    if (opens && Number(row?.["open"]) >= MAX_OPEN)
      throw new BadInput(`${MAX_OPEN} incidents are open. Resolve one of them first.`, 409);
    const { lastInsertRowid } = store.run(
      id === undefined
        ? "INSERT INTO incidents (title, affects, updates, resolved, id) VALUES (?, coalesce(?, '[]'), ?, ?, ?)"
        : `UPDATE incidents SET title = coalesce(?, title), affects = coalesce(?, affects),
             updates = ?, resolved = ? WHERE id = ?`,
      title ?? null,
      jobs,
      JSON.stringify(updates),
      last?.state === "resolved" ? (last.ended ?? last.time) : null,
      id ?? null,
    );
    return incidentOf(store, id ?? Number(lastInsertRowid));
  });

export const remove = (store: Store, id: number) =>
  store.write(() => {
    incidentOf(store, id);
    store.run("DELETE FROM incidents WHERE id = ?", id);
  });

/** One incident on the status page. */
export const card = (one: Incident, ago: (time: number) => Html, canChange: boolean) =>
  html`<section class="card ${one.resolved && "answered"}" id="incident-${one.id}">
    <div class="row">
      <h2>${one.title}</h2>
      ${canChange && html`<a href="/incidents/${one.id}">Update or correct it</a>`}
    </div>
    ${one.affects.length > 0 && html`<small>Affects ${one.affects.join(", ")}</small>`}
    <ul>
      ${one.updates.toReversed().map(
        ({ time, ended = time, state, text }) =>
          html`<li>
            <strong>${STATES[state]}</strong> <small>${ago(ended)}</small>
            <p class="written">${text}</p>
          </li>`,
      )}
    </ul>
  </section>`;

/** An Atom feed. Each update is an entry of its own, or readers wouldn't tell about the later ones. */
export function feed(store: Store, { origin, host }: URL, now: number): string {
  const { open, past } = shown(store, now);
  const entries = [...open, ...past]
    .flatMap((one) =>
      one.updates
        .map((update, index) => ({ ...one, ...update, time: update.ended ?? update.time, index }))
        .reverse(),
    )
    .sort((a, b) => b.time - a.time)
    .slice(0, 50);
  const iso = (time = 0) => new Date(time).toISOString();
  const { text } = xml`<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>Incidents of ${host}</title><author><name>${host}</name></author>
<id>${origin}/status</id><updated>${iso(entries[0]?.time)}</updated>
<link href="${origin}/status"/><link rel="self" href="${origin}/status.xml"/>
${entries.map(
  ({ id, index, title, state, time, affects, text: words }) => xml`<entry>
<title>${STATES[state]}: ${title}</title><updated>${iso(time)}</updated>
<id>${origin}/status#incident-${id}-${index + 1}</id><link href="${origin}/status#incident-${id}"/>
<content>${words}${affects.length > 0 && `\n\nAffects ${affects.join(", ")}`}</content>
</entry>
`,
)}</feed>`;
  // XML has no way to write any other character.
  return text.replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "");
}

/** The page that writes an incident, or changes one. `undefined` means there is no such incident. */
export async function incidentPage(
  store: Store,
  user: User,
  id: number | undefined,
  alert: number,
  form: URLSearchParams | undefined,
  now: number,
): Promise<Page | undefined> {
  if (!may(user, "member")) return redirect("/status");
  const [incident] = id === undefined ? [] : find(store, "WHERE id = ?", id);
  if (id !== undefined && !incident) return undefined;
  if (form)
    try {
      if (incident && form.get("action") === "delete") {
        await remove(store, incident.id);
        return redirect("/status?done=deleted");
      }
      const sent = fromText(CHANGE, form);
      const names = form.getAll("affects");
      // A box that isn't ticked isn't sent.
      if (form.has("title")) sent["affects"] = names.length ? names : null;
      // A browser sends two characters for a new line, but counts one.
      if (typeof sent["text"] === "string") sent["text"] = sent["text"].replaceAll("\r\n", "\n");
      const needed = incident ? [] : ["title", "text", "state"];
      await save(
        store,
        check(incident ? CHANGE : INCIDENT, needed, sent),
        now,
        id,
        form.get("seen"),
      );
      return redirect("/status?done=saved");
    } catch (error) {
      const body = html`<p role="alert" class="bad">${refusal(error)}</p>
        <p>Nothing was published. This is what you wrote:</p>
        <pre>${form.get("text") ?? form.get("title")}</pre>`;
      return page({ heading: "This can't be published", body, user, at: "/status", status: 400 });
    }

  const drafted = affectedBy(store, alert);
  const cause = drafted.length > 1 ? "several services" : drafted[0];
  const about = () => {
    const chosen = incident?.affects ?? drafted;
    const names = store.rows(
      "SELECT DISTINCT public FROM jobs WHERE public IS NOT NULL ORDER BY 1",
    );
    const box = (name: string) =>
      html`<label class="actions"
        ><input
          type="checkbox"
          name="affects"
          value="${name}"
          ${chosen.includes(name) && "checked"}
        />
        ${name}</label
      >`;
    return html`<label class="all"
        >Title
        <input
          name="title"
          value="${incident?.title ?? (cause && `Problem with ${cause}`)}"
          required
          maxlength="150"
      /></label>
      ${names.length > 0 && html`<div class="all actions" role="group" aria-label="Affects">Affects: ${names.map((row) => box(String(row["public"])))}</div>`}`;
  };
  const update = (text: string, chosen: string) =>
    html`<label class="all"
        >Text <textarea name="text" rows="4" required maxlength="2000">${text}</textarea>
      </label>
      <label
        >State
        <select name="state">
          ${Object.entries(STATES).map(([name, words]) => html`<option value="${name}" ${name === chosen && "selected"}>${words}</option>`)}
        </select></label
      >`;
  const write = (parts: Html, words: string) =>
    html`<form method="post" class="fields">
      ${parts}
      <div class="all"><button>${words}</button></div>
    </form>`;
  const seen = (number = 0) =>
    incident && html`<input type="hidden" name="seen" value="${seenOf(incident, number)}" />`;
  const fold = (name: string, parts: Html) =>
    html`<details class="part">
      <summary>${name}</summary>
      ${parts}
    </details>`;
  const last = incident?.updates.at(-1);
  const body = html`<p class="muted">
      Everybody can read this on the <a href="/status">status page</a>.
    </p>
    ${!last && write(html`${about()} ${update("", "investigating")}`, "Publish")}
    ${last && !incident?.resolved && write(html`${seen(incident?.updates.length)} ${update("", last.state)}`, "Publish an update")}
    ${
      last &&
      html`<h2>Correct it</h2>
        ${fold("Title and what it affects", write(html`${seen()} ${about()}`, "Save"))}`
    }
    ${incident?.updates
      .map(({ time, state, text }, index) =>
        fold(
          `${STATES[state]}, ${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`,
          write(
            html`<input type="hidden" name="update" value="${index + 1}" /> ${seen(index + 1)}
              ${update(text, state)}`,
            "Save",
          ),
        ),
      )
      .reverse()}
    ${last && may(user, "admin") && fold("Delete this incident", html`<form method="post"><button name="action" value="delete" class="danger">Delete</button></form>`)}`;
  return page({ heading: incident?.title ?? "Write an incident", body, user, at: "/status" });
}
