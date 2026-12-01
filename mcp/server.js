#!/usr/bin/env node
// MCP server (stdio) for Bunbun boards. It edits the board files through the
// same locked store as the web server; open browsers pick the change up
// through the server's file watcher and refresh on their own.
//
// Every board tool takes an optional `namespace`. Without one it uses
// BUNBUN_NAMESPACE, or "default", so registering this server per project with
// BUNBUN_NAMESPACE set points Claude at that project's board.

import crypto from "node:crypto";
import nodePath from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { COLORS, colorName } from "../server/store.js";
import {
  listNamespaces,
  getNamespace,
  createNamespace,
  removeNamespace,
  boardRoots,
  NAME_RULES,
} from "../server/namespaces.js";

const DEFAULT_NS = process.env.BUNBUN_NAMESPACE?.trim() || "default";

// Folders a namespace's board file may be created in. Besides the data folder and
// BUNBUN_BOARD_ROOTS, that's this server's working folder: Claude Code starts it in
// the project, so a project's board can live in its repo. A drive root is too broad.
const cwd = process.cwd();
const BOARD_ROOTS = boardRoots(nodePath.parse(cwd).root === cwd ? [] : [cwd]);

const server = new McpServer({ name: "bunbun-board", version: "1.0.0" });

const colorEnum = z.enum(Object.keys(COLORS));
const position = z
  .union([z.enum(["top", "bottom"]), z.number().int().min(0)])
  .describe('"top", "bottom" (default), or a 0-based index within the column');

// ---------- lookup helpers ----------

// Boards written by hand or by older versions may have numeric ids or missing titles.
const idOf = (x) => String(x.id);
const titleOf = (x) => (typeof x.title === "string" ? x.title : "");

function findColumn(containers, ref) {
  const r = String(ref).trim().toLowerCase();
  const hits = containers.filter(
    (c) =>
      idOf(c) === String(ref) ||
      titleOf(c).trim().toLowerCase() === r ||
      (r.length >= 4 && idOf(c).startsWith(r))
  );
  if (hits.length === 1) return hits[0];
  const names = containers.map((c) => `"${titleOf(c)}"`).join(", ");
  throw new Error(
    hits.length === 0
      ? `No column matches "${ref}". Columns: ${names}`
      : `"${ref}" matches ${hits.length} columns; use the column id.`
  );
}

function findCard(containers, ref) {
  const r = String(ref).trim();
  const all = containers.flatMap((c) => c.cards.map((card) => ({ card, column: c })));
  let hits = all.filter(({ card }) => idOf(card) === r);
  if (!hits.length && r.length >= 4) hits = all.filter(({ card }) => idOf(card).startsWith(r));
  if (!hits.length) hits = all.filter(({ card }) => titleOf(card).trim().toLowerCase() === r.toLowerCase());
  if (hits.length === 1) return hits[0];
  throw new Error(
    hits.length === 0
      ? `No card matches "${ref}" (give an id, an id prefix of 4+ characters, or the exact title).`
      : `"${ref}" matches ${hits.length} cards: ${hits.map((h) => `${shortId(h.card)} "${h.card.title}"`).join(", ")}`
  );
}

function insertAt(cards, card, pos = "bottom") {
  if (pos === "top") cards.unshift(card);
  else if (typeof pos === "number") cards.splice(Math.min(pos, cards.length), 0, card);
  else cards.push(card);
}

// ---------- formatting ----------

const shortId = (x) => idOf(x).slice(0, 8);

function checklist(message = "") {
  const done = (message.match(/^\s*- \[x\]/gim) || []).length;
  const open = (message.match(/^\s*- \[ \]/gm) || []).length;
  return done + open ? ` [${done}/${done + open}]` : "";
}

function cardLine(card) {
  const tags = [];
  const images = card.images ?? [];
  if (card.color && card.color !== COLORS.default) tags.push(colorName(card.color));
  if (images.length) tags.push(`${images.length} image${images.length > 1 ? "s" : ""}`);
  if ((card.message ?? "").trim()) tags.push("has notes");
  return `- ${shortId(card)} ${card.title || "(untitled)"}${checklist(card.message)}${tags.length ? ` (${tags.join(", ")})` : ""}`;
}

function cardDetail(card, column) {
  return [
    `# ${card.title || "(untitled)"}`,
    `id: ${card.id}`,
    `column: ${column.title}`,
    `color: ${colorName(card.color)}`,
    `images: ${(card.images ?? []).length}`,
    "",
    card.message || "(no notes)",
  ].join("\n");
}

const text = (t) => ({ content: [{ type: "text", text: t }] });

function tool(name, config, handler) {
  server.registerTool(name, config, async (args) => {
    try {
      return text(await handler(args));
    } catch (err) {
      return { ...text(`Error: ${err.message}`), isError: true };
    }
  });
}

const namespaceArg = z
  .string()
  .optional()
  .describe(`Board namespace (default "${DEFAULT_NS}"); see list_namespaces`);

// A tool that works on one board: adds the namespace argument and passes the
// board's store (and namespace) to the handler.
function boardTool(name, config, handler) {
  tool(name, { ...config, inputSchema: { ...config.inputSchema, namespace: namespaceArg } }, (args) => {
    const ns = getNamespace(args.namespace?.trim() || DEFAULT_NS);
    return handler(args, ns.store, ns);
  });
}

// ---------- namespace tools ----------

tool(
  "list_namespaces",
  {
    title: "List namespaces",
    description:
      "List the board namespaces (one board per project) and the file each is stored in. Marks the one board tools use when no namespace is given.",
    inputSchema: {},
  },
  () => {
    const out = listNamespaces().map(({ name, file }) => {
      let summary;
      try {
        const board = getNamespace(name).store.peekBoard();
        if (board) {
          const cards = board.containers.reduce((n, c) => n + (c.cards?.length ?? 0), 0);
          summary = `${board.containers.length} columns, ${cards} cards`;
        } else {
          summary = "board file missing";
        }
      } catch (err) {
        summary = `unreadable: ${err.message}`;
      }
      return `- ${name}${name === DEFAULT_NS ? " (default for tools)" : ""}: ${summary}\n    ${file}`;
    });
    return out.join("\n");
  }
);

tool(
  "create_namespace",
  {
    title: "Create namespace",
    description:
      "Create a board namespace, e.g. one per project. Its board starts with the default columns. Give path to keep the board file somewhere specific, such as inside the project's repo; an existing board file there is adopted as is.",
    inputSchema: {
      name: z.string().describe(`Namespace name: ${NAME_RULES}`),
      path: z
        .string()
        .optional()
        .describe(
          `Absolute path of the board's .json file (default: the bunbun data folder). It must be inside one of: ${BOARD_ROOTS.join(", ")}`
        ),
    },
  },
  ({ name, path }) => {
    const created = createNamespace(name, path, { roots: BOARD_ROOTS });
    const verb = created.existed ? "Adopted" : "Created";
    return `${verb} namespace "${created.name}" with board file ${created.file}. In the browser it's at /#/${created.name}.`;
  }
);

tool(
  "remove_namespace",
  {
    title: "Remove namespace",
    description:
      "Unregister a namespace. Its board file stays on disk and can be adopted again with create_namespace and the same path.",
    inputSchema: { name: z.string() },
  },
  ({ name }) => {
    const removed = removeNamespace(name.trim());
    return `Removed namespace "${removed.name}". Its board file is still at ${removed.file}.`;
  }
);

// ---------- board tools ----------

boardTool(
  "list_board",
  {
    title: "List board",
    description:
      "Show the board: every column with its cards (short id, title, checklist progress, colour). Start here to find card ids.",
    inputSchema: {
      column: z.string().optional().describe("Only this column (title or id)"),
      include_notes: z.boolean().optional().describe("Also print each card's Markdown notes"),
    },
  },
  ({ column, include_notes }, store, ns) => {
    const board = store.readBoard();
    const columns = column ? [findColumn(board.containers, column)] : board.containers;
    const out = [`Board "${ns.name}" v${board.version}, updated ${board.updatedAt ?? "never"}`];
    for (const c of columns) {
      out.push("", `## ${titleOf(c) || "(untitled column)"} (${c.cards.length})  id: ${shortId(c)}`);
      for (const card of c.cards) {
        out.push(cardLine(card));
        if (include_notes && (card.message ?? "").trim())
          out.push(card.message.replace(/^/gm, "    "));
      }
    }
    return out.join("\n");
  }
);

boardTool(
  "search_cards",
  {
    title: "Search cards",
    description: "Find cards whose title or notes contain the text (case-insensitive).",
    inputSchema: { query: z.string().min(1) },
  },
  ({ query }, store) => {
    const q = query.toLowerCase();
    const hits = store.readBoard().containers.flatMap((c) =>
      c.cards
        .filter((card) => titleOf(card).toLowerCase().includes(q) || (card.message ?? "").toLowerCase().includes(q))
        .map((card) => `${cardLine(card)}  in "${c.title}"`)
    );
    return hits.length ? hits.join("\n") : `No cards match "${query}".`;
  }
);

boardTool(
  "get_card",
  {
    title: "Get card",
    description: "Show one card in full: title, column, colour and Markdown notes.",
    inputSchema: { card: z.string().describe("Card id, id prefix (4+ chars) or exact title") },
  },
  ({ card }, store) => {
    const hit = findCard(store.readBoard().containers, card);
    return cardDetail(hit.card, hit.column);
  }
);

boardTool(
  "create_card",
  {
    title: "Create card",
    description:
      "Add a card to a column. Notes are Markdown; '- [ ] item' lines become checkboxes the board can tick.",
    inputSchema: {
      column: z.string().describe("Column title or id"),
      title: z.string().min(1),
      notes: z.string().optional().describe("Markdown body"),
      color: colorEnum.optional(),
      position: position.optional(),
    },
  },
  ({ column, title, notes, color, position }, store) => {
    const { result } = store.updateBoard((containers) => {
      const col = findColumn(containers, column);
      const card = {
        id: crypto.randomUUID(),
        title,
        message: notes ?? "",
        containerId: col.id,
        images: [],
        color: COLORS[color ?? "default"],
      };
      insertAt(col.cards, card, position);
      return `Created ${shortId(card)} "${title}" in "${col.title}".`;
    });
    return result;
  }
);

boardTool(
  "update_card",
  {
    title: "Update card",
    description:
      "Change a card's title, notes or colour. Notes replace the whole body; to tick a checkbox, read the card and send the edited notes back.",
    inputSchema: {
      card: z.string().describe("Card id, id prefix (4+ chars) or exact title"),
      title: z.string().optional(),
      notes: z.string().optional().describe("New Markdown body (replaces the old one)"),
      color: colorEnum.optional(),
    },
  },
  ({ card, title, notes, color }, store) => {
    if (title === undefined && notes === undefined && color === undefined)
      throw new Error("Nothing to change: give title, notes or color.");
    const { result } = store.updateBoard((containers) => {
      const hit = findCard(containers, card);
      if (title !== undefined) hit.card.title = title;
      if (notes !== undefined) hit.card.message = notes;
      if (color !== undefined) hit.card.color = COLORS[color];
      return `Updated ${shortId(hit.card)}.\n\n${cardDetail(hit.card, hit.column)}`;
    });
    return result;
  }
);

boardTool(
  "move_card",
  {
    title: "Move card",
    description: "Move a card to another column (or reorder it within its column).",
    inputSchema: {
      card: z.string().describe("Card id, id prefix (4+ chars) or exact title"),
      column: z.string().describe("Destination column title or id"),
      position: position.optional(),
    },
  },
  ({ card, column, position }, store) => {
    const { result } = store.updateBoard((containers) => {
      const hit = findCard(containers, card);
      const dest = findColumn(containers, column);
      hit.column.cards = hit.column.cards.filter((c) => c.id !== hit.card.id);
      insertAt(dest.cards, hit.card, position);
      return `Moved ${shortId(hit.card)} "${hit.card.title}" from "${hit.column.title}" to "${dest.title}".`;
    });
    return result;
  }
);

boardTool(
  "delete_card",
  {
    title: "Delete card",
    description: "Delete a card permanently (including its images).",
    inputSchema: { card: z.string().describe("Card id, id prefix (4+ chars) or exact title") },
    annotations: { destructiveHint: true },
  },
  ({ card }, store) => {
    const { result } = store.updateBoard((containers) => {
      const hit = findCard(containers, card);
      hit.column.cards = hit.column.cards.filter((c) => c.id !== hit.card.id);
      return `Deleted ${shortId(hit.card)} "${hit.card.title}" from "${hit.column.title}".`;
    });
    return result;
  }
);

boardTool(
  "create_column",
  {
    title: "Create column",
    description: "Add a column to the board.",
    inputSchema: {
      title: z.string().min(1),
      index: z.number().int().min(0).optional().describe("0-based position; default is last"),
    },
  },
  ({ title, index }, store) => {
    const { result } = store.updateBoard((containers) => {
      const col = { id: crypto.randomUUID(), title, cards: [] };
      containers.splice(index ?? containers.length, 0, col);
      return `Created column "${title}" (${col.id.slice(0, 8)}).`;
    });
    return result;
  }
);

boardTool(
  "update_column",
  {
    title: "Update column",
    description: "Rename a column and/or move it to a new position.",
    inputSchema: {
      column: z.string().describe("Column title or id"),
      title: z.string().optional(),
      index: z.number().int().min(0).optional().describe("New 0-based position"),
    },
  },
  ({ column, title, index }, store) => {
    const { result } = store.updateBoard((containers) => {
      const col = findColumn(containers, column);
      if (title !== undefined) col.title = title;
      if (index !== undefined) {
        containers.splice(containers.indexOf(col), 1);
        containers.splice(Math.min(index, containers.length), 0, col);
      }
      return `Column is now "${col.title}" at position ${containers.indexOf(col)}.`;
    });
    return result;
  }
);

boardTool(
  "delete_column",
  {
    title: "Delete column",
    description: "Delete a column. Refuses if it still has cards unless force is true.",
    inputSchema: {
      column: z.string().describe("Column title or id"),
      force: z.boolean().optional().describe("Also delete the cards in it"),
    },
    annotations: { destructiveHint: true },
  },
  ({ column, force }, store) => {
    const { result } = store.updateBoard((containers) => {
      const col = findColumn(containers, column);
      if (col.cards.length && !force)
        throw new Error(`"${col.title}" still has ${col.cards.length} cards; move them or pass force: true.`);
      containers.splice(containers.indexOf(col), 1);
      return `Deleted column "${col.title}".`;
    });
    return result;
  }
);

await server.connect(new StdioServerTransport());
console.error(`[bunbun-mcp] default namespace: ${DEFAULT_NS}`);
