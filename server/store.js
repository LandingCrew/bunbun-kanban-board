// File-backed board store, shared by the web server and the MCP server.
//
// A board lives in one JSON file: { version, updatedAt, containers }.
// Every write goes through a lock file and an atomic rename, and bumps
// `version`, so the browser and the MCP server can edit the same board
// without clobbering each other. Which file a namespace uses is decided by
// server/namespaces.js; this module works on any board file.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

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

// Reads a lock as { pid, mtimeMs }, or null if it's gone.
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
function breakLock(lockFile, seen) {
  const moved = `${lockFile}.${process.pid}.${Date.now()}.stale`;
  try {
    fs.renameSync(lockFile, moved);
  } catch {
    return; // someone else already broke it
  }
  const taken = readLock(moved);
  if (taken && (taken.pid !== seen.pid || taken.mtimeMs !== seen.mtimeMs) && !isStale(taken)) {
    try {
      fs.linkSync(moved, lockFile); // fails if a new lock exists, which is fine
    } catch {
      // ignore
    }
  }
  fs.rmSync(moved, { force: true });
}

function acquireLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  // Longer than STALE_LOCK_MS, so a waiter always outlives a hung holder.
  const deadline = Date.now() + STALE_LOCK_MS + 2000;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const lock = readLock(lockFile);
      if (!lock) continue; // released between open and read
      // A just-created lock may not have its pid written yet; give it a moment.
      if (isStale(lock) && (lock.pid > 0 || Date.now() - lock.mtimeMs > 1000)) {
        breakLock(lockFile, lock);
        continue;
      }
      if (Date.now() > deadline) throw new Error(`Board is locked: ${lockFile}`);
      sleepSync(20);
    }
  }
}

function releaseLock(lockFile) {
  // Don't remove a lock another process took after judging ours stale.
  const lock = readLock(lockFile);
  if (lock && lock.pid === process.pid) fs.rmSync(lockFile, { force: true });
}

/** Runs `fn` while holding `<file>.lock`, shared by every process using the file. */
export function withFileLock(file, fn) {
  const lockFile = file + ".lock";
  acquireLock(lockFile);
  try {
    return fn();
  } finally {
    releaseLock(lockFile);
  }
}

/** Replaces `file` with `text` atomically. */
export function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  withRetry(() => fs.renameSync(tmp, file));
}

/** Reads `file`, or returns null if it doesn't exist. */
export function readFileIfExists(file) {
  try {
    return withRetry(() => fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/** Parses board file contents. Throws if the text isn't a board. */
export function parseBoard(raw) {
  const board = JSON.parse(raw);
  // Accept a bare containers array (the old Export format) as version 0.
  if (Array.isArray(board)) return { version: 0, updatedAt: null, containers: board };
  if (!board || !Array.isArray(board.containers) || !Number.isInteger(board.version)) {
    throw new Error("not a bunbun board file");
  }
  return board;
}

/**
 * A fingerprint of the file's exact contents. Changes are detected by this rather
 * than by `version`, which a replaced file (git pull, a restored backup) can repeat.
 */
export const etagOf = (text) => crypto.createHash("sha1").update(text).digest("base64url");

const isId = (x) => (typeof x === "string" && x !== "") || Number.isFinite(x);
const isRecord = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

// Checks the board's shape and fills in missing fields, so every reader (the page,
// the MCP tools) can rely on them. Keeps each card's containerId matching its column.
function normalize(containers) {
  if (!Array.isArray(containers)) throw badRequest("containers must be an array");
  for (const c of containers) {
    if (!isRecord(c) || !isId(c.id)) throw badRequest("every column needs an id");
    if (typeof c.title !== "string") c.title = "";
    if (c.cards !== undefined && !Array.isArray(c.cards)) throw badRequest("a column's cards must be an array");
    c.cards = c.cards ?? [];
    for (const card of c.cards) {
      if (!isRecord(card) || !isId(card.id)) throw badRequest("every card needs an id");
      if (typeof card.title !== "string") card.title = "";
      if (typeof card.message !== "string") card.message = "";
      if (typeof card.color !== "string") card.color = COLORS.default;
      card.images = Array.isArray(card.images) ? card.images.filter((i) => typeof i === "string") : [];
      card.containerId = c.id;
    }
  }
  return containers;
}

/**
 * The store for one board file. With `createIfMissing`, a missing file is created
 * with the default columns on first use; otherwise reads and writes report it
 * missing (a board in a repo shouldn't be silently recreated, say on another branch).
 */
export function createStore(file, { createIfMissing = false } = {}) {
  file = path.resolve(file);

  const missingError = () =>
    Object.assign(new Error(`The board file is missing: ${file}`), {
      status: 404,
      code: "board_file_missing",
    });

  function readUnlocked() {
    const raw = readFileIfExists(file);
    return raw === null ? null : { ...parseBoard(raw), etag: etagOf(raw) };
  }

  // Writes the board (without its etag) and returns it with the new file's etag.
  function writeUnlocked({ version, updatedAt, containers }) {
    const text = JSON.stringify({ version, updatedAt, containers }, null, 2);
    writeFileAtomic(file, text);
    return { version, updatedAt, containers, etag: etagOf(text) };
  }

  const withLock = (fn) => withFileLock(file, fn);

  function create() {
    return withLock(() => {
      const existing = readUnlocked();
      if (existing) return existing;
      return writeUnlocked({ version: 1, updatedAt: new Date().toISOString(), containers: seedContainers() });
    });
  }

  return {
    file,

    /** The board, or null if the file doesn't exist. Never creates it. */
    peekBoard: readUnlocked,

    /** The board; a missing file is created if `createIfMissing`, else an error. */
    readBoard() {
      const board = readUnlocked();
      if (board) return board;
      if (!createIfMissing) throw missingError();
      return create();
    },

    /** The board, creating the file with the default columns if it doesn't exist. */
    ensureBoard() {
      return readUnlocked() || create();
    },

    /**
     * Replace the whole board (used by the browser). The save is refused if the file
     * changed since the caller read it: `baseEtag` if given, else `baseVersion`.
     * Returns { ok: true, board } or { ok: false, board } with the current board.
     */
    replaceBoard(containers, { baseVersion, baseEtag } = {}) {
      return withLock(() => {
        let current = readUnlocked();
        if (!current) {
          if (!createIfMissing) throw missingError();
          current = { version: 0, etag: null };
        }
        const stale = baseEtag != null ? baseEtag !== current.etag : baseVersion != null && baseVersion !== current.version;
        if (stale) return { ok: false, board: current };
        const board = writeUnlocked({
          version: current.version + 1,
          updatedAt: new Date().toISOString(),
          containers: normalize(containers),
        });
        return { ok: true, board };
      });
    },

    /**
     * Read-modify-write the board (used by the MCP server).
     * `fn(containers)` mutates the array in place and may return a result value.
     */
    updateBoard(fn) {
      return withLock(() => {
        let current = readUnlocked();
        if (!current) {
          if (!createIfMissing) throw missingError();
          current = { version: 0, containers: seedContainers() };
        }
        const containers = structuredClone(current.containers);
        const result = fn(containers);
        const board = writeUnlocked({
          version: current.version + 1,
          updatedAt: new Date().toISOString(),
          containers: normalize(containers),
        });
        return { board, result };
      });
    },

    /** Calls `onChange(board)` whenever the file's contents change, from any process. */
    watchBoard(onChange) {
      let lastEtag = null;
      const check = () => {
        try {
          const board = readUnlocked();
          if (board && board.etag !== lastEtag) {
            lastEtag = board.etag;
            onChange(board);
          }
        } catch {
          // half-written or locked; the next poll will catch it
        }
      };
      check();
      fs.watchFile(file, { interval: 250 }, check);
      return () => fs.unwatchFile(file, check);
    },
  };
}
