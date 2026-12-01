#!/usr/bin/env node
// MCP server (stdio) for the Bunbun board. It edits data/board.json through
// the same locked store as the web server; open browsers pick the change up
// through the server's file watcher and refresh on their own.

import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readBoard, updateBoard, COLORS, colorName, DATA_FILE } from "../server/store.js";

const server = new McpServer({ name: "bunbun-board", version: "1.0.0" });

const colorEnum = z.enum(Object.keys(COLORS));
const position = z
  .union([z.enum(["top", "bottom"]), z.number().int().min(0)])
  .describe('"top", "bottom" (default), or a 0-based index within the column');

// ---------- lookup helpers ----------

function findColumn(containers, ref) {
  const r = String(ref).trim().toLowerCase();
  const hits = containers.filter(
    (c) => c.id === ref || c.title.trim().toLowerCase() === r || (r.length >= 4 && c.id.startsWith(r))
  );
  if (hits.length === 1) return hits[0];
  const names = containers.map((c) => `"${c.title}"`).join(", ");
  throw new Error(
    hits.length === 0
      ? `No column matches "${ref}". Columns: ${names}`
      : `"${ref}" matches ${hits.length} columns; use the column id.`
  );
}

function findCard(containers, ref) {
  const r = String(ref).trim();
  const all = containers.flatMap((c) => c.cards.map((card) => ({ card, column: c })));
  let hits = all.filter(({ card }) => card.id === r);
  if (!hits.length && r.length >= 4) hits = all.filter(({ card }) => card.id.startsWith(r));
  if (!hits.length) hits = all.filter(({ card }) => card.title.trim().toLowerCase() === r.toLowerCase());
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

const shortId = (card) => card.id.slice(0, 8);

function checklist(message) {
  const done = (message.match(/^\s*- \[x\]/gim) || []).length;
  const open = (message.match(/^\s*- \[ \]/gm) || []).length;
  return done + open ? ` [${done}/${done + open}]` : "";
}

function cardLine(card) {
  const tags = [];
  if (card.color !== COLORS.default) tags.push(colorName(card.color));
  if (card.images.length) tags.push(`${card.images.length} image${card.images.length > 1 ? "s" : ""}`);
  if (card.message.trim()) tags.push("has notes");
  return `- ${shortId(card)} ${card.title || "(untitled)"}${checklist(card.message)}${tags.length ? ` (${tags.join(", ")})` : ""}`;
}

function cardDetail(card, column) {
  return [
    `# ${card.title || "(untitled)"}`,
    `id: ${card.id}`,
    `column: ${column.title}`,
    `color: ${colorName(card.color)}`,
    `images: ${card.images.length}`,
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

// ---------- tools ----------

tool(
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
  ({ column, include_notes }) => {
    const board = readBoard();
    const columns = column ? [findColumn(board.containers, column)] : board.containers;
    const out = [`Board v${board.version}, updated ${board.updatedAt ?? "never"}`];
    for (const c of columns) {
      out.push("", `## ${c.title || "(untitled column)"} (${c.cards.length})  id: ${c.id.slice(0, 8)}`);
      for (const card of c.cards) {
        out.push(cardLine(card));
        if (include_notes && card.message.trim())
          out.push(card.message.replace(/^/gm, "    "));
      }
    }
    return out.join("\n");
  }
);

tool(
  "search_cards",
  {
    title: "Search cards",
    description: "Find cards whose title or notes contain the text (case-insensitive).",
    inputSchema: { query: z.string().min(1) },
  },
  ({ query }) => {
    const q = query.toLowerCase();
    const hits = readBoard().containers.flatMap((c) =>
      c.cards
        .filter((card) => card.title.toLowerCase().includes(q) || card.message.toLowerCase().includes(q))
        .map((card) => `${cardLine(card)}  in "${c.title}"`)
    );
    return hits.length ? hits.join("\n") : `No cards match "${query}".`;
  }
);

tool(
  "get_card",
  {
    title: "Get card",
    description: "Show one card in full: title, column, colour and Markdown notes.",
    inputSchema: { card: z.string().describe("Card id, id prefix (4+ chars) or exact title") },
  },
  ({ card }) => {
    const hit = findCard(readBoard().containers, card);
    return cardDetail(hit.card, hit.column);
  }
);

tool(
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
  ({ column, title, notes, color, position }) => {
    const { result } = updateBoard((containers) => {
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

tool(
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
  ({ card, title, notes, color }) => {
    if (title === undefined && notes === undefined && color === undefined)
      throw new Error("Nothing to change: give title, notes or color.");
    const { result } = updateBoard((containers) => {
      const hit = findCard(containers, card);
      if (title !== undefined) hit.card.title = title;
      if (notes !== undefined) hit.card.message = notes;
      if (color !== undefined) hit.card.color = COLORS[color];
      return `Updated ${shortId(hit.card)}.\n\n${cardDetail(hit.card, hit.column)}`;
    });
    return result;
  }
);

tool(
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
  ({ card, column, position }) => {
    const { result } = updateBoard((containers) => {
      const hit = findCard(containers, card);
      const dest = findColumn(containers, column);
      hit.column.cards = hit.column.cards.filter((c) => c.id !== hit.card.id);
      insertAt(dest.cards, hit.card, position);
      return `Moved ${shortId(hit.card)} "${hit.card.title}" from "${hit.column.title}" to "${dest.title}".`;
    });
    return result;
  }
);

tool(
  "delete_card",
  {
    title: "Delete card",
    description: "Delete a card permanently (including its images).",
    inputSchema: { card: z.string().describe("Card id, id prefix (4+ chars) or exact title") },
    annotations: { destructiveHint: true },
  },
  ({ card }) => {
    const { result } = updateBoard((containers) => {
      const hit = findCard(containers, card);
      hit.column.cards = hit.column.cards.filter((c) => c.id !== hit.card.id);
      return `Deleted ${shortId(hit.card)} "${hit.card.title}" from "${hit.column.title}".`;
    });
    return result;
  }
);

tool(
  "create_column",
  {
    title: "Create column",
    description: "Add a column to the board.",
    inputSchema: {
      title: z.string().min(1),
      index: z.number().int().min(0).optional().describe("0-based position; default is last"),
    },
  },
  ({ title, index }) => {
    const { result } = updateBoard((containers) => {
      const col = { id: crypto.randomUUID(), title, cards: [] };
      containers.splice(index ?? containers.length, 0, col);
      return `Created column "${title}" (${col.id.slice(0, 8)}).`;
    });
    return result;
  }
);

tool(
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
  ({ column, title, index }) => {
    const { result } = updateBoard((containers) => {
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

tool(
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
  ({ column, force }) => {
    const { result } = updateBoard((containers) => {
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
console.error(`[bunbun-mcp] board file: ${DATA_FILE}`);
