// The People page, where admins say who may do what, and the page with somebody's own passkeys,
// sessions and tokens.
import type { IncomingMessage } from "node:http";
import { facts, item, items, pages, table } from "./frame.ts";
import type { Passkeys } from "./passkeys.ts";
import * as people from "./people.ts";
import type { Kind, Own, Person, Role, User, Ways } from "./people.ts";
import { check, fromText, refusal } from "./setup.ts";
import type { Store } from "./store.ts";
import { html, page, redirect, type Html, type Page } from "./web.ts";

const PAGE = 100;
const CAN: Record<Role, string> = {
  reader: "sees everything and changes nothing",
  member: "sees everything, changes all but people, projects and keys, and deletes nothing",
  admin: "does everything",
};

const roles = (chosen: Role) =>
  html`<label
    >Role
    <select name="role">
      ${people.ROLES.map((role) => html`<option ${role === chosen && html`selected`}>${role}</option>`)}
    </select></label
  >`;
const button = (action: string, words: string, look = "quiet") =>
  html`<button name="action" value="${action}" class="${look}">${words}</button>`;
/** A secret that was just made. */
const copy = (words: string, secret: string) =>
  html`<section class="card answered">
    <strong>${words}</strong>
    <pre>${secret}</pre>
  </section>`;
const wrong = (problem?: string) => problem && html`<p role="alert" class="bad">${problem}</p>`;

export function peoplePages(
  store: Store,
  { mail, github }: Ways,
  origin: string,
  clock: () => number,
  { ago, soon }: { ago: (time: number) => Html; soon: (time: number) => Html },
  keys: Passkeys,
) {
  /** `link` is one that was just made. */
  function list(user: User, problem?: string, link?: string): Page {
    const row = ({ id, name, email, role, created }: Person) => {
      const hidden = html`<input type="hidden" name="id" value="${id}" />`;
      const has = people.OWN.map((kind) => `${kind}: ${people.ownOf(store, kind, { id }).length}`);
      return item(
        name,
        html`${email}, added ${ago(created)}. ${has.join(", ")}`,
        html`<form method="post" class="actions">
          ${hidden} ${roles(role)} ${button("role", "Change")}
          ${button("link", "Make a sign-in link")}
        </form>`,
        html`<details>
          <summary>End access</summary>
          <form method="post">
            ${hidden}
            <p>
              Both sign ${name} out, and end their links, passkeys and tokens at once.
              ${(mail ?? github) && "Only a removed person can't come back by mail or with GitHub."}
            </p>
            ${button("end", "End all of these", "danger")}
            ${button("remove", "Remove the person", "danger")}
          </form>
        </details>`,
      );
    };
    const all = people.people(store);
    const body = html`${wrong(problem)}
      ${link && copy("Give this link to nobody else. It signs them in once, within 24 hours, and is not shown again.", link)}
      ${items(all.map(row))}
      ${
        !all.length &&
        html`<section class="empty">
          <h2>Nobody yet</h2>
          <p>Everybody who signs in uses the admin token. Add the people of your team below.</p>
        </section>`
      }
      <h2 id="new">${mail ? "Invite somebody" : "Add somebody"}</h2>
      <form method="post" class="fields">
        <label>Name <input name="name" required maxlength="60" /></label>
        <label>Email address <input name="email" type="email" required maxlength="254" /></label>
        ${roles("member")} ${button("add", mail ? "Invite" : "Add", "")}
      </form>
      <p class="muted">
        ${mail && "The link in an invitation works once, for 7 days."}
        ${github && "GitHub lets somebody in if this is an email address that they verified there."}
        The admin token still signs in as an admin.
      </p>
      ${
        !mail &&
        html`<p class="muted">
          No mail is set up, so you get a sign-in link for each person, to give to them yourself.
          With it they can add a passkey, and then need no more links. The settings
          HOOFBEAT_SMTP_URL and HOOFBEAT_EMAIL_FROM make Hoofbeat mail invitations.
        </p>`
      }
      <h2>What each role does</h2>
      ${facts(people.ROLES.map((role) => [role, CAN[role]]))}`;
    const actions = html`<a class="button" href="#new">${mail ? "Invite" : "Add"} somebody</a>`;
    const status = problem ? 400 : 200;
    return page({ heading: "People", body, actions, user, at: "/people", status });
  }

  async function change(user: User, form: URLSearchParams): Promise<Page> {
    const action = form.get("action");
    const id = Number(form.get("id"));
    const read = (needed: string[]) =>
      check(people.PERSON, needed, fromText(people.PERSON, form), { email: "The email address" });
    try {
      if (action === "remove") await people.removePerson(store, id);
      if (action === "end") await people.endAll(store, id);
      if (action === "role") await people.setRole(store, id, read(["role"])["role"]);
      if (action === "link")
        return list(
          user,
          undefined,
          await people.makeLink(store, id, origin, clock(), user.session),
        );
      if (action === "add") {
        const added = await people.addPerson(store, read(["name", "email", "role"]), clock());
        let problem: string | undefined;
        try {
          if (mail) await people.sendLink(store, mail, added, origin, clock());
        } catch (error) {
          problem = `${added.name} was added, but got no invitation. ${people.mailError(error)}`;
        }
        if (!mail || problem)
          return list(
            user,
            problem,
            await people.makeLink(store, added.id, origin, clock(), user.session),
          );
      }
    } catch (error) {
      return list(user, refusal(error));
    }
    return redirect("/people");
  }

  /** What somebody has of one kind, each with a button that ends it. */
  const own = (user: User, kind: Kind, words: string, about: (one: Own) => Html | false) =>
    items(
      people.ownOf(store, kind, user).map((one) =>
        item(
          html`<strong>${one.name}</strong> ${about(one)}`,
          html`${one.way ? `${one.who} signed in with ${one.way}` : "Added"} ${ago(one.created)},
          ${one.used ? html`last used ${ago(one.used)}` : "never used"}`,
          html`<form method="post">
            <input type="hidden" name="id" value="${one.id}" />
            <input type="hidden" name="kind" value="${kind}" />
            ${button("remove", words, "danger")}
          </form>`,
        ),
      ),
    );

  /** `fresh` is a token that was just made. */
  function account(user: User, problem?: string, fresh?: string): Page {
    const body = html`${wrong(problem)}
      <p>Your role is <strong>${user.role}</strong>, which ${CAN[user.role]}.</p>
      ${fresh && copy("Copy the new token now. It is not shown again.", fresh)}
      ${user.id ? personal(user) : html`<p>You use the admin token. To have passkeys and tokens, <a href="/people">add yourself</a>, and sign in as that person.</p>`}
      <h2>${user.id ? "Your sessions" : "Sessions with the admin token"}</h2>
      <p>One ends after 30 days, or after 14 days without a visit.</p>
      ${own(user, "sessions", "End", ({ id }) => id === user.session && html`<span class="tag">this one</span>`)}
      <form method="post">${button("end-others", "End all others")}</form>`;
    const status = problem ? 400 : 200;
    return page({ heading: user.name, body, user, at: "/account", status, script: !!user.id });
  }

  // The admin token is nobody's own, and only people have passkeys and tokens.
  const personal = (user: User) =>
    html`<h2>Your passkeys</h2>
      <p>
        A passkey signs you in with your finger, your face, the PIN of your device or a security
        key. There is nothing to type, and nothing that another site could steal. To add one, open
        ${origin} in a browser of 2025 or later, with JavaScript.
        ${origin.startsWith("http:") && "Without HTTPS, that only works on localhost."}
      </p>
      ${own(user, "passkeys", "Remove", () => false)}
      ${keys.form(
        "/account",
        html`<input type="hidden" name="action" value="passkey" />
          <label>Name <input name="name" required maxlength="60" placeholder="Phone" /></label>
          <button>Add a passkey</button>`,
      )}
      <h2>Your tokens</h2>
      <p>
        For scripts, at <code>${origin}/api/v1</code>, and for coding agents, at
        <code>${origin}/mcp</code>. What they do is shown under your name, and they can never do
        more than you.
      </p>
      ${own(user, "tokens", "Revoke", ({ access }) => html`<span class="tag">${access === "role" ? "your role" : access}</span>`)}
      <h2>New token</h2>
      <form method="post" class="fields">
        <label>Name <input name="name" required maxlength="60" placeholder="Laptop" /></label>
        <label
          >It can
          <select name="access">
            <option value="read-only">Only read</option>
            ${people.may(user, "member") && html`<option value="role">Do what you can do</option>`}
          </select></label
        >
        ${button("add", "Add", "")}
      </form>
      <p class="muted">The time of the last use is up to an hour old.</p>`;

  async function changeAccount(user: User, request: IncomingMessage, form: URLSearchParams) {
    const action = form.get("action");
    const [id, kind] = [Number(form.get("id")), form.get("kind") ?? ""];
    if (action === "remove") await people.removeOwn(store, kind, user, id);
    if (action === "end-others") await people.endOthers(store, user);
    const person = user.id && people.person(store, user.id);
    if (!person) return redirect("/account");
    try {
      if (action === "passkey" && form.has("ask")) return keys.ask(person);
      if (action === "passkey") await keys.add(request, form, person, user.session);
      if (action === "add") {
        const given = check(people.TOKEN, ["name", "access"], fromText(people.TOKEN, form));
        const added = await people.addToken(store, person.id, given, clock(), user.session);
        return account(user, undefined, added);
      }
    } catch (error) {
      return account(user, refusal(error));
    }
    return redirect("/account");
  }

  function activity(user: User, params: URLSearchParams): Page {
    const before = Number(params.get("before")) || undefined;
    const found = store.activity(PAGE + 1, before);
    const line = ({ time, who, what }: (typeof found)[number]) =>
      html`<tr>
        <td class="full"><b>${who}</b> ${what}</td>
        <td class="when">${soon(time)}</td>
      </tr>`;
    const body = html`<p class="muted">
        Who signed in, and who changed people, channels, projects, keys, jobs and checks. Who
        answered an alert or marked an error is shown there.
      </p>
      ${found.length ? table("Activity", ["What", ["When", "when"]], found.slice(0, PAGE).map(line)) : html`<p>${before ? "Nothing older." : "Nothing yet."}</p>`}
      ${pages([before && ["/activity", "Newest"], found.length > PAGE && [`/activity?before=${found[PAGE - 1]?.id}`, "Older"]])}`;
    return page({ heading: "Activity", body, user, at: "/activity" });
  }

  return {
    activity,
    people: (user: User, form?: URLSearchParams) => (form ? change(user, form) : list(user)),
    account: (user: User, request: IncomingMessage, form?: URLSearchParams) =>
      form ? changeAccount(user, request, form) : account(user),
  };
}
