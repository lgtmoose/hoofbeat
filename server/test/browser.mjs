// Tries the script of the pages in a real Chromium: `pnpm test:browser`. It needs Playwright, which
// isn't a dependency because it downloads a browser, so `pnpm check` doesn't run this.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Alerts } from "../src/alerts.ts";
import { serve } from "../src/http.ts";
import { Store } from "../src/store.ts";

const { chromium } = createRequire(import.meta.url)("playwright");

/** The list of errors with two in it, in a browser whose clock stands still. */
async function start(t, viewport) {
  const folder = mkdtempSync(join(tmpdir(), "hoofbeat-"));
  const store = await Store.open(folder);
  await store.write(() => store.addProject("test"));
  const url = new URL("http://127.0.0.1");
  const server = serve(store, new Alerts(store, []), "admin", url).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
    await store.close();
    rmSync(folder, { recursive: true });
  });
  const fail = async (type) => {
    const event = { time: Date.now(), kind: "error", type, message: "it broke" };
    await store.write(() => store.addEvents(1, [event]));
    await store.flush();
  };
  await fail("First");
  await fail("Second");

  const page = await browser.newPage({ viewport });
  await page.clock.install();
  await page.goto(`http://127.0.0.1:${server.address().port}/login?next=/errors`);
  await page.fill("[name=name]", "Sam");
  await page.fill("[name=token]", "admin");
  await page.locator("form:has([name=token]) button").click();
  await page.waitForURL("**/errors");
  /** Lets the page ask for what is new, and waits until it has dealt with the answer. */
  const refresh = async () => {
    const answered = Promise.race(
      ["requestfinished", "requestfailed"].map((name) => page.waitForEvent(name)),
    );
    await page.clock.runFor(30_000);
    await answered;
    await page.evaluate(() => new Promise((resolve) => requestIdleCallback(resolve)));
  };
  return {
    page,
    fail,
    refresh,
    row: (words) => page.locator("tbody tr", { hasText: words }),
    stale: page.locator(".stale"),
    rows: () => page.locator("tbody tr").count(),
  };
}

test("a list gets what is new, and the focus and what is ticked stay", async (t) => {
  const { page, fail, refresh, row, rows } = await start(t);
  await row("First").locator("a").focus();
  await fail("Third");
  await refresh();
  assert.equal(await rows(), 3);
  assert.match(await page.evaluate(() => document.activeElement.textContent), /First/);

  const box = row("Second").locator("input");
  await box.check();
  await fail("Fourth");
  await refresh();
  assert.equal(await rows(), 3, "nothing moves under somebody's hands");
  assert.ok(await box.isChecked());
  await box.uncheck();
  await refresh();
  assert.equal(await rows(), 4);
});

for (const width of [1280, 390])
  test(`a page that isn't up to date says so until there is an answer, ${width} px wide`, async (t) => {
    const { page, refresh, row, stale } = await start(t, { width, height: 800 });
    const title = await page.title();
    const box = row("First").locator("input");
    await box.check();
    await page.route("**/errors", (route) => route.abort());
    await refresh();
    assert.match(await stale.textContent(), /^Not updated since /);
    assert.match(await page.title(), /^Not updated since /);
    const [strip, buttons] = [await stale.boundingBox(), await page.locator(".bulk").boundingBox()];
    assert.ok(strip.y + strip.height <= buttons.y, "both are in sight");

    await page.unroute("**/errors");
    await refresh();
    assert.equal(await stale.count(), 0);
    assert.equal(await page.title(), title);
    assert.ok(await box.isChecked());
  });

test("what a form did, or why it was refused, stays while the list goes on", async (t) => {
  const { page, fail, refresh, row, rows } = await start(t);
  const said = () => page.locator("[data-told]").allTextContents();
  await row("First").locator("input").check();
  await page.locator("button[value=merge]").click();
  await page.waitForSelector("[role=alert]");
  await fail("Third");
  await refresh();
  assert.equal(await rows(), 3);
  assert.deepEqual(await said(), ["Choose two or more errors to merge."]);
  await refresh();
  assert.deepEqual(await said(), ["Choose two or more errors to merge."]);

  await row("First").locator("input").check();
  await page.locator("button[value=fixed]").click();
  await page.waitForSelector("[role=status]");
  await fail("Fourth");
  await refresh();
  assert.equal(await rows(), 3);
  assert.deepEqual(await said(), ["Marked."]);
});

test("a time or a chart in a row says more on hover, and still opens the row", async (t) => {
  const { page, row } = await start(t);
  for (const what of ["time[title]", "svg"]) {
    const part = row("First").locator(what).first();
    // Nothing can be hovered while one page turns into the next.
    await page.waitForFunction(
      (one) => {
        const { x, y, width, height } = one.getBoundingClientRect();
        return one.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      },
      await part.elementHandle(),
      { timeout: 5000 },
    );
    await part.click();
    await page.waitForURL(/\/errors\/\d+/);
    await page.goBack();
  }
});

test("Enter in the checkbox of a row opens the row, and marks nothing", async (t) => {
  const { page, row, rows } = await start(t);
  await page.locator("[data-all]").press("Enter");
  await row("First").locator("input").click();
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/errors\/\d+/);
  await page.goBack();
  assert.equal(await rows(), 2);
});
