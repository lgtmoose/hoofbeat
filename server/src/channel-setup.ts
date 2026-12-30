// Channels that admins add on the Channels page or over the API, next to those of the environment
// variables. Each is stored in the terms of those variables, so both go through the same code.
import { filterOf, item, items, tabs } from "./frame.ts";
import { channelsFrom, type Alerts, type Channel } from "./alerts.ts";
import { SERVICES, type Send } from "./channels.ts";
import { safeFetch } from "./checks.ts";
import { BadInput } from "./ingest.ts";
import type { User } from "./people.ts";
import { check, fromText, projectOf, refusal, type Fields, type Shape } from "./setup.ts";
import type { Store } from "./store.ts";
import { html, page, redirect, type Html, type Page } from "./web.ts";

type Settings = Record<string, string>;

const nameOf = (kind: string, setting: string) =>
  `HOOFBEAT_${kind}_${setting}`.replaceAll(" ", "_").toUpperCase();

/** What each kind needs, and what that is. */
export const KINDS: Record<string, Settings> = {
  slack: { token: "a bot token with chat:write", channel: "such as #alerts. Invite the bot first" },
  email: { to: "one address" },
  webhook: { url: "where it is sent", secret: "signs each message" },
  ...Object.fromEntries(
    SERVICES.map(({ name, settings }) => [
      name,
      Object.fromEntries(
        Object.entries(settings).map(([variable, [, words, usual]]) => [
          variable.slice(nameOf(name, "").length).toLowerCase(),
          usual === undefined ? words : `${words}. It can be left out`,
        ]),
      ),
    ]),
  ),
};
/** The only settings that are shown again. The others are secret. */
const OPEN = ["channel", "to", "chat"];

export const CHANNEL: Shape = {
  name: { type: "string", maxLength: 60, description: "It can't be changed later" },
  kind: { type: "string", enum: Object.keys(KINDS), description: "Needed for a new one" },
  settings: {
    type: "object",
    additionalProperties: { type: "string" },
    description: `All of them, because they replace the old ones. They are secret: an answer only has the Slack channel, address or chat, under "to". ${Object.entries(
      KINDS,
    )
      .map(([kind, all]) => `${kind}: ${Object.keys(all).join(", ")}`)
      .join(". ")}`,
  },
  envs: {
    type: ["array", "null"],
    items: { type: "string" },
    maxLength: 200,
    description: "Only what happens in these environments. Null is all",
  },
  jobs: {
    type: ["array", "null"],
    items: { type: "string" },
    maxLength: 200,
    description:
      "Only alerts about these jobs and checks, by name. Null is all, and also errors that get an alert of their own",
  },
  project: {
    type: ["string", "integer", "null"],
    description: "Only what happens in this project, by name or number. Null is all",
  },
};

interface Row {
  id: number;
  name: string;
  kind: string;
  settings: string;
  /** When it got these settings. */
  changed: number;
  envs: string | null;
  jobs: string | null;
  project: number | null;
}

export type ChannelSetup = ReturnType<typeof channelSetup>;

/** Adds the stored channels to `alerts`, and keeps them the same from then on. */
export function channelSetup(
  store: Store,
  alerts: Alerts,
  env: Record<string, string | undefined> = {},
  send: Send = safeFetch(false),
) {
  const fixed = alerts.channels.map(({ name }) => name);
  const rows = () => store.rows("SELECT * FROM channels ORDER BY id") as unknown as Row[];

  function make(name: string, kind: string, settings: Settings): Channel {
    const known = Object.keys(KINDS[kind] ?? {});
    const other = Object.keys(settings).find((one) => !known.includes(one));
    if (other !== undefined)
      throw new BadInput(`"${other.slice(0, 50)}" is no setting of ${kind}: ${known.join(", ")}.`);
    if (!Object.values(settings).some((value) => value.trim()))
      throw new BadInput(`This needs its settings: ${known.join(", ")}.`);
    const { url } = settings;
    if (kind === "webhook" && url && !(/^\s*https?:\/\//i.test(url) && URL.canParse(url)))
      throw new BadInput("url must be an address with https:// or http://.");
    const given: Record<string, string | undefined> = Object.fromEntries(
      Object.entries(settings).map(([one, value]) => [nameOf(kind, one), value.trim()]),
    );
    if (kind === "email")
      for (const one of ["HOOFBEAT_SMTP_URL", "HOOFBEAT_EMAIL_FROM"]) given[one] = env[one];
    let made: Channel[];
    try {
      made = channelsFrom(given, undefined, send);
    } catch (error) {
      const said = (error as Error).message.replace(/^.*Also set/, "This also needs");
      throw new BadInput(known.reduce((text, one) => text.replace(nameOf(kind, one), one), said));
    }
    const [channel] = made;
    if (!channel || made.length > 1) throw new BadInput("Each address needs a channel of its own.");
    return { ...channel, name };
  }

  /** Why a stored channel can't be used, by name. */
  const broken = new Map<string, string>();
  // A copy of the data, such as to practise a restore, must not alert anybody.
  const choice = env["HOOFBEAT_PAGE_CHANNELS"]?.trim().toLowerCase() || "true";
  if (!["true", "false"].includes(choice))
    throw new Error("HOOFBEAT_PAGE_CHANNELS must be true or false.");
  const isOff = choice === "false";
  const replace = (name: string, channel?: Channel) => {
    const others = alerts.channels.filter((one) => one.name !== name);
    if (channel && isOff) broken.set(name, "HOOFBEAT_PAGE_CHANNELS=false turns it off");
    alerts.channels = channel && !isOff ? [...others, channel] : others;
  };
  /** Uses a channel as it is stored. */
  function load({ name, kind, settings }: Row) {
    let channel: Channel;
    try {
      channel = make(name, kind, JSON.parse(settings) as Settings);
    } catch (error) {
      // Such as when the mail server isn't set any more. It must not keep Hoofbeat from starting.
      const why = (error as Error).message;
      broken.set(name, why);
      console.error(`The channel ${name} can't send alerts:`, why);
      channel = { name, isBroken: true, send: () => Promise.reject(new Error(why)) };
    }
    replace(name, channel);
  }
  rows().forEach(load);

  /** Replaces a channel together with what `work` stores, so no message comes in between. */
  async function change<T>(work: (swap: typeof replace) => T): Promise<T> {
    let changed: string | undefined;
    try {
      return await store.write(() =>
        work((name, channel) => {
          changed = name;
          replace(name, channel);
        }),
      );
    } catch (error) {
      // The disk may be full. Then nothing was stored.
      const row = rows().find(({ name }) => name === changed);
      if (row) load(row);
      else if (changed) replace(changed);
      throw error;
    }
  }

  const view = ({ settings, changed: _, envs, jobs, project, ...row }: Row) => {
    const all = JSON.parse(settings) as Settings;
    return {
      ...row,
      to: OPEN.map((one) => all[one]).find(Boolean) ?? null,
      envs: JSON.parse(envs ?? "null") as string[] | null,
      jobs: JSON.parse(jobs ?? "null") as string[] | null,
      project,
    };
  };
  const list = () => rows().map(view);
  const rowOf = (id: number): Row => {
    const found = rows().find((row) => row.id === id);
    if (!found) throw new BadInput(`There is no channel ${id}.`, 404);
    return found;
  };

  const sorted = (settings: Settings) =>
    JSON.stringify(
      Object.entries(settings)
        .map(([one, value]) => `${one} ${value.trim()}`)
        .sort(),
    );

  /** Adds a channel, or changes the one with this name. `given` went through `check()`. */
  async function save(given: Fields, isNew = false) {
    const name = given["name"] as string;
    return change((swap) => {
      const old = rows().find((row) => row.name.toLowerCase() === name.toLowerCase());
      if (old && isNew) throw new BadInput("There is a channel with this name already.");
      if (/^email /i.test(name) || [...fixed, ...Object.keys(KINDS)].includes(name.toLowerCase()))
        throw new BadInput("This name is kept for a channel of the environment variables.");
      const kind = (given["kind"] ?? old?.kind) as string | undefined;
      if (!kind) throw new BadInput("This needs a kind.");
      const settings = (given["settings"] ?? {}) as Settings;
      // The same ones again, such as from a script, change nothing.
      const isOther =
        kind !== old?.kind ||
        (given["settings"] !== undefined && sorted(settings) !== sorted(JSON.parse(old.settings)));
      const made = isOther ? make(old?.name ?? name, kind, settings) : undefined;
      const pick = (field: "envs" | "jobs") => {
        const all = given[field];
        if (all === undefined) return old?.[field] ?? null;
        return all === null ? null : JSON.stringify(all);
      };
      const place = given["project"];
      let project = old?.project ?? null;
      if (place === null) project = null;
      // One that was deleted since can stay.
      else if (place !== undefined && place !== project) project = projectOf(store, place).id;
      store.run(
        `INSERT INTO channels (name, kind, settings, changed, envs, jobs, project) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET kind = excluded.kind, settings = excluded.settings, changed = excluded.changed,
           envs = excluded.envs, jobs = excluded.jobs, project = excluded.project`,
        old?.name ?? name,
        kind,
        isOther ? JSON.stringify(settings) : (old?.settings ?? ""),
        isOther ? Date.now() : (old?.changed ?? 0),
        pick("envs"),
        pick("jobs"),
        project,
      );
      // A thread of the old settings means nothing to the new ones, but an incident has a key of ours.
      if (made && !(made.reserve && kind === old?.kind))
        store.run("DELETE FROM threads WHERE channel = ?", old?.name ?? name);
      // It has nothing to do with a removed channel of this name, whose sent messages stay listed.
      if (!old)
        store.run(
          `DELETE FROM deliveries WHERE channel = ? AND (done IS NULL
             OR alert IN (SELECT id FROM alerts WHERE closed IS NULL))`,
          name,
        );
      // What the old settings were refused for doesn't hold up the new ones.
      if (old && made)
        store.run(
          `UPDATE deliveries SET next = created, attempts = 0, error = NULL
           WHERE channel = ? AND done IS NULL`,
          old.name,
        );
      const row = rows().find((one) => one.name === (old?.name ?? name)) as Row;
      if (made) {
        broken.delete(made.name);
        swap(made.name, made);
      }
      return { channel: view(row), created: !old };
    });
  }

  async function remove(id: number) {
    const { name } = rowOf(id);
    await change((swap) => {
      store.run("DELETE FROM channels WHERE id = ?", id);
      swap(name);
    });
  }

  const test = async (id: number) => alerts.test(rowOf(id).name);

  /** `params` are of the address. A new channel belongs to what is chosen there. */
  function show(
    user: User,
    params: URLSearchParams,
    kind: string | null,
    problem?: string,
    sent?: URLSearchParams,
  ): Page {
    const projects = store.projects();
    const { env = "", project: wanted } = filterOf(params);
    const place = String(projects.find(({ id }) => id === wanted)?.id ?? "");
    const failing = alerts.failing();
    const chosen = Object.hasOwn(KINDS, kind ?? "") ? KINDS[kind ?? ""] : undefined;
    const lines = (name: string, words: string, all: string) =>
      html`<label class="all"
        >${words}
        <textarea name="${name}" rows="2" spellcheck="false">${all}</textarea>
      </label>`;
    const settings = (all: Settings, isNeeded: boolean) =>
      Object.entries(all).map(
        ([name, words]) =>
          html`<label class="all"
            >${name}: ${words}
            <input
              name="set-${name}"
              autocomplete="off"
              spellcheck="false"
              ${isNeeded && !words.endsWith("left out") && html`required`}
          /></label>`,
      );
    const hears = (envs: string, jobs: string, project: string) => {
      const isGone = project && !projects.some(({ id }) => String(id) === project);
      const all = [...projects, ...(isGone ? [{ id: project, name: "a deleted project" }] : [])];
      return html`${lines("envs", "Only these environments, one on each line", envs)}
      ${lines("jobs", "Only alerts about these jobs and checks, one name on each line", jobs)}
      ${
        all.length > 1 &&
        html`<label class="all"
          >Project
          <select name="project">
            <option value="">All</option>
            ${all.map(({ id, name }) => html`<option value="${id}" ${String(id) === project && html`selected`}>${name}</option>`)}
          </select></label
        >`
      }`;
    };
    const about = ({ envs, jobs, project }: ReturnType<typeof view>): Html => {
      const owner = projects.find(({ id }) => id === project)?.name ?? "a deleted project";
      const parts = [
        jobs ? `alerts about ${jobs.join(", ")}` : "everything",
        envs && `in ${envs.join(", ")}`,
        project !== null && `of ${owner}`,
      ];
      return html`Hears ${parts.filter(Boolean).join(" ")}.`;
    };
    const unheard = alerts.unheard();
    const some = unheard.slice(0, 10).map(({ name, env }) => `${name} (${env})`);
    const body = html`${problem && html`<p role="alert" class="bad">${problem}</p>`}
      ${
        unheard.length > 0 &&
        html`<p class="bad">
          No channel hears about:
          ${some.join(", ")}${unheard.length > some.length && `, and ${unheard.length - some.length} more`}.
        </p>`
      }
      ${items([
        ...fixed.map((name) => item(name, "Hears everything. Set with environment variables.")),
        ...list().map((one) => {
          const refused = failing.find(({ channel }) => channel === one.name);
          const trouble = broken.get(one.name) ?? refused?.error;
          return item(
            html`<strong class="${trouble ? "bad" : "good"}">${one.name}</strong>`,
            html`${one.kind}${one.to && ` to ${one.to}`}. ${about(one)}`,
            html`<form method="post">
              <input type="hidden" name="id" value="${one.id}" />
              <button name="action" value="test" class="quiet">Send a test</button>
            </form>`,
            html`${trouble && html`<p class="bad">It can't send alerts: ${trouble}</p>`}
              <details>
                <summary>Change or remove it</summary>
                <form method="post" class="fields">
                  <input type="hidden" name="id" value="${one.id}" />
                  ${hears(one.envs?.join("\n") ?? "", one.jobs?.join("\n") ?? "", String(one.project ?? ""))}
                  <p class="all">
                    To replace the settings, fill in all of them. The old ones are not shown.
                    ${one.kind === "pagerduty" && "Resolve open incidents by hand before you remove this or give another key."}
                  </p>
                  ${settings(KINDS[one.kind] ?? {}, false)}
                  ${
                    refused &&
                    refused.waiting > 0 &&
                    html`<p class="all">
                      Messages that wait for it: ${refused.waiting}. With new settings they are
                      sent. If you remove it, they are not, also not to other channels.
                    </p>`
                  }
                  <div class="all actions">
                    <button name="action" value="change">Save</button>
                    <button name="action" value="delete" class="danger">Remove it</button>
                  </div>
                </form>
              </details>`,
          );
        }),
      ])}
      ${
        !alerts.channels.length &&
        html`<section class="empty">
          <h2>No channel yet, so nobody is told</h2>
          <p>A channel is where Hoofbeat sends alerts to. Choose one below.</p>
        </section>`
      }
      <h2 id="new">New channel</h2>
      ${tabs(
        "Kind",
        Object.keys(KINDS).map((one) => ({
          to: `/channels?kind=${one}#new`,
          words: one,
          here: one === kind,
        })),
      )}
      ${
        chosen &&
        html`<form method="post" class="fields">
          <input type="hidden" name="kind" value="${kind}" />
          <label class="all"
            >Name <input name="name" required maxlength="60" value="${sent?.get("name")}"
          /></label>
          ${settings(chosen, true)}
          ${hears(sent?.get("envs") ?? env, sent?.get("jobs") ?? "", sent?.get("project") ?? place)}
          <button name="action" value="add">Add</button>
        </form>`
      }
      <p class="muted">
        A channel for some jobs hears about an error only in the alert of such a job. An error that
        gets an alert of its own goes to the channels for all jobs.
      </p>`;
    const actions = html`<a class="button" href="#new">New channel</a>`;
    const status = problem ? 400 : 200;
    return page({ heading: "Channels", body, actions, user, at: "/channels", status });
  }

  async function answer(user: User, params: URLSearchParams, form?: URLSearchParams) {
    if (!form) return show(user, params, params.get("kind"));
    const action = form.get("action");
    const id = Number(form.get("id"));
    try {
      if (action === "test") {
        const said = Object.values(await test(id))[0];
        if (said !== "sent")
          throw new BadInput(`The test was refused: ${said ?? broken.get(rowOf(id).name)}`);
        return redirect("/channels?done=sent");
      }
      if (action === "delete") {
        await remove(id);
        return redirect("/channels?done=deleted");
      }
      const given = fromText(CHANNEL, form);
      // As text, it could be the name of another one.
      if (given["project"]) given["project"] = Number(given["project"]);
      if (action === "change") given["name"] = rowOf(id).name;
      const filled = [...form].filter(([name, value]) => name.startsWith("set-") && value.trim());
      if (filled.length || action === "add")
        given["settings"] = Object.fromEntries(
          filled.map(([name, value]) => [name.slice(4), value.trim()]),
        );
      await save(check(CHANNEL, ["name"], given), action === "add");
    } catch (error) {
      return show(
        user,
        params,
        form.get("kind"),
        refusal(error),
        action === "add" ? form : undefined,
      );
    }
    return redirect("/channels?done=saved");
  }

  return { fixed, list, save, remove, test, answer };
}
