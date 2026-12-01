// Calls every tool of the MCP server (mcp/server.js) over stdio, on a temporary board.
// Run with `npm test` (or `node tests/mcp.test.mjs`).
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { repo, tempDir, check, finish, fail } from "./helpers.mjs";

const work = tempDir("bunbun-mcp-test-");
const data = path.join(work, "board.json");
const board = () => JSON.parse(fs.readFileSync(data, "utf8"));
const cards = () => board().containers.flatMap((c) => c.cards);

function connect(extraEnv = {}, cwd = undefined) {
  const client = new Client({ name: "bunbun-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repo, "mcp", "server.js")],
    env: { ...process.env, BUNBUN_HOME: work, BUNBUN_DATA: data, ...extraEnv },
    stderr: "ignore",
    cwd,
  });
  return client.connect(transport).then(() => client);
}
let client;
let projectClient;
let cwdClient;
const projectDir = tempDir("bunbun-mcp-project-");
const outsideDir = tempDir("bunbun-mcp-outside-");

async function call(name, args = {}, via = client) {
  const res = await via.callTool({ name, arguments: args });
  const text = res.content.map((c) => c.text || "").join("\n");
  return { ok: !res.isError, text };
}

try {
  client = await connect();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  const expected = [
    "create_card", "create_column", "create_namespace", "delete_card", "delete_column", "get_card",
    "list_board", "list_namespaces", "move_card", "remove_namespace", "search_cards", "update_card",
    "update_column",
  ];
  check("all tools listed", JSON.stringify(names) === JSON.stringify(expected), names.join(","));

  let r = await call("list_board");
  check("list_board shows the default columns", r.ok && r.text.includes("Backlog") && r.text.includes("Done"), r.text);

  r = await call("create_column", { title: "Review", index: 1 });
  check("create_column", r.ok && board().containers[1].title === "Review", r.text);

  r = await call("create_card", { column: "Backlog", title: "Write tests", notes: "- [ ] server\n- [ ] browser" });
  const card = cards().find((c) => c.title === "Write tests");
  check("create_card", r.ok && card && card.message.includes("server"), r.text);

  r = await call("get_card", { card: "Write tests" });
  check("get_card by title", r.ok && r.text.includes("- [ ] browser"), r.text);
  r = await call("get_card", { card: card.id.slice(0, 6) });
  check("get_card by id prefix", r.ok && r.text.includes("Write tests"), r.text);

  r = await call("search_cards", { query: "browser" });
  check("search_cards finds notes", r.ok && r.text.includes("Write tests"), r.text);

  r = await call("update_card", { card: card.id, title: "Write more tests", notes: "- [x] server" });
  const updated = cards().find((c) => c.id === card.id);
  check("update_card", r.ok && updated.title === "Write more tests" && updated.message === "- [x] server", r.text);

  r = await call("move_card", { card: card.id, column: "Review" });
  const review = board().containers.find((c) => c.title === "Review");
  check("move_card keeps the id", r.ok && review.cards.some((c) => c.id === card.id && c.containerId === review.id), r.text);

  r = await call("update_column", { column: "Review", title: "In review", index: 0 });
  check("update_column renames and reorders", r.ok && board().containers[0].title === "In review", r.text);

  r = await call("delete_column", { column: "In review" });
  check("delete_column refuses a column with cards", board().containers.some((c) => c.title === "In review"), r.text);

  r = await call("delete_card", { card: card.id });
  check("delete_card", r.ok && !cards().some((c) => c.id === card.id), r.text);

  r = await call("delete_column", { column: "In review" });
  check("delete_column", r.ok && !board().containers.some((c) => c.title === "In review"), r.text);

  r = await call("get_card", { card: "no such card" });
  check("unknown card is an error", !r.ok, r.text);

  check("every write bumped the version", board().version >= 8, String(board().version));
  check("lock released", !fs.existsSync(data + ".lock"));

  // ---- namespaces ----
  r = await call("create_namespace", { name: "proj" });
  const projFile = path.join(work, "boards", "proj.json");
  check("create_namespace in the data folder", r.ok && fs.existsSync(projFile), r.text);
  const customFile = path.join(work, "repo", ".bunbun", "board.json");
  r = await call("create_namespace", { name: "custom", path: customFile });
  check("create_namespace at a given path", r.ok && fs.existsSync(customFile), r.text);
  r = await call("create_namespace", { name: "outside", path: path.join(outsideDir, "board.json") });
  check("create_namespace refuses a path outside the allowed folders", !r.ok && !fs.existsSync(path.join(outsideDir, "board.json")), r.text);
  r = await call("create_namespace", { name: "unc", path: "//server/share/board.json" });
  check("create_namespace refuses a network path", !r.ok, r.text);
  // Started in a project folder (as Claude Code does), the server may put a board there.
  cwdClient = await connect({}, projectDir);
  const repoBoard = path.join(projectDir, ".bunbun", "board.json");
  r = await call("create_namespace", { name: "inrepo", path: repoBoard }, cwdClient);
  check("create_namespace allows the server's working folder", r.ok && fs.existsSync(repoBoard), r.text);
  r = await call("create_namespace", { name: "rel", path: "board.json" });
  check("create_namespace refuses a relative path", !r.ok, r.text);
  r = await call("create_namespace", { name: "Has Spaces" });
  check("create_namespace refuses a bad name", !r.ok, r.text);

  r = await call("list_namespaces");
  check("list_namespaces", r.ok && ["default", "proj", "custom", "inrepo"].every((n) => r.text.includes(`- ${n}`)) && r.text.includes(customFile), r.text);

  r = await call("create_card", { namespace: "proj", column: "Backlog", title: "Proj card" });
  const projCards = () => JSON.parse(fs.readFileSync(projFile, "utf8")).containers.flatMap((c) => c.cards);
  check("namespace argument picks the board", r.ok && projCards().some((c) => c.title === "Proj card") && !cards().some((c) => c.title === "Proj card"), r.text);
  r = await call("list_board", { namespace: "proj" });
  check("list_board names its namespace", r.ok && r.text.startsWith('Board "proj"') && r.text.includes("Proj card"), r.text);
  r = await call("search_cards", { query: "Proj card" });
  check("without a namespace, tools use default", r.ok && r.text.startsWith("No cards match"), r.text);
  r = await call("list_board", { namespace: "nope" });
  check("unknown namespace is an error", !r.ok && r.text.includes("No namespace"), r.text);

  // BUNBUN_NAMESPACE sets the default, as a per-project registration would.
  projectClient = await connect({ BUNBUN_NAMESPACE: "custom" });
  r = await call("create_card", { column: "To do", title: "Repo card" }, projectClient);
  const customCards = () => JSON.parse(fs.readFileSync(customFile, "utf8")).containers.flatMap((c) => c.cards);
  check("BUNBUN_NAMESPACE picks the default board", r.ok && customCards().some((c) => c.title === "Repo card"), r.text);
  r = await call("list_namespaces", {}, projectClient);
  check("list_namespaces marks the tools' default", r.ok && r.text.includes("- custom (default for tools)"), r.text);

  // A missing board file is reported, not recreated, by listing or by tools.
  fs.rmSync(customFile);
  r = await call("list_namespaces");
  check("list_namespaces reports a missing board file", r.ok && /- custom: board file missing/.test(r.text), r.text);
  r = await call("list_board", { namespace: "custom" });
  check("tools on a missing board file fail clearly", !r.ok && r.text.includes("missing"), r.text);
  r = await call("create_card", { namespace: "custom", column: "To do", title: "x" });
  check("missing board file not recreated", !r.ok && !fs.existsSync(customFile), r.text);

  // Boards written by hand or by older versions: numeric ids, missing titles and notes.
  fs.writeFileSync(
    projFile,
    JSON.stringify({ version: 3, updatedAt: null, containers: [{ id: 42, cards: [{ id: 7, title: "Legacy" }] }, { id: "named", title: "Named", cards: [] }] })
  );
  r = await call("list_board", { namespace: "proj", include_notes: true });
  check("list_board copes with numeric ids and missing titles", r.ok && r.text.includes("(untitled column)") && r.text.includes("Legacy"), r.text);
  r = await call("move_card", { namespace: "proj", card: "Legacy", column: "Named" });
  check("lookups cope with numeric ids", r.ok, r.text);
  r = await call("search_cards", { namespace: "proj", query: "legacy" });
  check("search copes with missing notes", r.ok && r.text.includes("Legacy"), r.text);

  r = await call("remove_namespace", { name: "proj" });
  check("remove_namespace keeps the file", r.ok && fs.existsSync(projFile), r.text);
  r = await call("list_board", { namespace: "proj" });
  check("removed namespace is gone", !r.ok, r.text);
  r = await call("remove_namespace", { name: "default" });
  check("default can't be removed", !r.ok, r.text);
} catch (err) {
  fail(err);
} finally {
  await client?.close().catch(() => {});
  await projectClient?.close().catch(() => {});
  await cwdClient?.close().catch(() => {});
  for (const dir of [work, projectDir, outsideDir]) fs.rmSync(dir, { recursive: true, force: true });
}
finish();
