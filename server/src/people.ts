// Who may do what: people with their roles, the links that sign them in, and their tokens.
import { createHash, randomBytes } from "node:crypto";
import { mailer } from "./alerts.ts";
import { BadInput } from "./ingest.ts";
import type { Fields, Shape } from "./setup.ts";
import type { Store } from "./store.ts";

/** Each can do what those before it can. */
export const ROLES = ["reader", "member", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** Who asks. Nobody but an account has a name that the request itself can't choose. */
export interface Caller {
  name?: string;
  email?: string;
  role: Role;
}
/** Who looks at a page. Without an `id`, somebody with the admin token, who typed a name. */
export interface User extends Caller {
  id?: number;
  name: string;
  session?: number;
}
export interface Person extends User {
  id: number;
  email: string;
  created: number;
}
/** What somebody can have, and take away again. A session is named after the browser. */
export const OWN = ["sessions", "passkeys", "tokens"] as const;
export type Kind = (typeof OWN)[number];
export interface Own {
  id: number;
  name: string;
  created: number;
  used: number | null;
  /** Of a token. */
  access?: "read-only" | "role";
  /** Of a session: who signed in, and with what. */
  who?: string;
  way?: string;
  /** Of a passkey. */
  credential?: string;
}

/** For the activity log. Two people can have the same name, but not the same address. */
export const nameIn = ({ name, email }: Caller) =>
  `${name}${email ? ` (${email})` : ", with the admin token"}`;

export const may = (caller: Caller | undefined, role: Role) =>
  caller !== undefined && ROLES.indexOf(caller.role) >= ROLES.indexOf(role);

const MINUTE = 60_000;
/** How long links work: those in mails, and one that an admin hands over. */
const SIGN_IN = 15 * MINUTE;
const INVITATION = 7 * 1440 * MINUTE;
const HANDED = 1440 * MINUTE;
/** The most mails to one person in 15 minutes. As their links work that long, somebody else who asks
 * for them can't leave this person without one. */
export const MAX_MAILS = 3;
const MAX_ALL_MAILS = 100;

export const PERSON: Shape = {
  name: { type: "string", maxLength: 60 },
  email: { type: "string", maxLength: 254 },
  role: { type: "string", enum: [...ROLES] },
};
export const TOKEN: Shape = {
  name: { type: "string", maxLength: 60 },
  access: { type: "string", enum: ["read-only", "role"] },
};

export const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

/** One address, in lower case. Only plain ones: other letters can look the same, or become the same
 * in lower case, and a comma or a new line could add a receiver to a mail. */
export function addressOf(given: string): string | undefined {
  const isPlain = /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z\d-]+(\.[a-z\d-]+)*$/i.test(given.trim());
  return isPlain ? given.trim().toLowerCase() : undefined;
}

export const people = (store: Store) =>
  store.rows("SELECT * FROM people ORDER BY lower(name), id") as unknown as Person[];
export const person = (store: Store, id: number) =>
  store.rows("SELECT * FROM people WHERE id = ?", id)[0] as unknown as Person | undefined;
export const personAt = (store: Store, email = "") =>
  store.rows("SELECT * FROM people WHERE email = ?", addressOf(email) ?? "")[0] as unknown as
    Person | undefined;

export const addPerson = (store: Store, { name, email, role }: Fields, now: number) =>
  store.write(() => {
    const address = addressOf(String(email));
    if (!address) throw new BadInput("This is not an email address that Hoofbeat can use.");
    if (personAt(store, address))
      throw new BadInput("Somebody here already has this address.", 409);
    const sql = "INSERT INTO people (name, email, role, created) VALUES (?, ?, ?, ?)";
    store.run(sql, String(name).replace(/\s+/g, " "), address, String(role), now);
    return personAt(store, address) as Person;
  });

/** An admin may have kept a link that they made for somebody else. Without a person, for the token. */
export function endHanded(store: Store, by?: number) {
  if (!by || person(store, by)?.role === "admin") store.run("DELETE FROM links WHERE created = 0");
}

export const setRole = (store: Store, id: number, role: unknown) =>
  store.write(() => {
    if (role !== "admin") endHanded(store, id);
    if (!store.run("UPDATE people SET role = ? WHERE id = ?", String(role), id).changes)
      throw new BadInput("This person was removed.", 404);
  });

/** Their links, tokens, passkeys and sessions go with them. */
export const removePerson = (store: Store, id: number) =>
  store.write(() => {
    endHanded(store, id);
    store.run("DELETE FROM people WHERE id = ?", id);
  });

/** Returns a link that signs somebody in, for an admin to hand over. The one before stops working. */
export const makeLink = (store: Store, id: number, origin: string, now: number, session?: number) =>
  store.write(() => {
    checkSession(store, session, "admin");
    if (!person(store, id)) throw new BadInput("This person was removed.", 404);
    store.run("UPDATE links SET expires = 0 WHERE person = ? AND created = 0", id);
    // Made at 0, so it doesn't count as a mail. It leads to where passkeys are added.
    return addLink(store, id, origin, 0, now + HANDED, "/account");
  });

function addLink(store: Store, id: number, origin: string, made: number, end: number, to: string) {
  const secret = randomBytes(32).toString("base64url");
  const sql = "INSERT INTO links (hash, person, created, expires, next) VALUES (?, ?, ?, ?, ?)";
  store.run(sql, hash(secret), id, made, end, to);
  return `${origin}/login/link?token=${secret}`;
}

/** Without an owner, the sessions with the admin token. */
export const ownOf = (store: Store, kind: Kind, { id }: { id?: number }) =>
  store.rows(`SELECT * FROM ${kind} WHERE person IS ? ORDER BY id`, id ?? null) as unknown as Own[];

/** For the write that adds a way to sign in: `endAll` or `setRole` may have come first. */
export function checkSession(store: Store, id: number | undefined, least: Role = "reader") {
  const [found] = store.rows(
    `SELECT CASE WHEN person IS NULL THEN 'admin' ELSE role END AS role
     FROM sessions LEFT JOIN people ON people.id = person WHERE sessions.id = ?`,
    id ?? 0,
  );
  if (id && !may(found as unknown as Caller | undefined, least))
    throw new BadInput("You were signed out, or your role has changed.", 401);
}

/** Returns the token, which can't be shown again. */
export const addToken = (
  store: Store,
  owner: number,
  { name, access }: Fields,
  now: number,
  session?: number,
) =>
  store.write(() => {
    checkSession(store, session);
    const secret = `hoof_${randomBytes(24).toString("hex")}`;
    const sql = "INSERT INTO tokens (hash, person, name, access, created) VALUES (?, ?, ?, ?, ?)";
    store.run(sql, hash(secret), owner, String(name), String(access), now);
    return secret;
  });

/** Removes something of their own. */
export const removeOwn = (store: Store, given: string, { id: owner }: User, id: number) =>
  store.write(() => {
    const kind = OWN.find((one) => one === given);
    if (kind) store.run(`DELETE FROM ${kind} WHERE id = ? AND person IS ?`, id, owner ?? null);
  });
/** Ends all that somebody can sign in with, but for a new link, a mail and GitHub. */
export const endAll = (store: Store, id: number) =>
  store.write(() => {
    endHanded(store, id);
    for (const kind of [...OWN, "links"]) store.run(`DELETE FROM ${kind} WHERE person = ?`, id);
  });
export const endOthers = (store: Store, { id, session = 0 }: User) =>
  store.write(() =>
    store.run("DELETE FROM sessions WHERE person IS ? AND id <> ?", id ?? null, session),
  );

/** Records the last use, without holding up what it is used for. */
export const touch = (store: Store, table: "tokens" | "sessions", id: number, now: number) =>
  store
    .write(() => store.run(`UPDATE ${table} SET used = ? WHERE id = ?`, now, id))
    .catch((error: unknown) => console.error("Can't record the last use:", error));

/** Whose token this is, with the role of this moment, or only that of a reader. */
export function callerOf(store: Store, secret: string, now: number): Required<Caller> | undefined {
  const [found] = store.rows(
    `SELECT tokens.id, used, access, people.name, email, role
     FROM tokens JOIN people ON people.id = person WHERE hash = ?`,
    hash(secret),
  );
  if (!found) return undefined;
  if (Number(found["used"]) < now - 60 * MINUTE)
    void touch(store, "tokens", Number(found["id"]), now);
  const role = found["access"] === "role" ? (found["role"] as Role) : "reader";
  return { name: String(found["name"]), email: String(found["email"]), role };
}

/** How people can sign in, apart from the admin token. */
export interface Ways {
  mail?: ((mail: { to: string; subject: string; text: string }) => Promise<unknown>) | undefined;
  github?: GitHub | undefined;
}
interface GitHub {
  id: string;
  secret: string;
  /** Other addresses, for a test. */
  web?: string;
  api?: string;
}

export function waysFrom(env: Record<string, string | undefined>): Ways {
  const [smtp, from] = [env["HOOFBEAT_SMTP_URL"], env["HOOFBEAT_EMAIL_FROM"]];
  const [id, secret] = [env["HOOFBEAT_GITHUB_ID"], env["HOOFBEAT_GITHUB_SECRET"]];
  if (!id !== !secret)
    throw new Error("HOOFBEAT_GITHUB_ID and HOOFBEAT_GITHUB_SECRET need each other.");
  const transport = smtp && from ? mailer(smtp, from) : undefined;
  return {
    mail: transport && ((mail) => transport.sendMail(mail)),
    github: id && secret ? { id, secret } : undefined,
  };
}

/** Mails a link that signs somebody in, once. `next` is the page that it leads to. */
export async function sendLink(
  store: Store,
  mail: NonNullable<Ways["mail"]>,
  { id, email }: Person,
  origin: string,
  now: number,
  next?: string,
) {
  const link = await store.write(() => {
    const recent = now - SIGN_IN;
    // Used ones count too, so they stay for as long.
    store.run("DELETE FROM links WHERE created <= ? AND expires <= ?", recent, now);
    const [sent] = store.rows(
      "SELECT count(*) AS n, coalesce(sum(person = ?), 0) AS own FROM links WHERE created > ?",
      id,
      recent,
    );
    if (Number(sent?.["own"]) >= MAX_MAILS || Number(sent?.["n"]) >= MAX_ALL_MAILS)
      throw new BadInput("Too many mails were sent in the last 15 minutes.");
    const until = now + (next === undefined ? INVITATION : SIGN_IN);
    return addLink(store, id, origin, now, until, next ?? "/");
  });
  const [subject, start, end] =
    next === undefined
      ? [
          "You are invited to Hoofbeat",
          `You can now sign in to Hoofbeat at ${origin}. Open this page and press the button:`,
          `The link works once, for 7 days. After that, ${origin}/login sends you a new one.`,
        ]
      : [
          "Sign in to Hoofbeat",
          `To sign in to Hoofbeat at ${origin}, open this page and press the button:`,
          "The link works once, for 15 minutes. If you didn't ask for it, ignore this mail.",
        ];
  await mail({ to: email, subject, text: `${start}\n\n${link}\n\n${end}\n` });
}

/** What is wrong with a mail, without the address that it was for. */
export function mailError(error: unknown): string {
  if (error instanceof BadInput) return error.message;
  const { code = "unknown error", responseCode = "" } = error as Record<string, string>;
  return `The mail could not be sent (${`${code} ${responseCode}`.trim()}).`;
}

/** Whom a link signs in, and to which page. It stays good until `useLink`. */
export function linkOf(store: Store, secret: string, now: number) {
  const [found] = store.rows(
    "SELECT person, next FROM links WHERE hash = ? AND expires > ?",
    hash(secret),
    now,
  );
  const owner = found && person(store, Number(found["person"]));
  if (!owner) throw new BadInput("This link is too old or was used. Ask for a new one.", 410);
  return { person: owner, next: String(found["next"]) };
}

/** Ends all links of this person, so an invitation in an old mail doesn't stay open. */
export function useLink(store: Store, secret: string, now: number): Person {
  const found = linkOf(store, secret, now);
  store.run("UPDATE links SET expires = 0 WHERE person = ?", found.person.id);
  return found.person;
}

/** The addresses that GitHub has verified for whoever got this `code`, the main one first. */
export async function askGitHub(
  { id, secret, web = "https://github.com", api = "https://api.github.com" }: GitHub,
  sent: { code: string; code_verifier: string; redirect_uri: string },
): Promise<string[]> {
  const ask = async (address: string, headers: Record<string, string>, body?: URLSearchParams) => {
    const response = await fetch(address, {
      ...(body && { method: "POST", body }),
      headers: { accept: "application/json", "user-agent": "hoofbeat", ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`it answered ${response.status}`);
    return response.json();
  };
  const body = new URLSearchParams({ client_id: id, client_secret: secret, ...sent });
  // A code that is wrong or was used is a 200 without a token.
  const answer = await ask(`${web}/login/oauth/access_token`, {}, body);
  const { access_token: token, error } = answer as Record<string, unknown>;
  if (typeof token !== "string") throw new Error(`it gave no token: ${String(error)}`);
  const headers = { authorization: `Bearer ${token}` };
  const found = (await ask(`${api}/user/emails?per_page=100`, headers)) as {
    email: string;
    primary: boolean;
    verified: boolean;
  }[];
  return found
    .filter(({ verified }) => verified === true)
    .sort((a, b) => Number(b.primary) - Number(a.primary))
    .map(({ email }) => email);
}
