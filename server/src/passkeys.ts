// Passkeys: the server's side of WebAuthn (https://www.w3.org/TR/webauthn-3/#sctn-rp-operations).
// Browsers give the public key in a form that Node reads, so nothing here parses CBOR.
import { createHash, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { BadInput } from "./ingest.ts";
import { checkSession, ownOf, person as personOf, TOKEN, type Person } from "./people.ts";
import { check, fromText, type Shape } from "./setup.ts";
import { cookieFor, same } from "./sign-in.ts";
import type { Store } from "./store.ts";
import { html, type Html, type Page } from "./web.ts";

/** What PublicKeyCredential.toJSON gives. */
interface Sent {
  id: unknown;
  response: Record<string, unknown>;
}

const LIFE = 5 * 60_000;
/** The kinds of keys, by their numbers in the standard, with what Node calls them. */
const KINDS: Record<string, string> = { "-7": "prime256v1", "-8": "ed25519", "-257": "rsa" };
const NAME = { name: TOKEN["name"] } as Shape;
const wrong = () => new BadInput("This passkey could not be used. Try again.", 401);
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest();
const bytes = (text: unknown) => Buffer.from(String(text), "base64url");
/** For what a browser sent, which can be anything. */
function read<T>(work: () => T): T {
  try {
    return work();
  } catch {
    throw wrong();
  }
}

export function passkeys(store: Store, base: URL, clock: () => number) {
  const { hostname: host, origin } = base;
  // A passkey belongs to a name, never to an IP address.
  const isPossible = !isIP(host.replace(/[[\]]/g, ""));
  // A restart ends the challenges, so that none can be used again after it.
  const secret = randomBytes(32);
  const sign = (value: string) => createHmac("sha256", secret).update(value).digest("base64url");
  /** Challenges that did their work, until they would have ended. */
  const used = new Map<string, number>();
  const use = (challenge: string) => {
    for (const [one, until] of used) if (until <= clock()) used.delete(one);
    used.set(challenge, clock() + LIFE);
  };
  /** What a device knows a person by. It says nothing about them, and differs on each server. */
  const handle = (id: number) =>
    sha256(`passkey:${store.meta("salt")}:${id}`).toString("base64url");

  /** What the browser needs to make a passkey for this person, or else to sign in with any. The
   * cookie ties the challenge to this browser and holds all of it, so nobody can fill the memory. */
  function ask(person?: Person): Page {
    const challenge = randomBytes(32).toString("base64url");
    const value = `${challenge}.${clock() + LIFE}.${person?.id ?? 0}`;
    const cookie = cookieFor(base)("hoofbeat_passkey", `${value}.${sign(value)}`, LIFE / 1000);
    const type = "public-key";
    const options = person && {
      rp: { id: host, name: "Hoofbeat" },
      user: { id: handle(person.id), name: person.email, displayName: person.name },
      pubKeyCredParams: Object.keys(KINDS).map((alg) => ({ type, alg: Number(alg) })),
      excludeCredentials: ownOf(store, "passkeys", person).map((one) => ({
        type,
        id: one.credential,
      })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      attestation: "none",
    };
    const body = { challenge, ...(options ?? { rpId: host, userVerification: "required" }) };
    const headers = {
      "content-type": "application/json",
      "cache-control": "no-store",
      "set-cookie": cookie,
    };
    return { status: 200, headers, body: JSON.stringify(body) };
  }

  /** Checks all that adding and signing in have in common. `person` is 0 for signing in. */
  function answerOf(request: IncomingMessage, form: URLSearchParams, type: string, person: number) {
    const cookie = /(?:^|; )hoofbeat_passkey=(([\w-]{43})\.(\d+)\.(\d+))\.([\w-]+)/;
    const [, value = "", challenge = "", until = "", owner = "", signature] =
      cookie.exec(request.headers.cookie ?? "") ?? [];
    const isOpen = same(signature, sign(value)) && Number(until) > clock() && !used.has(challenge);
    if (!isOpen || Number(owner) !== person)
      throw new BadInput("This took too long or was started elsewhere. Try again.", 401);
    const { id, response, client, data, sent } = read(() => {
      const { id, response } = JSON.parse(form.get("passkey") ?? "") as Sent;
      const client = bytes(response.clientDataJSON);
      const sent = { ...(JSON.parse(client.toString()) as Record<string, unknown>) };
      return { id, response, client, data: bytes(response.authenticatorData), sent };
    });
    const flags = data[32] ?? 0;
    const isRight =
      sent["type"] === type &&
      sent["challenge"] === challenge &&
      sent["origin"] === origin &&
      // Set when another site has this page in a frame.
      !sent["crossOrigin"] &&
      !sent["topOrigin"] &&
      data.length >= 37 &&
      data.subarray(0, 32).equals(sha256(host)) &&
      // Somebody was there (1), and proved with a finger, a face or a PIN who it is (4).
      (flags & 5) === 5 &&
      // Only a passkey that can be copied to other devices (8) can say that it was (16).
      (flags & 24) !== 16;
    if (!isRight) throw wrong();
    return { challenge, id, response, client, data, flags, count: data.readUInt32BE(33) };
  }

  async function add(
    request: IncomingMessage,
    form: URLSearchParams,
    person: Person,
    session: number | undefined,
  ) {
    const { name } = check(NAME, ["name"], fromText(NAME, form));
    const sent = answerOf(request, form, "webauthn.create", person.id);
    const { data, response } = sent;
    const size = sent.flags & 64 && data.length > 55 ? data.readUInt16BE(53) : 0;
    const id = data.subarray(55, 55 + size).toString("base64url");
    const isWhole = size > 0 && size <= 1023 && data.length > 55 + size && id === sent.id;
    const key = read(() =>
      createPublicKey({ key: bytes(response.publicKey), format: "der", type: "spki" }),
    );
    const kind = key.asymmetricKeyDetails?.namedCurve ?? key.asymmetricKeyType;
    if (!isWhole || kind !== KINDS[String(response.publicKeyAlgorithm)]) throw wrong();
    use(sent.challenge);
    const now = clock();
    const text = key.export({ format: "pem", type: "spki" });
    await store.write(() => {
      checkSession(store, session);
      const sql = `INSERT INTO passkeys (credential, person, name, key, count, created)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`;
      if (!store.run(sql, id, person.id, String(name), text, sent.count, now).changes)
        throw new BadInput("This passkey was added before.", 409);
    });
  }

  /** Returns what says whose passkey this is, for the write that starts the session. */
  function signIn(request: IncomingMessage, form: URLSearchParams): () => Person {
    const sent = answerOf(request, form, "webauthn.get", 0);
    const { response, client, data, count } = sent;
    const [found] = store.rows("SELECT * FROM passkeys WHERE credential = ?", String(sent.id));
    const person = found && personOf(store, Number(found["person"]));
    const gone = new BadInput("Nobody here has this passkey. It may have been removed.", 401);
    if (!person || !same(String(response.userHandle), handle(person.id))) throw gone;
    const key = createPublicKey(String(found["key"]));
    const digest = key.asymmetricKeyType === "ed25519" ? null : "sha256";
    const signed = Buffer.concat([data, sha256(client)]);
    if (!verify(digest, signed, key, bytes(response.signature))) throw wrong();
    use(sent.challenge);
    // A passkey that is shared between devices always counts 0. The others count up.
    if (count <= Number(found["count"]) && count + Number(found["count"]) > 0)
      throw new BadInput("This passkey may have been copied. Remove it, and add a new one.", 401);
    const sql = "UPDATE passkeys SET count = ?, used = ? WHERE id = ?";
    return () => {
      if (!store.run(sql, count, clock(), Number(found["id"])).changes) throw gone;
      return person;
    };
  }

  /** The script shows this where passkeys work, so nobody sees a button that does nothing. */
  const form = (action: string, inside: Html) =>
    isPossible &&
    html`<div hidden>
      <form method="post" action="${action}" class="fields" data-passkey="${origin}">
        <input type="hidden" name="passkey" />${inside}
      </form>
      <p role="alert"></p>
    </div>`;
  /** Whether signing in with one leads anywhere. */
  const isUsed = () => isPossible && store.rows("SELECT 1 FROM passkeys LIMIT 1").length > 0;
  return { ask, add, signIn, form, isUsed };
}
export type Passkeys = ReturnType<typeof passkeys>;
