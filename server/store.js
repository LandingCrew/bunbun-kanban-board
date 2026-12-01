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

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // signal 0 only checks that the process exists
    return true;
  } catch (err) {
    return err.code === "EPERM"; // exists, but belongs to another user
  }
}

// Reads the lock as { pid, mtimeMs }, or null if it's gone.
function readLock(file) {
  try {
    const { mtimeMs } = fs.statSync(file);
    return { pid: Number(fs.readFileSync(file, "utf8")), mtimeMs };
  } catch {
    return null;
  }
}

// The holder crashed (its process is gone), or has held the lock far longer than any
// write takes.
const isStale = (lock) =>
  !processAlive(lock.pid) || Date.now() - lock.mtimeMs > STALE_LOCK_MS;

// Removes a stale lock. Renaming first means only one waiter can take it, and if what
// got renamed turns out to be a newer, live lock, it's put back.
function breakLock(seen) {
  const moved = `${LOCK_FILE}.${process.pid}.${Date.now()}.stale`;
  try {
    fs.renameSync(LOCK_FILE, moved);
  } catch {
    return; // someone else already broke it
  }
  const taken = readLock(moved);
  if (taken && (taken.pid !== seen.pid || taken.mtimeMs !== seen.mtimeMs) && !isStale(taken)) {
    try {
      fs.linkSync(moved, LOCK_FILE); // fails if a new lock exists, which is fine
    } catch {
      // ignore
    }
  }
  fs.rmSync(moved, { force: true });
}

function acquireLock() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  // Longer than STALE_LOCK_MS, so a waiter always outlives a hung holder.
  const deadline = Date.now() + STALE_LOCK_MS + 2000;
  for (;;) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const lock = readLock(LOCK_FILE);
      if (!lock) continue; // released between open and read
      // A just-created lock may not have its pid written yet; give it a moment.
      if (isStale(lock) && (lock.pid > 0 || Date.now() - lock.mtimeMs > 1000)) {
        breakLock(lock);
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Board is locked: ${LOCK_FILE}`);
      sleepSync(20);
    }
  }
}

function releaseLock() {
  // Don't remove a lock another process took after judging ours stale.
  const lock = readLock(LOCK_FILE);
  if (lock && lock.pid === process.pid) fs.rmSync(LOCK_FILE, { force: true });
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
