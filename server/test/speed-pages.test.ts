import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { Store } from "../src/store.ts";
import type { Load } from "../src/vitals.ts";

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
/** In the middle of an hour, so that no test runs over the end of one. */
const NOW = Math.floor(Date.now() / HOUR) * HOUR - HOUR / 2;

async function start(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const url = new URL("https://hoof.example");
  const server = serve(store, new Alerts(store, []), "admin", url, () => NOW);
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const login = await fetch(`${origin}/login`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ name: "Sam", token: "admin" }),
  });
  const cookie = String(login.headers.get("set-cookie")).split(";")[0] as string;
  const ask = (path: string) => fetch(origin + path, { headers: { cookie } });
  const see = async (path: string) => (await ask(path)).text();
  /** So many loads of a page that are all alike. */
  const add = (count: number, page: string, values: Load["values"], more = {}, time = NOW) => {
    const load: Load = { env: "production", device: "phone", page, values, ...more };
    return store.write(() => store.vitals.add(1, Array<Load>(count).fill(load), time));
  };
  return { store, see, ask, add };
}

const plain = (text: string) =>
  text
    .replace(/<span class="verdict (\w+)"[^>]*>/g, "[$1]")
    .replace(/<[^>]*>/g, " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replace(/\s+/g, " ")
    .trim();
/** The rows of the table with this name, as text. */
const rowsOf = (page: string, name: string) => {
  const table = page.split(`aria-label="${name}"`)[1]?.split("</table>")[0] ?? "";
  return [...(table.split("<tbody>")[1] ?? "").matchAll(/<tr[^]*?<\/tr>/g)].map(([row]) =>
    plain(row),
  );
};
const namesOf = (page: string) => rowsOf(page, "Pages").map((row) => row.split(" ")[0]);

test("the pages that hurt the most visitors are first", async (t) => {
  const { see, add } = await start(t);
  await add(200, "/fine", { lcp: 1000, inp: 50, cls: 0 });
  await add(20, "/fair", { lcp: 3000 });
  await add(11, "/poor", { lcp: 9000, inp: 900, cls: 0.5 });
  await add(1, "/fine-too", { cls: 0 }, { device: "desktop" });
  const page = await see("/speed");
  // Those that are poor count twice, but not for each of the three numbers.
  assert.deepEqual(rowsOf(page, "Pages"), [
    "/poor [poor] 9.5 s [poor] 850 ms [poor] 0.50 11",
    "/fair [fair] 3.2 s – – 20",
    "/fine [good] 1.1 s [good] 47 ms [good] < 0.01 200",
    "/fine-too – – [good] < 0.01 1",
  ]);
  assert.match(page, /title="Poor, of 11 loads"/);
  assert.match(page, /title="Good, of 1 load"/);
  assert.deepEqual(namesOf(await see("/speed?device=desktop")), ["/fine-too"]);
  assert.deepEqual(namesOf(await see("/speed?text=TOO")), ["/fine-too"]);
  assert.match(await see("/speed?text=%3Cb%3Enope"), /No page has “&lt;b&gt;nope”/);
  const tablet = await see("/speed?device=tablet");
  assert.match(plain(tablet), /Nothing was counted here on a tablet in the last 24 hours/);
  assert.doesNotMatch(tablet, /<details class="part" open>/);
  // One of a time and a device that aren't there is as none.
  assert.equal(namesOf(await see("/speed?hours=1&device=toString")).length, 4);
});

test("a page is compared with one week before only when all of that was counted", async (t) => {
  const { see, add } = await start(t);
  const before = NOW - WEEK;
  await add(60, "/a", { lcp: 2000, inp: 100, cls: 0.3 }, {}, before);
  await add(60, "/a", { lcp: 5000, inp: 180, cls: 0.05 });
  const row = async (path = "/speed") => rowsOf(await see(path), "Pages")[0]!;
  assert.doesNotMatch(await row(), /was/, "the counts begin in that time");
  assert.doesNotMatch(await see("/speed/1"), />(↑ |)was /);

  await add(1, "/old", { cls: 0 }, {}, before - 24 * HOUR);
  assert.doesNotMatch(await row(), /was/, "nor when they begin in its first hour");
  assert.doesNotMatch(await see("/speed/1"), />(↑ |)was /);
  await add(1, "/old", { cls: 0 }, {}, before - 25 * HOUR);
  // 60 loads in 25 hours, of which half of the last one isn't over.
  assert.equal(
    await row(),
    "/a [poor] 5.1 s ↑ was 2 s [good] 190 ms was 100 ms [good] 0.05 ↓ was 0.31 60 was about 59",
  );
  const page = await see("/speed/1");
  assert.match(plain(page), /5\.1 s Poor ↑ was 2 s .* 190 ms Good was 100 ms .* 0\.05 Good ↓ was/);
  // For seven days, it goes back 14.
  assert.doesNotMatch(await row("/speed?hours=168"), /was/);

  // Another environment, whose counts began later.
  await add(60, "/a", { lcp: 2000 }, { env: "staging" }, before);
  await add(60, "/a", { lcp: 5000 }, { env: "staging" });
  assert.doesNotMatch(await row("/speed?env=Staging"), /was/);
  const [first, second] = rowsOf(await see("/speed"), "Pages");
  assert.notEqual(first!.includes("was"), second!.includes("was"));
});

test("a small change, or one that nobody feels, or of a few loads, isn't marked", async (t) => {
  const { see, add } = await start(t);
  await add(1, "/old", { cls: 0 }, {}, NOW - WEEK - 30 * HOUR);
  const both = async (page: string, count: number, old: Load["values"], now: Load["values"]) => {
    await add(count, page, old, {}, NOW - WEEK);
    await add(count, page, now);
  };
  await both("/few", 49, { lcp: 3000 }, { lcp: 9000 });
  await both("/felt", 50, { lcp: 3000 }, { lcp: 9000, inp: 900 });
  await both("/small", 50, { lcp: 3000 }, { lcp: 4100 });
  await both("/good", 50, { inp: 20 }, { inp: 190 });
  const rows = rowsOf(await see("/speed"), "Pages");
  assert.deepEqual(
    rows.filter((row) => row.includes("↑")).map((row) => row.split(" ")[0]),
    ["/felt"],
  );
  assert.equal(rows.filter((row) => row.includes("was")).length, 4);
  assert.ok(rows.every((row) => !row.includes("was –")));
});

test("a list of pages has an end, and says so", async (t) => {
  const { store, see, add } = await start(t);
  // One that was only counted by a clock that was ahead.
  await add(1, "/ahead", { cls: 0 }, {}, NOW + 50 * HOUR);
  await store.write(() => store.traces.setBack(NOW));
  assert.match(await see("/speed"), /No page loads/);
  for (let n = 0; n < 103; n++) await add(1, `/n${n}`, { cls: 0 });
  const page = await see("/speed");
  assert.equal(rowsOf(page, "Pages").length, 100);
  assert.match(page, /the first 100 of 103/);
});

test("one page has its numbers, how many loads were good, and its devices", async (t) => {
  const { see, ask, add } = await start(t);
  await add(200, "/a/:id", { lcp: 2000, cls: 0.02 });
  await add(1, "/a/:id", { lcp: 90_000 });
  await add(99, "/a/:id", { lcp: 90_000, inp: 9000, cls: 9 }, { device: "desktop" });
  await add(1, "/a/:id", { lcp: 1000 }, { env: "staging" });
  // Each of its devices leads to all of it.
  const page = await see("/speed/2");
  assert.equal(await see("/speed/1"), page.replaceAll("/speed/2", "/speed/1"));
  const text = plain(page);
  assert.match(text, /Main content shown after \[poor\] > 57 s Poor 67% good, 0% needed work, 33%/);
  assert.match(text, /Answers a click after \[poor\] > 4\.2 s Poor 0% good, .* 100% poor, of 99/);
  assert.match(text, /Layout jumps \[poor\] > 2\.12 Poor/);
  assert.match(page, /<rect class="good" x="0" width="66\.6/);
  assert.doesNotMatch(page, /<rect class="fair"/);
  assert.deepEqual(rowsOf(page, "Devices"), [
    "Phone [good] 2 s – [good] 0.02 201",
    "Desktop [poor] > 57 s [poor] > 4.2 s [poor] > 2.12 99",
  ]);
  // The charts use the same words.
  assert.match(page, /UTC: &gt; 57 s</);
  assert.match(page, /UTC: &gt; 2\.12</);
  assert.doesNotMatch(page, /<span>&gt;/, "a line of the scale is exact");
  assert.match(page, /UTC: 300</);
  assert.match(page, /UTC: not sent</);
  assert.doesNotMatch(page, /UTC: 0</, "before the counts begin, nobody knows");
  // The first day is a whole one, also when the seven days begin later in it.
  const day = 24 * HOUR;
  await add(7, "/a/:id", { cls: 0 }, {}, Math.floor((NOW - WEEK) / day) * day);
  const week = await see("/speed/1?hours=168");
  assert.match(plain(week), /each day is a whole one in UTC/);
  assert.match(week, /00:00 UTC: 7</);
  assert.equal((await ask("/speed/99")).status, 404);
});

test("a load that wasn't good is never rounded away", async (t) => {
  const { see, add } = await start(t);
  await add(999, "/", { lcp: 2500, cls: 0 });
  await add(1, "/", { lcp: 9000 });
  const text = plain(await see("/speed/1"));
  assert.match(text, /\[good\] 2\.3 s Good > 99% good, 0% needed work, < 1% poor, of 1,000/);
  // Nobody touched it, so there is nothing to say.
  assert.match(text, /Answers a click after – Until/);
});

test("a release says whether it is slower than the one before", async (t) => {
  const { see, add } = await start(t);
  const yesterday = NOW - 20 * HOUR;
  await add(50, "/", { lcp: 2000 }, { release: "1" }, yesterday);
  await add(49, "/", { lcp: 9000 }, { release: "2" }, yesterday + HOUR);
  await add(50, "/", { lcp: 5000 }, { release: "3" }, yesterday + 2 * HOUR);
  await add(50, "/", { lcp: 2000 }, { release: "4" });
  await add(50, "/", { lcp: 9000 });
  const rows = rowsOf(await see("/speed/1"), "Releases");
  // The first two share an hour, and nobody knows when loads without a release came.
  assert.deepEqual(rows.slice(0, 2).sort(), [
    "4 shows faster than 3 30 min ago [good] 2 s – – 50",
    "Not said 30 min ago [poor] 9.5 s – – 50",
  ]);
  assert.deepEqual(rows.slice(2), [
    "3 18 h ago [poor] 5.1 s – – 50",
    "2 19 h ago [poor] 9.5 s – – 49",
    "1 20 h ago [good] 2 s – – 50",
  ]);
  for (let n = 0; n < 8; n++) await add(1, "/", { lcp: 1 }, { release: `x${n}` }, NOW - n * HOUR);
  assert.match(await see("/speed/1"), /the newest one and those with the most loads, of 13\./);
});

test("two releases of the same hour have an order only with their deploys", async (t) => {
  const { store, see, add } = await start(t);
  await add(50, "/", { lcp: 2000, inp: 600, cls: 0.02 }, { release: "1" });
  await add(50, "/", { lcp: 5000, inp: 100, cls: 0.4 }, { release: "2" });
  await add(50, "/", { lcp: 90_000 });
  const flags = async () =>
    [...(await see("/speed/1")).matchAll(/<span class="flag[^>]*>([^<]*)/g)].map(([, one]) => one);
  assert.deepEqual(await flags(), []);
  const deploy = (release: string, minutes: number, service = "web") =>
    store.write(() =>
      store.deploy(1, { release, env: "Production", service, commits: [] }, NOW - minutes * 60_000),
    );
  await deploy("1", 20);
  assert.deepEqual(await flags(), []);
  await deploy("2", 10);
  assert.deepEqual(await flags(), [
    "shows slower than 1",
    "answers faster than 1",
    "jumps more than 1",
  ]);
  assert.match(rowsOf(await see("/speed/1"), "Releases").join("; "), /1 Deployed 20 min ago/);
  // Which of two services sent it can't be known.
  await deploy("2", 5, "api");
  assert.deepEqual(await flags(), []);
});

test("without any page, the exact lines say how to begin", async (t) => {
  const { store, see, add } = await start(t);
  const key = store.projects()[0]!.keys[0]!.key;
  const page = await see("/speed");
  assert.match(page, /<h2>No page loads<\/h2>/);
  assert.match(page, /<details class="part" open>/);
  assert.match(page, new RegExp(`init\\({ dsn: "https://${key}@hoof\\.example/\\d+", release`));
  assert.match(page, /import { init } from "hoofbeat\/browser";/);
  await add(1, "/", { cls: 0 }, { env: "only-pages" });
  await add(1, "/", { cls: 0 });
  const some = await see("/speed");
  assert.doesNotMatch(some, /<details class="part" open>/);
  // Its environments can be chosen, and it is in the side bar, which the links keep.
  assert.match(some, /href="\/speed\?env=only-pages"/);
  assert.match(await see("/?env=only-pages"), /href="\/speed\?env=only-pages"/);
  assert.match(
    await see("/speed?env=only-pages"),
    /href="\/speed\/1\?env=only-pages&amp;hours=24"/,
  );
});

test("no release is blamed for what one that isn't told may have done", async (t) => {
  const { see, add } = await start(t);
  const load = (hours: number, release: string, count: number, lcp: number) =>
    add(count, "/", { lcp }, { release }, NOW - hours * HOUR);
  const flags = async () => /<span class="flag[^>]*>([^<]*)/.exec(await see("/speed/1"))?.[1];
  for (let n = 0; n < 9; n++) await load(20 - n, `r${n}`, 50, 2000);
  await load(2, "new", 50, 9000);
  assert.equal(await flags(), "shows slower than r8", "all ten are told");
  // Only the newest and the nine with the most loads are, so this one isn't.
  await load(9, "between", 1, 9000);
  assert.equal(await flags(), undefined);
});

test("endpoints and pages don't push each other's environments out of the menu", async (t) => {
  const { store, see, add } = await start(t);
  const requests = [{ endpoint: "GET /", time: NOW, ms: 1, hasFailed: false }];
  const part = { trace: "a".repeat(32), env: "of-an-endpoint", time: NOW, spans: [], requests };
  await store.write(() => store.traces.add(1, [part], NOW - 2 * HOUR));
  for (let n = 0; n < 25; n++) await add(1, "/", { cls: 0 }, { env: `page-${n}` });
  const page = await see("/speed");
  assert.match(page, /env=of-an-endpoint"/);
  assert.equal(new Set(page.match(/env=page-\d+/g)).size, 20);
});
