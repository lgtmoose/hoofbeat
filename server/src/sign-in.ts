// Signing in: with the admin token, a link, a passkey or GitHub. And who is signed in.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { BadInput } from "./ingest.ts";
import { TOO_MANY } from "./limits.ts";
import type { Passkeys } from "./passkeys.ts";
import * as people from "./people.ts";
import type { User } from "./people.ts";
import { SESSION, type Store } from "./store.ts";
import { html, page, redirect, type Page, type WebOptions } from "./web.ts";

/** The last use of a session is written once in this time at most. */
const USED = 5 * 60_000;
/** A longer path is forgotten, so nobody can fill the disk with them. */
const MAX_NEXT = 2000;

export function same(given: string | undefined, expected: string): boolean {
  const [a, b] = [Buffer.from(given ?? ""), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A page of our own, to go to after signing in. */
function pathOf(given: string | null): string {
  const target = given && URL.canParse(given, "http://here") && new URL(given, "http://here");
  if (!target || target.host !== "here" || given.length > MAX_NEXT) return "/";
  // A path that starts with // is an address on another site.
  return target.pathname.replace(/^\/+/, "/") + target.search;
}

// Lax: a form on another site can't send it, and a link in an alert can.
export const cookieFor = (base: URL) => (name: string, value: string, seconds: number) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${base.protocol === "https:" ? "; Secure" : ""}`;

/** Such as "Firefox on Linux". Most browsers also claim to be others, so the order counts. */
export function browserOf(agent = ""): string {
  const find = (names: string) => {
    const all = names.split(" ").map((name) => name.split(":"));
    const [sign, name] = all.find(([one = ""]) => agent.includes(one)) ?? [];
    return name || sign;
  };
  const browser = find("Edg:Edge OPR:Opera Firefox: FxiOS:Firefox Chrome: CriOS:Chrome Safari:");
  const system = find("iPhone:iOS iPad:iOS Android: Windows: Mac:macOS CrOS:ChromeOS Linux:");
  return `${browser ?? "Another browser"}${system ? ` on ${system}` : ""}`;
}

export function signIn(store: Store, options: WebOptions, keys: Passkeys) {
  const { token, url: base, clock, ways, guessed } = options;
  const cookie = cookieFor(base);
  const secretOf = ({ headers }: IncomingMessage) =>
    /(?:^|; )hoofbeat=([\w-]{43})(?:;|$)/.exec(headers.cookie ?? "")?.[1] ?? "";
  const sign = (value: string) => createHmac("sha256", token).update(value).digest("base64url");
  // Another admin token ends all sessions that the one before had started.
  if (store.meta("sessions") !== sign("sessions")) {
    store.run("DELETE FROM sessions WHERE person IS NULL");
    store.meta("sessions", sign("sessions"));
  }

  /** The admin token has to work on a full disk too. This session ends at a restart. */
  let spare: { hash: string; user: User } | undefined;

  /** Starts a session, and ends the one that this browser had. Returns the cookies. */
  async function start(request: IncomingMessage, user: User, way: string): Promise<string> {
    const [secret, now] = [randomBytes(32).toString("base64url"), clock()];
    const browser = browserOf(request.headers["user-agent"]);
    const save = () => {
      store.run("DELETE FROM sessions WHERE hash = ?", people.hash(secretOf(request)));
      const sql = `INSERT INTO sessions (hash, person, who, way, name, created, used)
        VALUES (?, ?, ?, ?, ?, ?, ?)`;
      store.run(sql, people.hash(secret), user.id ?? null, user.name, way, browser, now, now);
    };
    await store.write(save).catch((error: unknown) => {
      if (user.id) throw error;
      console.error("Can't store a session:", error);
      spare = { hash: people.hash(secret), user };
    });
    return cookie("hoofbeat", secret, SESSION.most / 1000);
  }

  /** Who is signed in. The role is always read again. */
  function session(request: IncomingMessage): User | undefined {
    const [hash, now] = [people.hash(secretOf(request)), clock()];
    const [found] = store.rows(
      `SELECT sessions.id AS session, person AS id, used, coalesce(people.name, who) AS name,
         CASE WHEN person IS NULL THEN 'admin' ELSE role END AS role
       FROM sessions LEFT JOIN people ON people.id = person
       WHERE hash = ? AND sessions.created > ? AND used > ?`,
      hash,
      now - SESSION.most,
      now - SESSION.idle,
    );
    if (!found) return spare?.hash === hash ? spare.user : undefined;
    const { id, used, ...user } = found as unknown as User & { session: number; used: number };
    if (used < now - USED) void people.touch(store, "sessions", user.session, now);
    return { ...user, ...(id && { id }) };
  }

  function login(next: string, problem?: string, status = 401): Page {
    // Until somebody was added, the other ways lead nowhere.
    const to = html`<input type="hidden" name="next" value="${next}" />`;
    const isTeam = people.people(store).length > 0;
    const { mail, github } = isTeam ? ways : {};
    const passkey =
      keys.isUsed() &&
      keys.form("/login/passkey", html`${to}<button>Sign in with a passkey</button>`);
    const form = html`<p>Use the admin token that Hoofbeat printed when it first started.</p>
      <form method="post" action="/login" class="fields">
        ${to}
        <label>Your name <input name="name" required maxlength="60" autocomplete="name" /></label>
        <label
          >Admin token <input name="token" type="password" required autocomplete="current-password"
        /></label>
        <button>Sign in</button>
      </form>`;
    const body = html`${problem && html`<p role="alert" class="bad">${problem}</p>`} ${passkey}
    ${
      github &&
      html`<p>
        <a class="button" href="/login/github?next=${encodeURIComponent(next)}"
          >Sign in with GitHub</a
        >
      </p>`
    }
    ${
      mail &&
      html`<form method="post" action="/login/email" class="fields">
        ${to}
        <label
          >Email address
          <input name="email" type="email" required maxlength="254" autocomplete="email"
        /></label>
        <button>Mail me a link</button>
      </form>`
    }
    ${
      isTeam &&
      !mail &&
      html`<p class="muted">An admin of Hoofbeat can give you a link that signs you in.</p>`
    }
    ${
      mail || github || passkey
        ? html`<details>
            <summary>Use the admin token</summary>
            ${form}
          </details>`
        : form
    }`;
    return page({
      heading: "Sign in",
      body,
      status: problem ? status : 200,
      isDoor: true,
      script: Boolean(passkey),
    });
  }

  /** Says the same to everybody, before it looks whether the address is known. */
  function askLink(form: URLSearchParams, next: string): Page {
    const { mail } = ways;
    if (!mail) return login(next, "No mail is set up here.", 404);
    const address = people.addressOf(form.get("email") ?? "");
    if (!address) return login(next, "This is not an email address.", 400);
    const send = async () => {
      const found = people.personAt(store, address);
      if (found) await people.sendLink(store, mail, found, base.origin, clock(), next);
    };
    setImmediate(() => {
      send().catch((error: unknown) => console.error("No sign-in link:", people.mailError(error)));
    });
    const body = html`<p>
        If somebody with this address was added to Hoofbeat, a mail with a link is on its way. It
        works once, for 15 minutes.
      </p>
      <p class="muted">
        Nothing there? Look in the spam folder, or ask whoever runs Hoofbeat. In 15 minutes, one
        address gets ${people.MAX_MAILS} mails at most.
      </p>`;
    return page({ heading: "Look at your mail", body, isDoor: true });
  }

  /** Mail scanners open links, so only the button signs in. */
  async function link(request: IncomingMessage, post: boolean, secret: string): Promise<Page> {
    const found =
      (await (post ? people.useLink : people.linkOf)(store, secret, clock())) ??
      guessed.check(request, undefined);
    if (!found) return login("/", "This link is too old or was used. Ask for a new one.", 410);
    const { person, next } = found;
    if (post) return redirect(next, { "set-cookie": await start(request, person, "a link") });
    // Whoever is led here by a link of somebody else must see whose it is.
    const body = html`<p>You sign in as <strong>${person.name}</strong> (${person.email}).</p>
      <form method="post" action="/login/link">
        <input type="hidden" name="token" value="${secret}" /><button>Sign in</button>
      </form>`;
    return page({ heading: "Sign in", body, isDoor: true });
  }

  // GitHub sends the state back in the address, and it must be the one in this browser's cookie.
  // Not made from the admin token: from what GitHub is sent, a short one could be found.
  const own = randomBytes(32);
  const verifier = (state: string) => createHmac("sha256", own).update(state).digest("base64url");
  const callback = `${base.origin}/login/github/callback`;

  function toGitHub(next: string): Page {
    const { github } = ways;
    if (!github) return login(next, "GitHub is not set up here.", 404);
    const state = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      client_id: github.id,
      redirect_uri: callback,
      scope: "user:email",
      state,
      code_challenge: createHash("sha256").update(verifier(state)).digest("base64url"),
      code_challenge_method: "S256",
      allow_signup: "false",
    });
    const kept = `${state}.${Buffer.from(next).toString("base64url")}`;
    return redirect(
      `${github.web ?? "https://github.com"}/login/oauth/authorize?${query.toString()}`,
      {
        "set-cookie": cookie("hoofbeat_github", kept, 600),
      },
    );
  }

  async function fromGitHub(request: IncomingMessage, params: URLSearchParams): Promise<Page> {
    const found = /(?:^|; )hoofbeat_github=([\w-]+)\.([\w-]+)/.exec(request.headers.cookie ?? "");
    const [, state = "", kept = ""] = found ?? [];
    const next = pathOf(Buffer.from(kept, "base64url").toString());
    const { github } = ways;
    const over = cookie("hoofbeat_github", "", 0);
    const refuse = (problem: string, status?: number): Page => {
      const { headers, ...rest } = login(next, problem, status);
      return { ...rest, headers: { ...headers, "set-cookie": over } };
    };
    if (!github || !state || !same(params.get("state") ?? "", state))
      return refuse("This sign-in was started elsewhere or took too long. Try again.");
    const code = params.get("code");
    if (!code) return refuse("GitHub did not let you in.");
    let addresses: string[];
    try {
      const sent = { code, code_verifier: verifier(state), redirect_uri: callback };
      addresses = await people.askGitHub(github, sent);
    } catch (error) {
      console.error("GitHub could not be asked who signs in:", String(error));
      return refuse("GitHub did not say who you are. Try again.", 502);
    }
    const person = addresses.map((one) => people.personAt(store, one)).find(Boolean);
    if (!person)
      return refuse(
        "Nobody was invited with an email address that GitHub has verified for you.",
        403,
      );
    return redirect(next, { "set-cookie": [await start(request, person, "GitHub"), over] });
  }

  /** Answers a request for a page under /login. */
  async function answer(
    request: IncomingMessage,
    { pathname, searchParams }: URL,
    form: URLSearchParams | undefined,
  ): Promise<Page> {
    const next = pathOf((form ?? searchParams).get("next"));
    const isGuess = pathname === "/login/link" || (pathname === "/login" && form);
    if (isGuess && guessed.isOver(request)) return login(next, TOO_MANY, 429);
    if (pathname === "/login/link")
      return link(request, form !== undefined, (form ?? searchParams).get("token") ?? "");
    if (pathname === "/login/passkey" && form) return passkey(request, form, next);
    if (pathname === "/login/github" && !form) return toGitHub(next);
    if (pathname === "/login/github/callback" && !form) return fromGitHub(request, searchParams);
    if (pathname === "/login/email" && form) return askLink(form, next);
    if (!form) return login(next);
    if (!guessed.check(request, same(form.get("token")?.trim(), token)))
      return login(next, "That token is not right.");
    const name = form.get("name")?.trim().slice(0, 60) || "Someone";
    const user = { name, role: "admin" as const };
    return redirect(next, { "set-cookie": await start(request, user, "the admin token") });
  }

  async function passkey(request: IncomingMessage, form: URLSearchParams, next: string) {
    if (form.has("ask")) return keys.ask();
    try {
      const person = await keys.signIn(request, form);
      return redirect(next, { "set-cookie": await start(request, person, "a passkey") });
    } catch (error) {
      if (error instanceof BadInput) return login(next, error.message, error.status);
      throw error;
    }
  }

  async function leave(request: IncomingMessage): Promise<Page> {
    const mine = people.hash(secretOf(request));
    if (spare?.hash === mine) spare = undefined;
    await store.write(() => store.run("DELETE FROM sessions WHERE hash = ?", mine));
    return redirect("/login", { "set-cookie": cookie("hoofbeat", "", 0) });
  }
  return { session, answer, leave };
}
