// Makes the pages quicker to use: keys, a quick search, and lists that stay up to date. Every page
// works without this. It only follows links and sends forms that are on the page.
const $ = (what, from = document) => from.querySelector(what);
const all = (what, from = document) => [...from.querySelectorAll(what)];
document.documentElement.classList.add("js");

/** What was already open when the page came isn't somebody's choice. */
const born = new WeakSet(all("details[open]"));
if (new URL(location).searchParams.has("done")) {
  const url = new URL(location);
  url.searchParams.delete("done");
  history.replaceState(history.state, "", url);
}

// The page stays up to date, but never under somebody's hands.
function isChanged(field) {
  if (field.type === "checkbox" || field.type === "radio")
    return field.checked !== field.defaultChecked;
  if (field.tagName === "SELECT")
    return [...field.options].some((one) => one.defaultSelected && !one.selected);
  return field.value !== field.defaultValue;
}
const TYPED = "input:not([type=checkbox]), select, textarea";
const isBusy = (main) =>
  $("dialog[open]") ||
  // A link or a button can have the focus for hours.
  (main.contains(document.activeElement) && document.activeElement.matches(TYPED)) ||
  !getSelection().isCollapsed ||
  all("details[open]", main).some((one) => !born.has(one)) ||
  all("input, select, textarea", main).some(isChanged);

/** Puts what is new in place of what is old, where the focus stays on the same thing. */
function replace(old, next) {
  if (old.innerHTML === next.innerHTML) return;
  const focus = focused(old);
  old.replaceChildren(...next.childNodes);
  focus();
}
/** Finds what has the focus in the next page: in the row with the same address, if it is in one. */
function focused(main) {
  const old = document.activeElement;
  if (!main.contains(old)) return () => {};
  const rowOf = (one) => $("a", one)?.getAttribute("href");
  const row = old.closest("tbody tr");
  const address = row && rowOf(row);
  const keyOf = (one) =>
    [
      one.tagName,
      one.getAttribute("href"),
      one.name,
      one.value,
      one.tagName !== "A" && one.textContent,
    ].join();
  const key = keyOf(old);
  return () => {
    const place = address ? all("tbody tr", main).find((one) => rowOf(one) === address) : main;
    if (!place) return;
    const same = all("a, button, summary, input", place).find((one) => keyOf(one) === key);
    (same ?? (address && $("a", place)))?.focus({ preventScroll: true });
  };
}

/** When the page was as it is now. */
let fresh = new Date();
let isAsking = false;
async function next() {
  // Without an end, a server that is gone could keep the page waiting for minutes.
  const answer = await fetch(location.href, { signal: AbortSignal.timeout(10_000) });
  if (answer.redirected) return location.reload();
  const page = new DOMParser().parseFromString(await answer.text(), "text/html");
  if (!answer.ok || !$("main[data-live]", page)) throw new Error("This is not the page.");
  return page;
}
async function renew() {
  const main = $("main[data-live]");
  // One that also reloads without the script says how things are in its tab.
  if (!main || isAsking || (document.hidden && !main.dataset.live)) return;
  isAsking = true;
  // Somebody who types should also know that nothing is new. Only the page waits for them.
  const page = await next().catch(() => false);
  isAsking = false;
  if (page === false) return warn(main);
  if (!page) return;
  $(".stale", main)?.remove();
  document.title = page.title;
  if (isBusy(main)) return;
  // What the last form did is only on this page. It isn't read out again.
  const told = all("[data-told]", main).map((one) => one.cloneNode(true));
  for (const one of told) one.removeAttribute("role");
  $(".content", page).prepend(...told);
  replace(main, $("main", page));
  all("details[open]", main).forEach((one) => born.add(one));
  replace($("#pages"), $("#pages", page));
  fresh = new Date();
}
/** Says that the page is old. It goes away with the next answer. */
function warn(main) {
  if ($(".stale", main)) return;
  const isToday = fresh.toDateString() === new Date().toDateString();
  const day = isToday ? {} : { dateStyle: "medium" };
  const words = `Not updated since ${fresh.toLocaleString([], { ...day, timeStyle: "short" })}`;
  const box = make("p", `${words}. Hoofbeat doesn't answer as it should.`, "stale");
  box.setAttribute("role", "alert");
  main.append(box);
  document.title = `${words} · Hoofbeat`;
}
const every = Math.min(parseInt($("main").dataset.live, 10) || 30, 30);
setInterval(() => void renew(), every * 1000);
document.addEventListener("visibilitychange", () => void (document.hidden || renew()));

const make = (tag, text, className = "") =>
  Object.assign(document.createElement(tag), { textContent: text, className });
function dialog(name) {
  const box = make("dialog", "", name);
  box.addEventListener("click", ({ target }) => target === box && box.close());
  document.body.append(box);
  return box;
}

// Ctrl K: jump to a page, a job or an error.
let finder;
let asked = 0;
function find() {
  if (!finder) {
    finder = dialog("finder");
    finder.setAttribute("aria-label", "Search");
    const field = Object.assign(make("input"), {
      type: "search",
      placeholder: "Go to a page, a job or an error",
    });
    field.setAttribute("aria-label", field.placeholder);
    field.addEventListener("input", () => void show(field.value));
    finder.append(field, make("ul"));
    finder.addEventListener("keydown", (event) => {
      const links = [field, ...all("a", finder)];
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (event.key === "Enter" && event.target === field) links[1]?.click();
      if (!step) return;
      event.preventDefault();
      links.at((links.indexOf(document.activeElement) + step) % links.length).focus();
    });
  }
  const field = $("input", finder);
  field.value = "";
  finder.showModal();
  void show("");
}
async function show(text) {
  const turn = ++asked;
  const draw = (found) =>
    $("ul", finder).replaceChildren(
      ...found.map(({ to, words, note }) => {
        const link = Object.assign(make("a"), { href: to });
        link.append(make("span", words), make("small", note));
        const item = make("li");
        item.append(link);
        return item;
      }),
    );
  // As in the names: a pasted text can have a tab or two spaces.
  const wanted = text.replace(/\s+/g, " ").trim().toLowerCase();
  const pages = all(".side nav > a")
    .map((link) => ({ to: link.href, words: $("span", link).textContent, note: "Page" }))
    .filter(({ words }) => words.toLowerCase().includes(wanted));
  draw(pages);
  if (!wanted) return;
  await new Promise((done) => setTimeout(done, 120));
  if (turn !== asked) return;
  // The project and environment of the page go along.
  const query = new URLSearchParams(location.search);
  query.set("text", text);
  const answer = await fetch(`/find?${query}`).catch(() => undefined);
  const found = answer?.ok && !answer.redirected ? await answer.json() : [];
  if (turn === asked) draw([...pages, ...found]);
}

let keys;
function help() {
  if (!keys) {
    keys = dialog("keys");
    keys.append(make("h2", "Keys"), make("dl", "", "props"));
    for (const [key, words] of [
      ["Ctrl K", "Go to a page, a job or an error"],
      ["/", "Search in this list"],
      ["j  k", "Next and previous row"],
      ["Enter", "Open the row"],
      ["← →", "Close and open a row of a timeline"],
      ["x", "Choose the row"],
      ["e", "Mark as fixed"],
      ["g h", "Jobs"],
      ["g e", "Errors"],
      ["g a", "Alerts"],
      ["g r", "Releases"],
      ["?", "These keys"],
    ]) {
      const line = make("div");
      line.append(make("dt", words), make("dd"));
      line.lastChild.append(make("kbd", key));
      $("dl", keys).append(line);
    }
  }
  keys.showModal();
}

/** The rows of a timeline that aren't inside of a closed one. */
const spans = () =>
  all(".timeline li > details > summary").filter(
    (one) => !one.parentElement.parentElement.closest("details:not([open])"),
  );
const onSpan = () => document.activeElement.closest(".timeline li > details > summary");
/** Goes through a timeline as through folders. */
function walk(key) {
  const here = onSpan();
  if (!here) return false;
  const row = here.parentElement;
  const step = { ArrowDown: 1, ArrowUp: -1 }[key];
  const rows = spans();
  const next = step && rows[rows.indexOf(here) + step];
  if (next) next.focus();
  // At either end, the browser scrolls to what is beyond it.
  else if (step) return false;
  else if (key === "ArrowRight" && !row.open) row.open = true;
  else if (key === "ArrowRight") rows[rows.indexOf(here) + 1]?.focus();
  else if (key === "ArrowLeft" && row.open) row.open = false;
  else if (key === "ArrowLeft") $("summary", row.parentElement.closest("details") ?? row).focus();
  else return false;
}

const PAGES = { h: "/", e: "/errors", a: "/alerts", r: "/releases" };
let went = 0;
function press(key) {
  const rows = all("main .list tbody tr").filter((row) => $("a", row));
  const row = document.activeElement.closest("main .list tbody tr");
  const step = (by) => $("a", rows[Math.max(0, rows.indexOf(row) + by)] ?? rows.at(-1))?.focus();
  if (Date.now() - went < 1000 && PAGES[key]) {
    const link = all(".side nav > a").find((one) => one.pathname === PAGES[key]);
    return link?.click();
  }
  went = key === "g" ? Date.now() : 0;
  if (row === null && "jk".includes(key) && $(".timeline")) {
    if (onSpan()) walk(key === "j" ? "ArrowDown" : "ArrowUp");
    else spans()[0]?.focus();
    return;
  }
  if (key === "/") $("main input[type=search]")?.focus();
  else if (key === "?") help();
  else if (key === "j") step(1);
  else if (key === "k") step(-1);
  // In a checkbox, the browser would send the form, and mark errors as fixed.
  else if (key === "Enter" && document.activeElement.matches(".list [type=checkbox]"))
    $("a", row ?? make("i"))?.click();
  else if (key === "x") $("input[type=checkbox]", row ?? make("i"))?.click();
  else if (key === "e") {
    const box = row && !$("main tbody :checked") && $("input[name=id]", row);
    if (box) box.checked = true;
    if (box || !rows.length || !$("main tbody input[name=id]") || $("main tbody :checked"))
      $("main button[name=status][value=fixed]")?.click();
  } else return false;
}

addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (!$("dialog[open]")) find();
    return;
  }
  const { target } = event;
  if (event.key === "Escape") all("details.menu[open]").forEach((one) => (one.open = false));
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.repeat && !["j", "k", "ArrowDown", "ArrowUp"].includes(event.key)) return;
  if ($("dialog[open]") || target.closest?.(TYPED)) return;
  if (walk(event.key) !== false || press(event.key) !== false) event.preventDefault();
});

addEventListener("click", (event) => {
  const { target } = event;
  if (target.closest?.(".find")) find();
  // A time or a chart in a row lies above the link that fills it, so that it can say more on hover.
  if (
    target.closest?.(".list tbody [title], .list tbody svg") &&
    !target.closest("a, button, summary")
  )
    target.closest("tr").querySelector("td a")?.dispatchEvent(new MouseEvent("click", event));
  // A menu closes when somebody goes on elsewhere.
  for (const one of all("details.menu[open]")) if (!one.contains(target)) one.open = false;
});
addEventListener("change", ({ target }) => {
  if (target.matches("[data-all]"))
    for (const box of all("tbody input[name=id]", target.form)) box.checked = target.checked;
});
