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

const client = new Client({ name: "bunbun-test", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(repo, "mcp", "server.js")],
  env: { ...process.env, BUNBUN_DATA: data },
  stderr: "ignore",
});

async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.map((c) => c.text || "").join("\n");
  return { ok: !res.isError, text };
}

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  const expected = [
    "create_card", "create_column", "delete_card", "delete_column", "get_card",
    "list_board", "move_card", "search_cards", "update_card", "update_column",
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
} catch (err) {
  fail(err);
} finally {
  await client.close().catch(() => {});
  fs.rmSync(work, { recursive: true, force: true });
}
finish();
