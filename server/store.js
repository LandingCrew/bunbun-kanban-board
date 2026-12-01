// File-backed board store, shared by the web server and the MCP server.
//
// The board lives in one JSON file: { version, updatedAt, containers }.
// Every write goes through a lock file and an atomic rename, and bumps
// `version`, so the browser and the MCP server can edit the same board
// without clobbering each other.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DATA_FILE = path.resolve(
  process.env.BUNBUN_DATA || path.join(repoRoot, "data", "board.json")
);
const LOCK_FILE = DATA_FILE + ".lock";
const STALE_LOCK_MS = 10_000;

export const COLORS = {
  default: "text-white",
  red: "text-red-300",
  blue: "text-sky-300",
};

export function colorName(cls) {
  return Object.keys(COLORS).find((k) => COLORS[k] === cls) || cls;
}

function seedContainers() {
  return ["Backlog", "To do", "In progress", "Done"].map((title) => ({
    id: crypto.randomUUID(),
    title,
    cards: [],
  }));
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withRetry(fn, attempts = 20) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      // Windows briefly refuses renames/reads while another process has the file open.
      if (i >= attempts || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
      sleepSync(25);
    }
  }
}

function acquireLock() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > STALE_LOCK_MS) {
          fs.rmSync(LOCK_FILE, { force: true });
          continue;
        }
      } catch {
        continue; // lock vanished between open and stat
      }
      if (Date.now() > deadline) throw new Error(`Board is locked: ${LOCK_FILE}`);
      sleepSync(20);
    }
  }
}

function releaseLock() {
  fs.rmSync(LOCK_FILE, { force: true });
}

function readUnlocked() {
  let raw;
  try {
    raw = withRetry(() => fs.readFileSync(DATA_FILE, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  const board = JSON.parse(raw);
  // Accept a bare containers array (the old Export format) as version 0.
  if (Array.isArray(board)) return { version: 0, updatedAt: null, containers: board };
  return board;
}

function writeUnlocked(board) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(board, null, 2));
  withRetry(() => fs.renameSync(tmp, DATA_FILE));
}

function withLock(fn) {
  acquireLock();
  try {
    return fn();
  } finally {
    releaseLock();
  }
}

/** Read the board, creating it with the default columns if the file does not exist. */
export function readBoard() {
  const board = readUnlocked();
  if (board) return board;
  return withLock(() => {
    const existing = readUnlocked();
    if (existing) return existing;
    const fresh = { version: 1, updatedAt: new Date().toISOString(), containers: seedContainers() };
    writeUnlocked(fresh);
    return fresh;
  });
}

/**
 * Replace the whole board (used by the browser).
 * Returns { ok: true, board } or { ok: false, board } when baseVersion is stale.
 */
export function replaceBoard(containers, baseVersion) {
  return withLock(() => {
    const current = readUnlocked() || { version: 0, containers: [] };
    if (baseVersion != null && baseVersion !== current.version) {
      return { ok: false, board: current };
    }
    const board = {
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
      containers: normalize(containers),
    };
    writeUnlocked(board);
    return { ok: true, board };
  });
}

/**
 * Read-modify-write the board (used by the MCP server).
 * `fn(containers)` mutates the array in place and may return a result value.
 */
export function updateBoard(fn) {
  return withLock(() => {
    const current = readUnlocked() || { version: 0, containers: seedContainers() };
    const containers = structuredClone(current.containers);
    const result = fn(containers);
    const board = {
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
      containers: normalize(containers),
    };
    writeUnlocked(board);
    return { board, result };
  });
}

// Keep each card's containerId consistent with the column it sits in.
function normalize(containers) {
  if (!Array.isArray(containers)) throw new Error("containers must be an array");
  for (const c of containers) {
    c.cards = Array.isArray(c.cards) ? c.cards : [];
    for (const card of c.cards) {
      card.containerId = c.id;
      card.images = Array.isArray(card.images) ? card.images : [];
    }
  }
  return containers;
}

/** Calls `onChange(board)` whenever the file changes on disk, from any process. */
export function watchBoard(onChange) {
  let lastVersion = null;
  const check = () => {
    try {
      const board = readUnlocked();
      if (board && board.version !== lastVersion) {
        lastVersion = board.version;
        onChange(board);
      }
    } catch {
      // half-written or locked; the next poll will catch it
    }
  };
  check();
  fs.watchFile(DATA_FILE, { interval: 250 }, check);
  return () => fs.unwatchFile(DATA_FILE, check);
}
