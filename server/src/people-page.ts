// The People page, where admins say who may do what, and the page with somebody's own tokens.
import * as people from "./people.ts";
import type { Person, Role, User, Ways } from "./people.ts";
import { check, fromText, refusal } from "./setup.ts";
import type { Store } from "./store.ts";
import { html, page, redirect, type Html, type Page } from "./web.ts";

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
const wrong = (problem?: string) => problem && html`<p role="alert" class="bad">${problem}</p>`;

export function peoplePages(
  store: Store,
  { mail, github }: Ways,
  origin: string,
  clock: () => number,
  ago: (time: number) => Html,
) {
  function list(user: User, problem?: string): Page {
    const row = ({ id, name, email, role, created }: Person) =>
      html`<li>
        <div class="row">
          <strong>${name}</strong> <small>${email}, added ${ago(created)}</small>
        </div>
        <form method="post" class="actions">
          <input type="hidden" name="id" value="${id}" />
          ${roles(role)} ${button("role", "Change")}
          <details>
            <summary>Remove</summary>
            <p>This signs ${name} out and ends their tokens at once.</p>
            ${button("remove", "Remove", "danger")}
          </details>
        </form>
      </li>`;
    const all = people.people(store);
    const body = html`${wrong(problem)}
      <ul>
        ${people.ROLES.map((role) => html`<li><strong>${role}</strong>: ${CAN[role]}.</li>`)}
      </ul>
      ${
        !mail &&
        html`<p role="alert" class="bad">
          No mail is set up, so nobody gets an invitation or a sign-in link. That needs the settings
          HOOFBEAT_SMTP_URL and HOOFBEAT_EMAIL_FROM.
          ${github ? "Until then, people can sign in with GitHub." : "Without mail or GitHub, nobody added here can sign in."}
        </p>`
      }
      <h2>People</h2>
      ${!all.length && html`<p>Nobody yet. Everybody who signs in uses the admin token.</p>`}
      <ul>
        ${all.map(row)}
      </ul>
      <h2>${mail ? "Invite somebody" : "Add somebody"}</h2>
      <form method="post" class="fields">
        <label>Name <input name="name" required maxlength="60" /></label>
        <label>Email address <input name="email" type="email" required maxlength="254" /></label>
        ${roles("member")} ${button("add", mail ? "Invite" : "Add", "")}
      </form>
      <p class="muted">
        ${mail && "The link in an invitation works once, for 7 days."}
        ${github && "GitHub lets somebody in if this is an email address that they verified there."}
        The admin token still signs in as an admin.
      </p>`;
    return page({ heading: "People", body, user, at: "/people", status: problem ? 400 : 200 });
  }

  async function change(user: User, form: URLSearchParams): Promise<Page> {
    const action = form.get("action");
    const id = Number(form.get("id"));
    const read = (needed: string[]) =>
      check(people.PERSON, needed, fromText(people.PERSON, form), { email: "The email address" });
    try {
      if (action === "remove") await people.removePerson(store, id);
      if (action === "role") await people.setRole(store, id, read(["role"])["role"]);
      if (action === "add") {
        const added = await people.addPerson(store, read(["name", "email", "role"]), clock());
        try {
          if (mail) await people.sendLink(store, mail, added, origin, clock());
        } catch (error) {
          const why = people.mailError(error);
          return list(
            user,
            `${added.name} was added, but got no invitation. ${why} The sign-in page can send a link later.`,
          );
        }
      }
    } catch (error) {
      return list(user, refusal(error));
    }
    return redirect("/people");
  }

  /** `fresh` is a token that was just made. */
  function account(user: User, problem?: string, fresh?: string): Page {
    // The admin token is nobody's own, and only people have tokens.
    if (user.id === undefined) return redirect("/people");
    const canWrite = people.may(user, "member");
    const body = html`${wrong(problem)}
      <p>Your role is <strong>${user.role}</strong>, which ${CAN[user.role]}.</p>
      ${
        fresh &&
        html`<section class="card answered">
          <strong>Copy the new token now. It is not shown again.</strong>
          <pre>${fresh}</pre>
        </section>`
      }
      <h2>Your tokens</h2>
      <p>
        For scripts, at <code>${origin}/api/v1</code>, and for coding agents, at
        <code>${origin}/mcp</code>. What they do is shown under your name, and they can never do
        more than you.
      </p>
      <ul>
        ${people.tokensOf(store, user.id).map(
          ({ id, name, access, created, used }) =>
            html`<li>
              <form method="post" class="row">
                <input type="hidden" name="id" value="${id}" />
                <span>
                  <strong>${name}</strong>
                  <span class="tag">${access === "role" ? "your role" : access}</span><br />
                  <small>
                    Added ${ago(created)}, ${used ? html`last used ${ago(used)}` : "never used"}
                  </small>
                </span>
                ${button("revoke", "Revoke", "danger")}
              </form>
            </li>`,
        )}
      </ul>
      <h2>New token</h2>
      <form method="post" class="fields">
        <label>Name <input name="name" required maxlength="60" placeholder="Laptop" /></label>
        <label
          >It can
          <select name="access">
            <option value="read-only">Only read</option>
            ${canWrite && html`<option value="role">Do what you can do</option>`}
          </select></label
        >
        ${button("add", "Add", "")}
      </form>
      <p class="muted">The time of the last use is up to an hour old.</p>`;
    return page({
      heading: user.name,
      body,
      user,
      at: "/account",
      status: problem ? 400 : 200,
    });
  }

  async function changeAccount(user: User, form: URLSearchParams): Promise<Page> {
    if (user.id === undefined) return account(user);
    const action = form.get("action");
    try {
      if (action === "revoke") await people.removeToken(store, user.id, Number(form.get("id")));
      if (action === "add") {
        const given = check(people.TOKEN, ["name", "access"], fromText(people.TOKEN, form));
        return account(user, undefined, await people.addToken(store, user.id, given, clock()));
      }
    } catch (error) {
      return account(user, refusal(error));
    }
    return redirect("/account");
  }

  return {
    people: (user: User, form?: URLSearchParams) => (form ? change(user, form) : list(user)),
    account: (user: User, form?: URLSearchParams) =>
      form ? changeAccount(user, form) : account(user),
  };
}
