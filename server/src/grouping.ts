// Decides which errors are the same problem: the same type, thrown at the same place in the app's
// own code. Line numbers, IDs and build hashes change all the time, so they don't count.
import { createHash } from "node:crypto";
import type { Event } from "./store.ts";

type Fields = Record<string, any>;
interface Frame {
  function: string;
  file: string;
  line?: string | undefined;
  /** The line itself, which some of Sentry's SDKs send. */
  code?: string | undefined;
  /** The app's own code, not a library. */
  own: boolean;
}

/** How many of the innermost frames count. More would split one bug by who called it. */
const FRAMES = 3;
const MAX_LINES = 200;

/** One line of a stack trace, in the format of each language. */
const LINES = [
  // C#: at Shop.Cart.Total(Int32 id) in /src/Cart.cs:line 12
  /^\s*at (?<function>[^(]+)\(.*\) in (?<file>.+):line (?<line>\d+)$/,
  // JavaScript and Java: at total (/app/cart.js:12:7), at shop.Cart.total(Cart.java:12)
  /^\s*at (?:async )?(?<function>[^(]+?) ?\((?<file>.+?)(?::(?<line>\d+))?(?::\d+)?\)$/,
  /^\s*at (?:async )?(?<file>.+?):(?<line>\d+):\d+$/,
  // Python: File "/app/cart.py", line 12, in total.
  /^\s*File "(?<file>[^"]+)", line (?<line>\d+)(?:, in (?<function>.+))?$/,
  // PHP: #0 /app/cart.php(12): Cart->total()
  /^#\d+ (?<file>.+?)\((?<line>\d+)\): (?<function>[^(]+)/,
  // Ruby: app/cart.rb:12:in 'total'
  /^\s*(?:from )?(?<file>[^:]+):(?<line>\d+):in [`'](?<function>[^']+)'/,
  // Go: /app/cart.go:12 +0x1d
  /^\s+(?<file>\/\S+\.go):(?<line>\d+)/,
  // Go on Windows, and built with -trimpath: C:/app/cart.go:12 +0x1d, shop/cart.go:12
  // Go's own made-up files have no folder: _cgo_gotypes.go:46
  /^\t(?<file>(?:[A-Za-z]:\/[^:]+|[^\s:/]+\/[^\s:]*)\.go):(?<line>\d+)(?: \+0x[\da-f]+)?$/,
  // Firefox and Safari: total@https://shop.example/cart.js:12:7
  /^(?<function>[^@\s]*)@(?<file>\S+?):(?<line>\d+):\d+$/,
  // Safari, in a function without a name: https://shop.example/cart.js:12:7
  /^(?<file>[\w-]+:\/\/\S+?):(?<line>\d+):\d+$/,
];
const LIBRARY =
  /node_modules|^node:|^internal\/|(?:site|dist)-packages|\/lib\/python\d|\/gems\/|\/vendor\/|\/go\/(?:src|pkg)\/|^<|\[native/;
/** Installed Ruby, wherever it is, and Go's modules. */
const INSTALLED = /\/lib\/ruby\/(?:\d|\w+_ruby\/).*\.rb$|@v\d.*\.go$/;
/** Go's own packages, wherever Go is. Built with -trimpath, only net/http/server.go is left. */
const GO_SOURCE =
  /^(?:.*\/[Gg]o(?:lang)?[-\d.]*(?:\/(?:[\d.]+|x64|x86|arm64|libexec))*\/src\/)?(?:archive|bufio|bytes|cmp|compress|container|context|crypto|database|debug|embed|encoding|errors|expvar|flag|fmt|go|hash|html|image|index|internal|io|iter|log|maps|math|mime|net|os|path|plugin|reflect|regexp|runtime|simd|slices|sort|strconv|strings|sync|syscall|testing|text|time|unicode|unique|uuid|vendor|weak)\/.+\.go$/;
const LIBRARY_FUNCTION =
  /^(?:[\w.]+\/)?(?:java|javax|jakarta|jdk|sun|kotlin|scala|org\.(?:springframework|apache|hibernate|junit)|io\.netty|System|Microsoft)\./;

const isLibrary = (file: string, name: string) =>
  [LIBRARY, INSTALLED, GO_SOURCE].some((path) => path.test(file)) || LIBRARY_FUNCTION.test(name);

/**
 * Splits the trace of a Python ExceptionGroup into the group and the errors in it, without the
 * "  | " before each line. Any other trace stays whole. Of a group raised while another was handled,
 * only the last raised counts.
 */
const membersOf = (stack: string) =>
  /\+-{30,}\s*$/.test(stack.slice(-100))
    ? stack
        .slice(stack.lastIndexOf("\n  + Exception Group Traceback (most recent") + 1)
        .split(/^ *\+(?:-\+)?-{16} \d+ -{16}$/m)
        .map((part) => part.replace(/^ *[|+] (?:Exception Group )?/gm, ""))
    : [stack];

function partsOf(line: string) {
  const found = LINES.map((format) => format.exec(line.slice(0, 500))?.groups).find(Boolean);
  // at async Promise.all (index 3), at eval (eval at run (/app/a.js:1:1), <anonymous>:1:1)
  return /^index \d+$|^eval at /.test(found?.["file"] ?? "") ? undefined : found;
}

/**
 * A stack trace without the frames of libraries, and how many those are. Every other line stays as
 * it was sent: the causes, and where PHP says what threw.
 */
export function withoutLibraries(stack: string) {
  const lines = stack.split("\n");
  const found = lines.map((line) => partsOf(line.trimEnd()));
  let [others, own, isGone] = [0, 0, false];
  const kept = lines.filter((line, index) => {
    const frame = found[index];
    const next = found[index + 1];
    // Go names the function on the line before, and Python shows the code on those after.
    const known = frame ?? (next?.["file"]?.endsWith(".go") ? next : undefined);
    if (known) isGone = isLibrary(known["file"] ?? "", known["function"] ?? "");
    else if (!/^(?: {4}| {2}\[Previous line )/.test(line)) isGone = false;
    // Ruby puts the message of an error, which can be a cause, on the line of its first frame.
    const isMessage = /:in [`'][^']+': /.test(line.slice(0, 500));
    if (frame && !isGone) own++;
    else if (frame && !isMessage) others++;
    return !isGone || isMessage;
  });
  return { text: kept.join("\n"), others, own };
}

/** PHP names the place that threw only above the frames. It counts if an app's closure threw. */
function closureOf(lines: string[]): Frame[] {
  const start = lines.indexOf("Stack trace:");
  const thrown = / in (?<file>(?:(?! in ).)+):(?<line>\d+)$/.exec(
    lines[start - 1]?.slice(-500) ?? "",
  );
  const { file = "", line } = thrown?.groups ?? {};
  if (!file || LIBRARY.test(file)) return [];
  // PHP's own functions, and handlers of its warnings, throw where they are called. What called
  // them is one line further.
  const isCalled = lines[start + 1]?.startsWith(`#0 ${file}(${line}): `);
  const thrower = lines[start + (isCalled ? 2 : 1)] ?? "";
  return /^#\d+ .*: [^(]*\{closure/.test(thrower.slice(0, 500))
    ? [{ function: "", file, line, own: true }]
    : [];
}

function parse(text: string): Frame[] {
  // Only the last error of a group counts: how many there are changes each time.
  const [group = "", ...members] = membersOf(text);
  const stack = group + (members.at(-1) ?? "");
  const all = stack.split("\n").map((line) => line.trimEnd());
  const lines = all.map((line) => line.slice(0, 500));
  const some = [...lines.slice(0, MAX_LINES), ...lines.slice(MAX_LINES).slice(-MAX_LINES)];
  const frames = some.flatMap((line, index): Frame[] => {
    const found = partsOf(line);
    if (!found) return [];
    const { file = "", line: number } = found;
    // Go names the function on the line before: shop.(*Cart).Total(0xc000012345)
    const before = () =>
      (some[index - 1] ?? "").replace(/\([^()]*\)$/, "").replace(/\(\*(\w+)(?:\[\.{3}\])?\)/, "$1");
    const name = found["function"] ?? (file.endsWith(".go") ? before() : "");
    return [{ function: name, file, line: number, own: !isLibrary(file, name) }];
  });
  frames.unshift(...closureOf(all));
  // Python ends with the line that failed. The others start with it.
  return /^Traceback \(most recent/m.test(stack) ? frames.reverse() : frames;
}

/** Without line breaks, control characters and marks that turn text around. Anyone with a public key
 * could otherwise add lines to an alert, or make it read as something else. The marks leave no space,
 * as they can be inside a word. */
export const oneLine = (text: string) =>
  text
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();

/** Some of the patterns here take far longer on a long name. */
const short = (value: unknown) =>
  typeof value === "string" || typeof value === "number" ? String(value).slice(0, 500) : "";

/** Where an error happened, innermost first. */
export function framesOf(event: Event): Frame[] {
  const data = event.data as Fields | undefined;
  const sent = data?.["exception"];
  const stack = data?.["attributes"]?.["exception.stacktrace"];
  if (typeof stack === "string") return parse(stack);
  const last = [Array.isArray(sent) ? sent : sent?.["values"]].flat().at(-1);
  const frames: unknown = last?.["stacktrace"]?.["frames"];
  if (!Array.isArray(frames)) return [];
  return frames
    .slice(-MAX_LINES)
    .reverse()
    .map((input: Fields | string | null): Frame => {
      // It says how many were cut here.
      if (typeof input === "string")
        return { function: short(input), file: "", line: undefined, own: false };
      const file = short(input?.["filename"] ?? input?.["module"] ?? input?.["abs_path"]);
      const name = short(input?.["function"]);
      const own = input?.["in_app"] ?? !isLibrary(file, name);
      return {
        function: name,
        file,
        line: short(input?.["lineno"]) || undefined,
        code: short(input?.["context_line"]).trim() || undefined,
        own: own === true,
      };
    });
}

/** The stack trace as text, with the line that failed first. */
export function stackOf(event: Event): string {
  const raw = (event.data as Fields | undefined)?.["attributes"]?.["exception.stacktrace"];
  if (typeof raw === "string") return raw;
  return framesOf(event)
    .map(({ function: name, file, line }) =>
      name.startsWith("…") ? name : `at ${name || "?"} (${file}:${line ?? "?"})`,
    )
    .join("\n");
}

const fileName = (file: string) =>
  (file.split(/[?#]/)[0] ?? "")
    .replace(/^.*[/\\]/, "")
    .slice(-100)
    // main.3f2a9c1b.js, index-Bk9_x2Aq.js
    .replace(/[.-](?=[\w-]*\d)[\w-]{6,}(?=\.\w+$)/, "");
const functionName = (name: string) =>
  name
    // Ruby: a block in a method has its name, and one in a file or a class has none.
    .replace(/^[a-z ]*block \(\d+ levels\) in <.*$/, "")
    .replace(/\bblock \(\d+ levels\) in /, "block in ")
    .replace(/^(?:async |new |Object\.|Module\.)+/, "")
    .replace(/\(.*$/, "")
    .replace(/^(?:<?anonymous>?|<lambda>|\?)$/, "")
    .replace(/\d+/g, "");

/** A message without the parts that differ each time. */
const shape = (message: string) =>
  message
    .replace(/(https?:\/\/[^\s/]+)\/\S*/g, "$1/*")
    // ord_kXqPzLmN
    .replace(/\b[a-z]{2,10}_(?=\w*[a-z])(?=\w*[A-Z])[A-Za-z0-9]{6,}\b/g, "*")
    .replace(
      /\[email \w+\]|\b[0-9a-f]{8}-[0-9a-f-]{27}\b|\b(?:0x)?(?=[a-f]*\d)[0-9a-f]{6,}\b/gi,
      "*",
    )
    .replace(/(["'`]).{0,200}?\1/g, "*")
    .replace(/\d+/g, "*")
    .slice(0, 300);

/** Names that don't tell one place from another: none, and the SDK that runs a PHP job. */
const NAMELESS = /^ in |^Hoofbeat\\Hoofbeat::/;
/**
 * The types of errors.New and errors.Join in Go. fmt.Errorf without %w gives the first one too, so
 * a name in its message makes an issue for each name. That is better than hiding a new error.
 * With %w it has a type of its own, which isn't here: its message often repeats what it wraps.
 */
const SAYS_NOTHING = /^\*errors\.(?:errorString|joinError|fundamental)$/;

export interface Problem {
  hash: string;
  title: string;
  /** The place in the app's own code: "priceOrder in order.ts". */
  place: string;
}

/** With `isSplit`, the message counts wherever the error happened. */
export function describe(event: Event, isSplit = false): Problem {
  const frames = framesOf(event);
  const own = frames.filter((frame) => frame.own);
  const names = (own.length ? own : frames)
    .map((frame) => `${functionName(frame.function)} in ${fileName(frame.file)}`)
    // A function that calls itself counts once, however deep it went.
    .filter((name, index, all) => name !== all[index - 1]);
  const message = event.message ?? "";
  const data = event.data as Fields | undefined;
  // "payment failed %s", as Sentry's SDKs send what was logged.
  const logged = data?.["logentry"] as Fields | undefined;
  const template = short(logged?.["message"]);
  // "Error: %s" says too little: the error itself is in the message.
  const words = template.replace(/%[^a-z\s]{0,20}[a-z]|\{[^}]{0,50}\}/gi, "").match(/\p{L}{2,}/gu);
  // Some scripts have no spaces between words.
  const isClear = words && (words.length > 1 || /[^\p{ASCII}]{4}/u.test(template));
  const stack: unknown = data?.["attributes"]?.["exception.stacktrace"];
  const members = typeof stack === "string" ? membersOf(stack) : [];
  // "app.PaymentError: refused", after the errors that caused it.
  const raised = members.at(-1)?.split("Traceback (most recent call last):").at(-1) ?? "";
  const inner = members.length > 1 && /^([^\s:]+)(?::|$)/m.exec(raised)?.[1];
  const usual = [event.type, ...(inner ? [inner] : []), ...names.slice(0, FRAMES)];
  // A function without a name says too little: a file can hold many of them. So does a library:
  // every refused connection fails at the same place in Node.
  // And errors.New in Go: all its errors have one type.
  const [place = ""] = names;
  // Sentry's frames have the function that the line is in, and PHP's text the one that it calls.
  const isClosure = typeof stack !== "string" && /^[^(]*\{closure/.test(place);
  // What was logged with an exception can be the same for all, and people see the exception's message.
  const isLogged = short(logged?.["formatted"] ?? logged?.["message"]) === short(message);
  const said = isClear && (isLogged || !isSplit) ? template : message;
  // One line for each error, and how many there are changes each time.
  const joined = () => [...new Set(said.split("\n", 100).map(shape))].sort().join("\n");
  const normal = () => (event.type === "*errors.joinError" ? joined().slice(0, 300) : shape(said));
  if (!own.length || isClosure || NAMELESS.test(place) || SAYS_NOTHING.test(event.type ?? ""))
    usual.push(normal());
  // Sentry's SDKs can choose the group. "{{ default }}" stands for the usual one.
  const chosen = data?.["fingerprint"];
  const parts: unknown[] =
    Array.isArray(chosen) && chosen.length
      ? chosen.flatMap((part) => (/^{{\s*default\s*}}$/.test(short(part)) ? usual : [part]))
      : usual;
  if (isSplit) parts.push(normal());
  const title = oneLine([event.type, message.split("\n")[0]].filter(Boolean).join(": "));
  return {
    hash: createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32),
    title: title.slice(0, 200) || "Unknown error",
    place: oneLine(place.replace(/^ in /, "")).slice(0, 200),
  };
}
