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
const isBusy = (main) =>
  document.hidden ||
  $("dialog[open]") ||
  main.contains(document.activeElement) ||
  !getSelection().isCollapsed ||
  all("details[open]", main).some((one) => !born.has(one)) ||
  all("input, select, textarea", main).some(isChanged);

async function renew() {
  const main = $("main[data-live]");
  if (!main || isBusy(main)) return;
  const answer = await fetch(location.href);
  if (answer.redirected) return location.reload();
  const next = new DOMParser().parseFromString(await answer.text(), "text/html");
  if (!answer.ok || !$("main", next) || isBusy(main)) return;
  main.replaceChildren(...$("main", next).childNodes);
  all("details[open]", main).forEach((one) => born.add(one));
  $("#pages").replaceChildren(...$("#pages", next).childNodes);
}
const every = Math.min(parseInt($("main").dataset.live, 10) || 30, 30);
setInterval(() => void renew().catch(() => {}), every * 1000);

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
  const pages = all(".side nav > a")
    .map((link) => ({ to: link.href, words: $("span", link).textContent, note: "Page" }))
    .filter(({ words }) => words.toLowerCase().includes(text.trim().toLowerCase()));
  draw(pages);
  if (!text.trim()) return;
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
  if (key === "/") $("main input[type=search]")?.focus();
  else if (key === "?") help();
  else if (key === "j") step(1);
  else if (key === "k") step(-1);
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
  if (event.ctrlKey || event.metaKey || event.altKey || (event.repeat && !"jk".includes(event.key)))
    return;
  if ($("dialog[open]") || target.closest?.("input:not([type=checkbox]), select, textarea")) return;
  if (press(event.key) !== false) event.preventDefault();
});

addEventListener("click", ({ target }) => {
  if (target.closest?.(".find")) find();
  // A menu closes when somebody goes on elsewhere.
  for (const one of all("details.menu[open]")) if (!one.contains(target)) one.open = false;
});
addEventListener("change", ({ target }) => {
  if (target.matches("[data-all]"))
    for (const box of all("tbody input[name=id]", target.form)) box.checked = target.checked;
});
