// Signing in: with the admin token, with a link in a mail, or with GitHub. And who is signed in.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import * as people from "./people.ts";
import type { User } from "./people.ts";
import type { Store } from "./store.ts";
import { html, page, redirect, type Page } from "./web.ts";

const SESSION = 30 * 86_400;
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

export function signIn(
  store: Store,
  token: string,
  base: URL,
  clock: () => number,
  ways: people.Ways,
) {
  // Each use starts with its own word, so what is signed for one is worth nothing for another.
  const sign = (value: string) => createHmac("sha256", token).update(value).digest("base64url");
  // Lax: a form on another site can't send it, and a link in an alert can.
  const cookie = (name: string, value: string, seconds: number) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${base.protocol === "https:" ? "; Secure" : ""}`;
  const start = (kind: "session" | "person", who: string) => {
    const value = `${clock() + SESSION * 1000}.${who}`;
    return cookie("hoofbeat", `${value}.${sign(`${kind}:${value}`)}`, SESSION);
  };

  /** Who is signed in. The cookie only says which person: the role is always read again. */
  function session({ headers }: IncomingMessage): User | undefined {
    const found = /(?:^|; )hoofbeat=(\d+)\.([\w-]+)\.([\w-]+)/.exec(headers.cookie ?? "");
    const [, until = "", who = "", signature = ""] = found ?? [];
    if (Number(until) < clock()) return undefined;
    if (same(signature, sign(`person:${until}.${who}`))) return people.person(store, Number(who));
    if (!same(signature, sign(`session:${until}.${who}`))) return undefined;
    return { name: Buffer.from(who, "base64url").toString(), role: "admin" };
  }

  function login(next: string, problem?: string, status = 401): Page {
    // Until somebody was added, the other ways lead nowhere.
    const { mail, github } = people.people(store).length ? ways : {};
    const to = html`<input type="hidden" name="next" value="${next}" />`;
    const form = html`<p>Use the admin token that Hoofbeat printed when it first started.</p>
      <form method="post" action="/login" class="fields">
        ${to}
        <label>Your name <input name="name" required maxlength="60" autocomplete="name" /></label>
        <label
          >Admin token <input name="token" type="password" required autocomplete="current-password"
        /></label>
        <button>Sign in</button>
      </form>`;
    const body = html`${problem && html`<p role="alert" class="bad">${problem}</p>`}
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
      mail || github
        ? html`<details>
            <summary>Use the admin token</summary>
            ${form}
          </details>`
        : form
    }`;
    return page({ heading: "Sign in", body, status: problem ? status : 200, isDoor: true });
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
  async function link(post: boolean, secret: string): Promise<Page> {
    const found = post
      ? await people.useLink(store, secret, clock())
      : people.linkOf(store, secret, clock());
    if (!found) return login("/", "This link is too old or was used. Ask for a new one.", 410);
    const { person, next } = found;
    if (post) return redirect(next, { "set-cookie": start("person", String(person.id)) });
    // Whoever is led here by a link of somebody else must see whose it is.
    const body = html`<p>You sign in as <strong>${person.name}</strong> (${person.email}).</p>
      <form method="post" action="/login/link">
        <input type="hidden" name="token" value="${secret}" /><button>Sign in</button>
      </form>`;
    return page({ heading: "Sign in", body, isDoor: true });
  }

  // GitHub sends the state back in the address, and it must be the one in this browser's cookie.
  const verifier = (state: string) => sign(`github:${state}`);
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
    return redirect(next, { "set-cookie": [start("person", String(person.id)), over] });
  }

  /** Answers a request for a page under /login. */
  async function answer(
    request: IncomingMessage,
    { pathname, searchParams }: URL,
    form: URLSearchParams | undefined,
  ): Promise<Page> {
    const next = pathOf((form ?? searchParams).get("next"));
    if (pathname === "/login/link")
      return link(form !== undefined, (form ?? searchParams).get("token") ?? "");
    if (pathname === "/login/github" && !form) return toGitHub(next);
    if (pathname === "/login/github/callback" && !form) return fromGitHub(request, searchParams);
    if (pathname === "/login/email" && form) return askLink(form, next);
    if (!form) return login(next);
    if (!same(form.get("token")?.trim(), token)) return login(next, "That token is not right.");
    const name = form.get("name")?.trim().slice(0, 60) || "Someone";
    const session = start("session", Buffer.from(name).toString("base64url"));
    return redirect(next, { "set-cookie": session });
  }

  const leave = () => redirect("/login", { "set-cookie": cookie("hoofbeat", "", 0) });
  return { session, answer, leave };
}
