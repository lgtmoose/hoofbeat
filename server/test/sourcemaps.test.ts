import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { SourceMap } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { gunzipSync, gzipSync } from "node:zlib";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { Store, type Event } from "../src/store.ts";

// Two builds of the same two files with esbuild. In the second, cart.ts has more code before it.
const ONE = {
  code: '(()=>{function e(r){let t=0;for(let o of r)t+=n(o);return t}function n(r){if(!r.price)throw new TypeError("No price");return r.price.amount}function c(r){return`Total: ${e(r)}`}Object.assign(globalThis,{checkout:c});})();',
  map: {
    version: 3,
    sources: ["../src/price.ts", "../src/cart.ts"],
    sourcesContent: ["SECRET CODE", "SECRET CODE"],
    mappings:
      "MAIO,SAASA,EAAWC,EAAe,CACxC,IAAIC,EAAM,EACV,QAAWC,KAAQF,EAAOC,GAAOE,EAASD,CAAI,EAC9C,OAAOD,CACT,CAEA,SAASE,EAASD,EAAoB,CACpC,GAAI,CAACA,EAAK,MAAO,MAAM,IAAI,UAAU,UAAU,EAC/C,OAAOA,EAAK,MAAM,MACpB,CCXO,SAASE,EAASC,EAAiB,CAExC,MAAO,UADOC,EAAWD,CAAK,CACR,EACxB,CACA,OAAO,OAAO,WAAY,CAAE,SAAAD,CAAS,CAAC",
    names: ["priceOrder", "items", "sum", "item", "amountOf", "checkout", "items", "priceOrder"],
  },
};
const TWO = {
  code: '(()=>{function t(e){let r=0;for(let o of e)r+=n(o);return r}function n(e){if(!e.price)throw new TypeError("No price");return e.price.amount}var c=(e,r)=>e*r+Date.now();console.log(c(1,2));function u(e){return`Total: ${t(e)}`}Object.assign(globalThis,{checkout:u});})();',
  map: {
    version: 3,
    sources: ["../src/price.ts", "../src/cart.ts"],
    sourcesContent: ["SECRET CODE", "SECRET CODE"],
    mappings:
      "MAIO,SAASA,EAAWC,EAAe,CACxC,IAAIC,EAAM,EACV,QAAWC,KAAQF,EAAOC,GAAOE,EAASD,CAAI,EAC9C,OAAOD,CACT,CAEA,SAASE,EAASD,EAAoB,CACpC,GAAI,CAACA,EAAK,MAAO,MAAM,IAAI,UAAU,UAAU,EAC/C,OAAOA,EAAK,MAAM,MACpB,CCZA,IAAME,EAAQ,CAACC,EAAWC,IAAcD,EAAIC,EAAI,KAAK,IAAI,EACzD,QAAQ,IAAIF,EAAM,EAAG,CAAC,CAAC,EAGhB,SAASG,EAASC,EAAiB,CAExC,MAAO,UADOC,EAAWD,CAAK,CACR,EACxB,CACA,OAAO,OAAO,WAAY,CAAE,SAAAD,CAAS,CAAC",
    names: [
      "priceOrder",
      "items",
      "sum",
      "item",
      "amountOf",
      "extra",
      "a",
      "b",
      "checkout",
      "items",
      "priceOrder",
    ],
  },
};
const DAY = 86_400_000;

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  const project = await store.write(() => store.addProject("shop"));
  const dsnKey = store.projects()[0]?.keys[0]?.key ?? "";
  const deployKey = store.deployKey(dsnKey);
  const url = new URL("https://hoof.example");
  const server = serve(store, new Alerts(store, []), "admin", url).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const upload = async (release: string, file: string, map: unknown, key = deployKey) => {
    const query = new URLSearchParams({ file });
    const response = await fetch(
      `${origin}/sourcemaps/${key}/${encodeURIComponent(release)}?${String(query)}`,
      {
        method: "POST",
        headers: { "content-encoding": "gzip" },
        body: gzipSync(typeof map === "string" ? map : JSON.stringify(map)),
      },
    );
    await response.arrayBuffer();
    return response.status;
  };
  const add = async (event: Partial<Event>) => {
    const [issue = 0] = await store.write(() =>
      store.addEvents(project, [
        { time: Date.now(), kind: "error", type: "TypeError", message: "No price", ...event },
      ]),
    );
    return issue;
  };
  const latest = async (issue: number) => {
    await store.flush();
    return (await store.samples(issue, 1))[0];
  };
  const count = (table: string) => store.rows(`SELECT count(*) AS n FROM ${table}`)[0]?.["n"];
  return { store, project, dsnKey, origin, upload, add, latest, count };
}

/** The stack trace of a build that fails in V8. */
function failIn(code: string, filename = "https://shop.example/assets/cart.js?v=1"): string {
  const page: { checkout?: (items: object[]) => string; console: object } = {
    console: { log: () => undefined },
  };
  runInNewContext(code, page, { filename });
  try {
    page.checkout?.([{}]);
  } catch (error) {
    return String((error as Error).stack);
  }
  throw new Error("It worked.");
}

const traced = (stack: string, release: string | undefined): Partial<Event> => ({
  release,
  data: { attributes: { "exception.stacktrace": stack } },
});

test("shows where an error is in the code that was written, and keeps two builds as one issue", async (t) => {
  const { store, origin, upload, add, latest } = await start(t);
  assert.equal(await upload("1", "assets/cart.js", ONE.map), 200);
  assert.equal(await upload("2", "./assets/cart.js", TWO.map), 200);
  const first = await add(traced(failIn(ONE.code), "1"));
  assert.equal(store.issue(first)?.place, "amountOf in price.ts");
  assert.equal(await add(traced(failIn(TWO.code), "2")), first);
  const stack = String((await latest(first))?.stack).split("\n");
  assert.deepEqual(stack.slice(0, 4), [
    "TypeError: No price",
    "    at amountOf (src/price.ts:12:26)",
    "    at priceOrder (src/price.ts:7:36)",
    "    at checkout (src/cart.ts:7:17)",
  ]);
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const see = async (id: number) => {
    await store.flush();
    return (await fetch(`${origin}/errors/${id}`, { headers: { cookie } })).text();
  };
  assert.match(await see(first), /at amountOf \(src\/price\.ts:12:26\)/);
  assert.doesNotMatch(await see(first), /This is minified/);

  // A map that is missing is named. When it comes later, the error can be read too.
  const long = `at n (https://shop.example/assets/main.js:1:700)`;
  const other = await add(traced(long, "3"));
  assert.match(await see(other), /assets\/main\.js was sent\s+for release 3/);
  await upload("3", "main.js", { ...ONE.map, mappings: "AAAA" });
  assert.equal((await latest(other))?.missing, undefined);
  assert.match(await see(await add(traced(long, undefined))), /doesn(?:'|&#39;)t say its release/);
});

test("minified errors of two builds can be split by their messages", async (t) => {
  const { store, origin, upload, add } = await start(t);
  await upload("1", "assets/cart.js", ONE.map);
  await upload("2", "assets/cart.js", TWO.map);
  const first = await add({ ...traced(failIn(ONE.code), "1"), message: "No price" });
  assert.equal(await add({ ...traced(failIn(TWO.code), "2"), message: "No such item" }), first);
  await store.flush();
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const page = await fetch(`${origin}/errors/${first}`, { headers: { cookie } });
  assert.match(await page.text(), /Split by message/);
});

test("reads what Firefox, Safari and Sentry's SDKs send", async (t) => {
  const { store, upload, add, latest } = await start(t);
  await upload("1", "assets/cart.js", ONE.map);
  const places = [...failIn(ONE.code).matchAll(/at (?:\w+\.)*(\w+) \((\S+):(\d+):(\d+)\)/g)].slice(
    0,
    2,
  );
  const issue = await add(
    traced(
      places
        .map(
          ([, name = "", file = "", line = "", column = ""]) => `${name}@${file}:${line}:${column}`,
        )
        .join("\n"),
      "1",
    ),
  );
  assert.equal(store.issue(issue)?.place, "amountOf in price.ts");
  const frames = places
    .map(([, name, file, line, column]) => ({
      function: name,
      filename: "app:///assets/cart.js",
      abs_path: file,
      lineno: Number(line),
      colno: Number(column),
      in_app: true,
    }))
    .toReversed();
  const data = { exception: { values: [{ type: "TypeError", stacktrace: { frames } }] } };
  assert.equal(await add({ release: "1", data }), issue);
  assert.match(String((await latest(issue))?.stack), /^at amountOf \(src\/price\.ts:12\)/);
  // What was sent stays as it was.
  assert.deepEqual((await latest(issue))?.data, data);
  // With causes, and a name that some patterns take minutes for.
  const [value] = data.exception.values;
  const many = { stacktrace: { frames: Array.from({ length: 200 }, () => frames[0]) } };
  assert.equal(
    await add({ release: "1", data: { exception: { values: [many, many, value] } } }),
    issue,
  );
  const named = frames.map((frame) => ({ ...frame, function: `${"a".repeat(500_000)}!` }));
  const started = performance.now();
  await add({ release: "1", data: { exception: { values: [{ stacktrace: { frames: named } }] } } });
  assert.ok(performance.now() - started < 5000);
});

test("names files as the project does, and knows libraries by their real path", async (t) => {
  const { store, upload, add, latest } = await start(t);
  const at = (file: string) => traced(`TypeError: x\n    at ${file}:1:1`, "1");
  const named = async (file: string, map: object) => {
    await upload("1", file, { version: 3, names: [], mappings: "AAAA", ...map });
    const event = await latest(await add(at(`file:///app/${file}`)));
    return /\((.+)\)|at (.+)$/
      .exec(String(event?.stack).split("\n")[1] ?? "")
      ?.slice(1)
      .find(Boolean);
  };
  const cases: [string, object, string][] = [
    ["a.js", { sources: ["webpack://shop/./src/a.ts?1a2b"] }, "src/a.ts:1:1"],
    ["b.mjs", { sources: ["../../src/b.ts"] }, "src/b.ts:1:1"],
    ["c.cjs", { sourceRoot: "src/", sources: ["c.ts"] }, "src/c.ts:1:1"],
    ["[slug]/d.js", { sources: ["webpack:///./pages/d.tsx"] }, "pages/d.tsx:1:1"],
    // Turbopack writes a map in sections.
    [
      ".next/e.js",
      {
        mappings: undefined,
        sections: [
          {
            offset: { line: 0, column: 0 },
            map: { version: 3, names: [], sources: ["e.ts"], mappings: "AAAA" },
          },
        ],
      },
      "e.ts:1:1",
    ],
    ["h.js", { sources: ["turbopack:///[project]/lib/h.js"] }, "lib/h.js:1:1"],
    ["internal/g.js", { sources: ["./internal/g.js"] }, "./internal/g.js:1:1"],
    ["f.js", { sources: ["../node_modules/lib/f.js"] }, "node_modules/lib/f.js:1:1"],
  ];
  for (const [file, map, expected] of cases) assert.equal(await named(file, map), expected);
  const issues = store.rows("SELECT place FROM issues ORDER BY id").map(({ place }) => place);
  assert.deepEqual(issues.slice(0, 2), ["a.ts", "b.ts"]);
  // Windows, and an address with escaped letters.
  for (const file of ["C:\\app\\a.js", "https://shop.example/x/a.js", "/app/%5Bslug%5D/d.js"]) {
    const event = await latest(await add(at(file)));
    assert.match(String(event?.stack), /(?:src\/a\.ts|pages\/d\.tsx):1:1/, file);
  }
});

test("takes source maps only with the deploy key, and keeps no code", async (t) => {
  const { store, dsnKey, upload, count } = await start(t);
  assert.equal(await upload("1", "a.js", ONE.map, dsnKey), 401);
  assert.equal(await upload("1", "", ONE.map), 400);
  for (const wrong of [
    "no",
    "null",
    "[]",
    "{}",
    { ...ONE.map, mappings: 5 },
    { sections: [{}] },
    ...[-2, 0.5, null].map((line) => ({
      sections: [{ offset: { line, column: 0 }, map: ONE.map }],
    })),
    { ...ONE.map, mappings: "!" },
  ])
    assert.equal(await upload("1", "a.js", wrong), 400, JSON.stringify(wrong));
  assert.equal(await upload("1", "a.js", { ...ONE.map, mappings: "A,".repeat(6_000_000) }), 413);
  const heavy = { version: 3, sourceRoot: "a".repeat(1_000_000), names: [], mappings: "AAAA" };
  assert.equal(await upload("1", "a.js", { ...heavy, sources: Array(200_000).fill(0) }), 413);
  assert.equal(await upload("1", "a.js", `[${"{},".repeat(200_000)}1]`), 413);
  assert.equal(count("map_files"), 0);
  await upload("1", "a.js", ONE.map);
  await upload("2", "a.js", ONE.map);
  await upload("2", "a.js", ONE.map);
  assert.deepEqual([count("map_files"), count("maps")], [2, 1]);
  assert.doesNotMatch(JSON.stringify(store.rows("SELECT * FROM map_files")), /SECRET/);
  const [row] = store.rows("SELECT body FROM maps");
  assert.doesNotMatch(gunzipSync(row?.["body"] as Uint8Array).toString(), /SECRET/);
});

test("forgets source maps that are no longer needed", async (t) => {
  const { store, project, upload, add, count } = await start(t);
  await upload("1", "assets/cart.js", ONE.map);
  await upload("2", "assets/cart.js", TWO.map);
  await store.write(() =>
    store.deploy(
      project,
      { env: "production", release: "2", time: Date.now(), commits: [] },
      Date.now(),
    ),
  );
  store.run("UPDATE map_files SET used = ?", Date.now() - 95 * DAY);
  await store.prune(90, Date.now());
  // The second still runs.
  assert.deepEqual([count("map_files"), count("maps")], [1, 1]);
  await add(traced(failIn(TWO.code), "2"));
  const [file] = store.rows("SELECT used FROM map_files");
  assert.ok(Number(file?.["used"]) > Date.now() - DAY);
  await store.removeProject(project);
  assert.deepEqual([count("map_files"), count("maps")], [0, 0]);
});

test("makes room for a new release with the maps that are needed least", async (t) => {
  const { store, project, upload } = await start(t);
  const files = () =>
    store
      .rows("SELECT release, file FROM map_files ORDER BY rowid")
      .map((row) => String(row["release"]) + String(row["file"]));
  const deploy = (release: string) =>
    store.write(() =>
      store.deploy(project, { env: release, release, time: Date.now(), commits: [] }, Date.now()),
    );
  await upload("1", "a.js", ONE.map);
  await deploy("1");
  await upload("2", "a.js", TWO.map);
  // The same map as in the first release takes no more room.
  store.maps.maxKept = Number(store.rows("SELECT sum(size) AS n FROM map_files")[0]?.["n"]);
  await upload("3", "a.js", ONE.map);
  assert.deepEqual(files(), ["1/a.js", "2/a.js", "3/a.js"]);
  // What runs stays for longer than what doesn't, and the new one stays in any case.
  store.run("UPDATE map_files SET used = used - ? + rowid", 2 * 3_600_000);
  await upload("4", "a.js", { ...ONE.map, sources: ["x.ts", "y.ts"] });
  assert.deepEqual(files(), ["1/a.js", "3/a.js", "4/a.js"]);
  store.maps.maxKept =
    Number(store.rows("SELECT size AS n FROM map_files WHERE release = '4'")[0]?.["n"]) + 1;
  await upload("4", "a.js", { ...ONE.map, sources: ["x.ts", "y.ts"] });
  assert.deepEqual(files(), ["4/a.js"]);
});

test("a flood of errors with ever new maps can't keep the server busy", async (t) => {
  const { store, project, upload, add } = await start(t);
  const mappings = Array.from({ length: 250_000 }, () => "AAAA").join(",");
  for (const file of ["a.js", "b.js", "c.js", "d.js", "e.js"])
    await upload("1", file, { version: 3, sources: [`${file}.ts`], names: [], mappings });
  const started = performance.now();
  let most = 0;
  for (let index = 0; index < 100; index += 1) {
    const before = performance.now();
    await add(traced(`at x (/${"abcde"[index % 5]}.js:1:1)`, "1"));
    most = Math.max(most, performance.now() - before);
  }
  assert.ok(performance.now() - started < 10_000, String(performance.now() - started));
  assert.ok(most < 3000, String(most));
  // Somebody who looks still sees the place.
  const event = { time: 0, kind: "error", ...traced("at x (/a.js:1:1)", "1") } as Event;
  assert.match(JSON.stringify(store.maps.resolve(project, event).event), /a\.js\.ts:1:1/);
});

test("keeps the names of code that isn't minified, and goes on without a broken map", async (t) => {
  const { store, project, upload, add, latest } = await start(t);
  // As tsc writes it, without names.
  const plain = {
    version: 3,
    names: [],
    sources: ["../src/cart.js"],
    mappings: "AAAA;AACA;AACA;AACA",
  };
  await upload("1", "cart.js", plain);
  const read = async (stack: string) => (await latest(await add(traced(stack, "1"))))?.stack;
  assert.equal(
    await read("x\n    at Cart.add (/app/dist/cart.js:2:9)"),
    "x\n    at Cart.add (src/cart.js:2:1)",
  );
  // A map that is broken in the database doesn't cost the error.
  store.run("UPDATE maps SET body = ?", Buffer.from("broken"));
  const event = {
    time: 0,
    kind: "error",
    ...traced("at add (/app/dist/cart.js:2:9)", "1"),
  } as Event;
  const fresh = new (store.maps.constructor as new (one: Store) => Store["maps"])(store);
  t.mock.method(console, "error", () => undefined);
  assert.deepEqual(fresh.resolve(project, event).event, event);
  // Until it is sent again.
  await store.write(() =>
    fresh.add(project, "1", "cart.js", Buffer.from(JSON.stringify(plain)), Date.now()),
  );
  assert.match(JSON.stringify(fresh.resolve(project, event).event), /src\/cart\.js:2:1/);
});

test("leaves out what a minifier or a long message adds", async (t) => {
  const { store, upload, add, latest } = await start(t);
  await upload("1", "a.js", ONE.map);
  const [, at] = /amountOf|\((\S+)\)/.exec(failIn(ONE.code, "/app/a.js")) ?? [];
  const readable = async (stack: string) => {
    const issue = await add(traced(stack, "1"));
    return [store.issue(issue)?.place, (await latest(issue))?.stack] as [string, string];
  };
  // The class has a new name in each build, and the method doesn't.
  for (const name of ["t.handleSubmit", "r2.handleSubmit [as onClick]", "async t.handleSubmit"])
    assert.equal(
      (await readable(`Error: x\n    at ${name} (${at})`))[0],
      "handleSubmit in price.ts",
    );
  const long = `Error: ${'"a": 1,\n'.repeat(300)}`;
  assert.match((await readable(`${long}\n    at n (${at})`))[1], /src\/price\.ts:12:26/);
  // An installed library with a file of the same name.
  const library = String(at).replace("/app/", "/app/node_modules/pg/");
  assert.match((await readable(`Error: x\n    at n (${library})`))[1], /node_modules\/pg\/a\.js/);
  // A function without a name isn't called what its caller calls it.
  const caller = String(at).replace(/\d+$/, String(ONE.code.indexOf("e(r)}") + 1));
  assert.match(
    (await readable(`x\n    at n (${at})\n    at c (${caller})`))[1],
    /at priceOrder \(src/,
  );
  assert.match(
    (await readable(`x\n    at ${at}\n    at c (${caller})`))[1],
    /at src\/price\.ts:12/,
  );
  // A folder with a space.
  for (const folder of ["C:\\Program Files\\Shop\\a.js", "C:\\Program Files (x86)\\a.js"])
    for (const line of [`n (${folder}:1:1)`, `${folder}:1:200`])
      assert.match(
        (await readable(`Error: x\n    at ${line}`))[1],
        line.endsWith("200") ? /at src\/\w+\.ts:/ : /a\.js:1:1/,
      );
  // A method keeps its name, and a small script is minified too.
  assert.match((await readable(`x\n    at t.add (${at})`))[1], /at add \(src/);
  await upload("1", "small.js", { ...ONE.map, mappings: "AAAA,CAAC" });
  assert.match((await readable("x\n    at t (/small.js:1:2)"))[1], /at src\/price/);
  // A library calls each of them by the name of its own variable.
  await upload("1", "vendor.js", {
    ...ONE.map,
    sources: ONE.map.sources.map((_, index) => `../node_modules/lib/${index}.js`),
    names: ONE.map.names.map(() => "listener"),
  });
  const vendor = caller.replace("a.js", "vendor.js");
  assert.match(
    (await readable(`x\n    at n (${at})\n    at c (${vendor})`))[1],
    /at src\/price\.ts:12/,
  );
  // What the object calls it doesn't change.
  assert.match(
    (await readable(`x\n    at e.<computed> [as append] (${at})`))[1],
    /at append \(src/,
  );
  // A handler that is called on an element, and a function that calls itself without end.
  assert.match((await readable(`x\n    at HTMLButtonElement.n (${at})`))[1], /at src\/price/);
  const deep = Array(150).fill(`    at n (${at})`).join("\n");
  assert.doesNotMatch((await readable(`x\n${deep}`))[1], /a\.js/);
  // So does the app's own helper.
  const helper = "https://shop.example/helper.js";
  await upload("1", "helper.js", {
    version: 3,
    names: ["callback"],
    sources: ["retry.ts"],
    mappings: `AAAAA${",CAAC".repeat(40)}`,
  });
  assert.match(
    (await readable(`x\n    at n (${at})\n    at c (${helper}:1:1)`))[1],
    /at src\/price\.ts:12/,
  );
  // Safari, in a function without a name, and outside of a function.
  const bare = await readable(`https://shop.example${at}\nn@${at}`);
  assert.equal(bare[0], "price.ts");
  assert.match(bare[1], /^    at src\/price\.ts:12:26\n/);
  // Safari, outside of a function.
  assert.match((await readable(`n@${at}\nmodule code@${at}`))[1], /at src\/price\.ts:12:26$/);
});

test("ends a section of a map where the next one starts", async (t) => {
  const { upload, add, latest } = await start(t);
  const part = (column: number, source: string, mappings: string) => ({
    offset: { line: 0, column },
    map: { version: 3, names: [], sources: [source], mappings },
  });
  // The first has places at 0, 10 and 20. The second starts at 15, and its first place is at 17.
  const sections = [part(0, "a.ts", "AAAA,UAAU,UAAU"), part(15, "b.ts", "EAAA,KAAK")];
  assert.equal(await upload("1", "a.js", { version: 3, sections }), 200);
  const stack = [1, 11, 15, 16, 18, 23].map((column) => `    at (/a.js:1:${column})`).join("\n");
  const event = await latest(await add(traced(stack.replaceAll("at (", "at x ("), "1")));
  assert.deepEqual(String(event?.stack).match(/[ab]\.ts:\d+:\d+/g), [
    "a.ts:1:1",
    "a.ts:1:11",
    "a.ts:1:11",
    "b.ts:1:1",
    "b.ts:1:6",
  ]);
});

test("reads a map that isn't in order, and never loses an error to an odd frame", async (t) => {
  const { upload, add, latest } = await start(t);
  await upload("1", "a.js", { version: 3, names: [], sources: ["a.ts"], mappings: "UAAA,LACA" });
  const event = await latest(await add(traced("at x (/a.js:1:6)\nat x (/a.js:1:11)", "1")));
  assert.deepEqual(String(event?.stack).match(/a\.ts:\d+:\d+/g), ["a.ts:2:1", "a.ts:1:1"]);
  const odd = { filename: "/a.js", lineno: { toString: 1 }, colno: 1, function: { toString: 1 } };
  t.mock.method(console, "error", () => undefined);
  assert.ok(
    await add({
      release: "1",
      data: { exception: { values: [{ stacktrace: { frames: [odd] } }] } },
    }),
  );
});

test("finds the app's file below many others", async (t) => {
  const { store, upload, add } = await start(t);
  await upload("1", "server.js", ONE.map);
  const at = /\((\S+)\)/.exec(failIn(ONE.code, "/app/server.js"))?.[1];
  const libraries = Array.from(
    { length: 20 },
    (_, index) => `    at get (/app/node_modules/pg/${index}.js:1:1)`,
  );
  const issue = await add(traced(["x", ...libraries, `    at n (${at})`].join("\n"), "1"));
  assert.equal(store.issue(issue)?.place, "price.ts");
});

test("one error with very many frames takes no longer than others", async (t) => {
  const { store, project, upload } = await start(t);
  const names = Array.from({ length: 50 }, (_, index) => `name${index}`);
  const mappings = `AAAAA${",CAACC".repeat(49)}${",CAAC".repeat(200_000)}`;
  await upload("1", "a.js", { version: 3, names, sources: ["a.ts"], mappings });
  const lines = Array.from({ length: 30_000 }, (_, index) => {
    return `    at n (/a.js:1:${index % 2 ? 150_000 : 1 + (index % 50)})`;
  });
  const event = { time: 0, kind: "error", ...traced(lines.join("\n"), "1") } as Event;
  const started = performance.now();
  store.maps.resolve(project, event);
  assert.ok(performance.now() - started < 3000, String(performance.now() - started));
});

test("a map with an odd folder doesn't hold up the server", async (t) => {
  const { upload } = await start(t);
  const started = performance.now();
  const sources = Array.from({ length: 50_000 }, () => "a");
  const sourceRoot = `${"?".repeat(498)}\n`;
  await upload("1.0", "x.js", { ...ONE.map, sources, sourceRoot });
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

test("reads the same places as Node does", async (t) => {
  const { store, project, upload } = await start(t);
  for (const { map, code } of [ONE, TWO]) {
    await upload("1", "a.js", map);
    const node = new SourceMap({ ...map, file: "", sourceRoot: "" });
    for (let column = 1; column <= code.length; column += 1) {
      const event = { time: 0, kind: "error", ...traced(`at x (/a.js:1:${column})`, "1") } as Event;
      const entry = node.findEntry(0, column - 1);
      const expected =
        "originalSource" in entry && entry.originalSource
          ? `    at ${entry.originalSource.replace("../", "")}:${entry.originalLine + 1}:${entry.originalColumn + 1}`
          : `at x (/a.js:1:${column})`;
      const data = store.maps.resolve(project, event).event.data as {
        attributes: Record<string, string>;
      };
      assert.equal(data.attributes["exception.stacktrace"], expected);
    }
  }
});
