// End-to-end test of the built app in a headless Chrome or Edge.
// Run with `npm test` (or `node tests/browser.test.mjs` after `npm run build`).
// Set BUNBUN_BROWSER to a browser executable if it isn't found automatically.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { repo, sleep, tempDir, check, finish, fail, waitFor, startServer } from "./helpers.mjs";

const CANDIDATES = [
  process.env.BUNBUN_BROWSER,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/microsoft-edge",
];
const executablePath = CANDIDATES.find((p) => p && fs.existsSync(p));
if (!executablePath) {
  console.log("SKIP  no Chrome or Edge found; set BUNBUN_BROWSER to run the browser test");
  process.exit(0);
}

const PORT = 4398;
const URL_ = `http://127.0.0.1:${PORT}/`;
const work = tempDir("bunbun-browser-test-");
const data = path.join(work, "board.json");
// Writes from "another process" (like the MCP server) go through the same store module.
const { createStore } = await import(pathToFileURL(path.join(repo, "server/store.js")));
const store = createStore(data);

const board = () => JSON.parse(fs.readFileSync(data, "utf8"));
const allCards = () => board().containers.flatMap((c) => c.cards);
const cardById = (id) => allCards().find((c) => c.id === id);

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: process.env.CI ? ["--no-sandbox"] : [],
});
// One context for the whole run, so reopened pages share localStorage like a real browser.
const context = await browser.newContext();
const pageErrors = [];
const dialogs = [];
async function newPage() {
  const page = await context.newPage();
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    d.accept();
  });
  return page;
}
async function addColumn(page, title) {
  await page.evaluate(() => document.querySelector("button.w-10.h-10").click());
  await sleep(200);
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
}
const columnTitles = () => board().containers.map((c) => c.title);
const hasText = (page, text) => page.evaluate((t) => document.body.innerText.includes(t), text);
// This tab's local copies of unsaved edits for a board (one key per open board).
const backups = (page, namespace = "default") =>
  page.evaluate((ns) => Object.keys(localStorage).filter((k) => k.startsWith(`bunbun.unsaved.${ns}.`)).map((k) => localStorage.getItem(k)), namespace);
const closeModal = (page) => page.evaluate(() => document.querySelector("#portal .bg-black\\/60")?.click());

let server;
try {
  server = await startServer({ port: PORT, data });
  let page = await newPage();
  await page.goto(URL_);
  check("board renders", await waitFor(() => hasText(page, "Backlog")));

  // A board kept in localStorage by the original app moves into a fresh board file.
  const legacy = [
    {
      id: "legacy-col",
      title: "Legacy column",
      cards: [{ id: "legacy-card", title: "Legacy card", message: "", containerId: "legacy-col", images: [], color: "text-white" }],
    },
  ];
  await page.evaluate((v) => localStorage.setItem("userData", v), JSON.stringify(legacy));
  await page.reload();
  check("old browser board imported", await waitFor(() => hasText(page, "Legacy card")));
  check("old browser board saved to file", await waitFor(() => cardById("legacy-card")));

  // Live reload: a change written by another process shows up.
  store.updateBoard((cs) => {
    cs[0].cards.push({ id: "ext1", title: "External card", message: "", images: [], color: "text-white" });
  });
  check("external change appears", await waitFor(() => page.$('[data-cardid="ext1"]')));

  // Notes added externally to a card that started empty survive opening it.
  store.updateBoard((cs) => {
    cs[0].cards.find((c) => c.id === "ext1").message = "- [ ] alpha\n- [ ] beta";
  });
  await waitFor(() => page.$('[data-cardid="ext1"] input[type=checkbox]'));
  await page.click('[data-cardid="ext1"]');
  await sleep(400);
  const modal = await page.evaluate(() => {
    const portal = document.getElementById("portal");
    return { textarea: !!portal.querySelector("textarea"), text: portal.innerText };
  });
  check("card detail shows external notes, not an empty editor", !modal.textarea && modal.text.includes("alpha"), JSON.stringify(modal));
  await closeModal(page);
  await sleep(400);
  check("notes kept in file", cardById("ext1").message.includes("alpha"));

  // Ticking a checklist item on the card saves it.
  await page.evaluate(() => document.querySelector('[data-cardid="ext1"] input[type=checkbox]').click());
  check("checkbox tick saved", await waitFor(() => cardById("ext1").message === "- [x] alpha\n- [ ] beta"), JSON.stringify(cardById("ext1").message));

  // Editing notes in the detail view starts from the current notes and saves.
  await page.click('[data-cardid="ext1"]');
  await sleep(400);
  await page.evaluate(() => document.querySelector("#portal button").click()); // pencil
  await sleep(300);
  const editorValue = await page.evaluate(() => document.querySelector("#portal textarea")?.value);
  check("notes editor starts from current notes", editorValue === "- [x] alpha\n- [ ] beta", JSON.stringify(editorValue));
  await page.evaluate(() => {
    const t = document.querySelector("#portal textarea");
    t.focus();
    t.setSelectionRange(t.value.length, t.value.length);
  });
  await page.keyboard.type("\n- [ ] gamma");
  await page.evaluate(() => document.querySelectorAll("#portal button")[1].click()); // save
  const expectedNotes = "- [x] alpha\n- [ ] beta\n- [ ] gamma";
  check("edited notes saved", await waitFor(() => cardById("ext1").message === expectedNotes), JSON.stringify(cardById("ext1").message));
  await closeModal(page);
  await sleep(400);

  // Renaming via the menu starts from the latest title, even after a remote rename.
  store.updateBoard((cs) => {
    cs[0].cards.find((c) => c.id === "ext1").title = "Renamed remotely";
  });
  await waitFor(() => hasText(page, "Renamed remotely"));
  await page.evaluate(() => document.querySelector('[data-cardid="ext1"] button').click()); // ⋮
  await sleep(300);
  await page.evaluate(() =>
    [...document.querySelectorAll("#portal button")].find((b) => b.textContent.trim() === "Edit").click()
  );
  await sleep(300);
  const titleValue = await page.evaluate(() => document.querySelector('[data-cardid="ext1"] input[type=text]')?.value);
  check("title editor starts from latest title", titleValue === "Renamed remotely", JSON.stringify(titleValue));
  await page.keyboard.type(" + local");
  await page.keyboard.press("Enter");
  check("title edit saved", await waitFor(() => cardById("ext1").title === "Renamed remotely + local"));

  // Add and title a card through the UI.
  await page.evaluate(() => document.querySelector(".Container button.h-8.w-8").click());
  await sleep(200);
  await page.keyboard.type("UI card");
  await page.keyboard.press("Enter");
  check("new card saved", await waitFor(() => allCards().some((c) => c.title === "UI card")));

  // Dragging a card to another column moves it and keeps its id.
  store.updateBoard((cs) => {
    cs.push({ id: "col2", title: "Second", cards: [] });
  });
  await waitFor(() => page.evaluate(() => document.querySelectorAll(".Container").length === 2));
  await page.evaluate(() => {
    const card = document.querySelector('[data-cardid="ext1"]');
    const target = document.querySelectorAll(".Container")[1];
    const dt = new DataTransfer();
    const fire = (el, type) =>
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    fire(card, "dragstart");
    fire(target, "dragenter");
    fire(target, "dragover");
    fire(target, "drop");
    fire(card, "dragend");
  });
  check(
    "drag moves a card to another column, same id",
    await waitFor(
      () =>
        board().containers[1].cards.some((c) => c.id === "ext1") &&
        !board().containers[0].cards.some((c) => c.id === "ext1")
    )
  );

  // Importing a file that isn't a board shows an error and leaves the board alone.
  const bad = path.join(work, "bad.json");
  fs.writeFileSync(bad, "{}");
  await page.click("#settingsButton");
  await sleep(200);
  await (await page.$("input[type=file]")).setInputFiles(bad);
  await sleep(600);
  check("bad import shows an error", dialogs.some((d) => d.includes("Couldn't import")), JSON.stringify(dialogs));
  check("board intact after a bad import", await hasText(page, "UI card"));

  // Edits made while the server is down are kept, and saved on the next visit.
  await page.reload();
  await waitFor(() => hasText(page, "UI card"));
  await server.stop();
  await sleep(300);
  await page.evaluate(() => document.querySelector("button.w-10.h-10").click()); // add column
  await sleep(200);
  await page.keyboard.type("Offline col");
  await page.keyboard.press("Enter");
  await sleep(800);
  const unsaved = (await backups(page)).join("");
  check("offline edit kept in the browser", unsaved.includes("Offline col"));
  await page.close({ runBeforeUnload: true }); // like closing the tab: unload events run
  server = await startServer({ port: PORT, data });
  page = await newPage();
  await page.goto(URL_);
  check("offline edit saved after reopening", await waitFor(() => board().containers.some((c) => c.title === "Offline col"), 6000));
  check("local copy cleared once saved", await waitFor(async () => (await backups(page)).length === 0));

  // A valid export imports.
  const good = path.join(work, "good.json");
  fs.writeFileSync(good, JSON.stringify([{ id: "imp", title: "Imported col", cards: [] }]));
  await page.click("#settingsButton");
  await sleep(200);
  await (await page.$("input[type=file]")).setInputFiles(good);
  check("valid import saved", await waitFor(() => board().containers.map((c) => c.title).join() === "Imported col"));

  // ---- conflicts: edits made while the board changed elsewhere ----
  await page.reload(); // closes the settings menu left open by the import
  await waitFor(() => hasText(page, "Imported col"));
  await server.stop();
  await sleep(300);
  await addColumn(page, "Mine");
  await sleep(500);
  // Meanwhile Claude edits the board (the MCP server works without the web server).
  store.updateBoard((cs) => {
    cs.push({ id: "theirs", title: "Theirs", cards: [] });
  });
  server = await startServer({ port: PORT, data });
  check("a conflicting save asks instead of discarding", await waitFor(() => hasText(page, "Keep my version"), 8000));
  check(
    "local edit still shown and backed up meanwhile",
    (await hasText(page, "Mine")) && (await backups(page)).join("").includes("Mine")
  );
  await page.getByRole("button", { name: "Keep my version" }).click();
  check(
    "keep my version saves it",
    await waitFor(() => columnTitles().includes("Mine") && !columnTitles().includes("Theirs")),
    JSON.stringify(columnTitles())
  );

  await server.stop();
  await sleep(300);
  await addColumn(page, "Mine again");
  await sleep(500);
  store.updateBoard((cs) => {
    cs.push({ id: "theirs2", title: "Theirs again", cards: [] });
  });
  server = await startServer({ port: PORT, data });
  await waitFor(() => hasText(page, "Use the latest board"), 8000);
  await page.getByRole("button", { name: "Use the latest board" }).click();
  check(
    "use the latest board shows their change and drops mine",
    await waitFor(async () => (await hasText(page, "Theirs again")) && !(await hasText(page, "Mine again")))
  );
  check("and clears the backup", await waitFor(async () => (await backups(page)).length === 0));
  check("file has their change only", columnTitles().includes("Theirs again") && !columnTitles().includes("Mine again"));

  // ---- each tab keeps its own backup ----
  const tabA = await newPage();
  await tabA.goto(URL_);
  await waitFor(() => hasText(tabA, "Theirs again"));
  // Tab A's saves fail (as if its request never got through).
  await tabA.route("**/api/ns/default/board", (route) =>
    route.request().method() === "PUT" ? route.abort() : route.continue()
  );
  await addColumn(tabA, "Only in A");
  await sleep(600);
  await addColumn(page, "From B");
  check("the other tab saves", await waitFor(() => columnTitles().includes("From B")));
  await sleep(800);
  check("another tab's save leaves this tab's backup alone", (await backups(page)).join("").includes("Only in A"));
  await tabA.close({ runBeforeUnload: true });
  const tabC = await newPage();
  await tabC.goto(URL_);
  check("a closed tab's edits are offered on the next load", await waitFor(() => hasText(tabC, "Restore my edits")));
  await tabC.getByRole("button", { name: "Restore my edits" }).click();
  check("and restored", await waitFor(() => columnTitles().includes("Only in A")), JSON.stringify(columnTitles()));
  await tabC.close();
  check("restored backup removed", await waitFor(async () => !(await backups(page)).join("").includes("Only in A")));

  // ---- namespaces ----
  await page.reload();
  await waitFor(() => hasText(page, "Imported col"));
  await page.click("#boardSwitcher");
  await page.waitForSelector("#portal input[aria-label='New board name']");
  await page.fill("#portal input[aria-label='New board name']", "web");
  await page.click("#portal button[type=submit]");
  const webFile = path.join(work, "boards", "web.json");
  check("new board created from the switcher", await waitFor(() => fs.existsSync(webFile)));
  check("switched to the new board", await waitFor(async () => (await page.evaluate(() => location.hash)) === "#/web" && hasText(page, "Backlog")));
  check("page title names the board", (await page.title()).startsWith("web"), await page.title());
  check("new board is empty", !(await hasText(page, "Imported col")));

  await page.evaluate(() => document.querySelector(".Container button.h-8.w-8").click());
  await sleep(200);
  await page.keyboard.type("Web card");
  await page.keyboard.press("Enter");
  const webCards = () => JSON.parse(fs.readFileSync(webFile, "utf8")).containers.flatMap((c) => c.cards);
  check("edits save to that board's file", await waitFor(() => webCards().some((c) => c.title === "Web card")));
  check("other boards untouched", !allCards().some((c) => c.title === "Web card"));

  createStore(webFile).updateBoard((cs) => {
    cs[0].cards.push({ id: "web-ext", title: "Web external", message: "", images: [], color: "text-white" });
  });
  check("live reload works per board", await waitFor(() => page.$('[data-cardid="web-ext"]')));
  store.updateBoard((cs) => {
    cs[0].cards.push({ id: "default-ext", title: "Default external", message: "", images: [], color: "text-white" });
  });
  await sleep(800);
  check("other boards' changes don't show", !(await page.$('[data-cardid="default-ext"]')));

  await page.evaluate(() => { location.hash = "#/"; });
  check("switching back shows the default board", await waitFor(() => hasText(page, "Imported col") && hasText(page, "Default external")));
  await page.evaluate(() => { location.hash = "#/web"; });
  check("and forward again", await waitFor(() => hasText(page, "Web card")));

  await page.evaluate(() => { location.hash = "#/nope"; });
  check("unknown board explained", await waitFor(() => hasText(page, "Can't open the board") && hasText(page, 'No namespace "nope"')));

  await page.evaluate(() => { location.hash = "#/web"; });
  await waitFor(() => hasText(page, "Web card"));
  await page.click("#boardSwitcher");
  await page.waitForSelector("#portal button[aria-label='Remove web']");
  await page.click("#portal button[aria-label='Remove web']");
  check("removing the open board goes to default", await waitFor(async () => (await page.evaluate(() => location.hash)) === "#/" && hasText(page, "Imported col")));
  check("removed board's file kept", fs.existsSync(webFile) && webCards().some((c) => c.title === "Web card"));

  // Removing the open board while an edit is pending doesn't start a retry loop.
  await fetch(URL_ + "api/namespaces", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "loop" }),
  });
  await page.evaluate(() => { location.hash = "#/loop"; });
  await waitFor(() => hasText(page, "Backlog"));
  const loopPuts = [];
  page.on("request", (req) => {
    if (req.method() === "PUT" && req.url().includes("/api/ns/loop/")) loopPuts.push(req.url());
  });
  await page.evaluate(() => document.querySelector("button.w-10.h-10").click());
  await fetch(URL_ + "api/namespaces/loop", { method: "DELETE" });
  await page.keyboard.type("Doomed");
  await page.keyboard.press("Enter");
  check("a removed board is explained", await waitFor(() => hasText(page, "Can't open the board")));
  await sleep(5000);
  check("and saves aren't retried", loopPuts.length <= 2, `${loopPuts.length} PUTs`);
  check("not shown as server unreachable", !(await hasText(page, "Board server unreachable")));

  check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (err) {
  fail(err);
} finally {
  await browser.close();
  await server?.stop();
  fs.rmSync(work, { recursive: true, force: true });
}
finish();
