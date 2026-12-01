// Namespaces: one board per project, each with its own board file.
//
// The registry is data/namespaces.json:
//   { "namespaces": { "<name>": { "path": "<board file>" } } }
// A path is absolute, or relative to the data folder (new namespaces default
// to boards/<name>.json). "default" is always there and uses data/board.json,
// the board from before namespaces existed.
//
//   BUNBUN_HOME         the data folder (default: <repo>/data)
//   BUNBUN_DATA         the default namespace's board file (default: <home>/board.json)
//   BUNBUN_BOARD_ROOTS  more folders a namespace's board file may be in, separated by
//                       the OS path separator (";" on Windows, ":" elsewhere)
//
// A namespace given an explicit path must keep its board inside the data folder or one
// of those roots, so the API can't be used to write files anywhere on disk.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStore, withFileLock, writeFileAtomic, readFileIfExists, parseBoard } from "./store.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const HOME = path.resolve(process.env.BUNBUN_HOME || path.join(repoRoot, "data"));
export const REGISTRY_FILE = path.join(HOME, "namespaces.json");
export const DEFAULT_NAMESPACE = "default";
const DEFAULT_FILE = path.resolve(process.env.BUNBUN_DATA || path.join(HOME, "board.json"));

export const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const NAME_RULES =
  "lowercase letters, digits, - and _, starting with a letter or digit, up to 48 characters";

export class NamespaceError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// Why the registry couldn't be read, if it couldn't; reported alongside lookups.
let registryProblem = null;

// Reads the registry. If it's broken (say a hand edit left a trailing comma), readers
// carry on with just "default" and a warning; `strict` callers, which would rewrite
// the file and lose its entries, get an error instead.
function readRegistry({ strict = false } = {}) {
  let raw;
  try {
    raw = readFileIfExists(REGISTRY_FILE);
    if (raw === null) {
      registryProblem = null;
      return {};
    }
    const data = JSON.parse(raw);
    if (data === null || typeof data !== "object" || Array.isArray(data) ||
        (data.namespaces !== undefined && (typeof data.namespaces !== "object" || data.namespaces === null || Array.isArray(data.namespaces)))) {
      throw new Error('expected { "namespaces": { ... } }');
    }
    registryProblem = null;
    return data.namespaces ?? {};
  } catch (err) {
    const problem = `${REGISTRY_FILE} can't be read (${err.message}). Only "${DEFAULT_NAMESPACE}" is available until it's fixed.`;
    if (problem !== registryProblem) console.warn(`[bunbun] ${problem}`);
    registryProblem = problem;
    if (strict) throw new NamespaceError(problem, 500);
    return {};
  }
}

function writeRegistry(entries) {
  writeFileAtomic(REGISTRY_FILE, JSON.stringify({ namespaces: entries }, null, 2) + "\n");
}

const samePath = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Folders explicit board paths may be in: the data folder, BUNBUN_BOARD_ROOTS, and `extra`. */
export function boardRoots(extra = []) {
  const fromEnv = (process.env.BUNBUN_BOARD_ROOTS || "")
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  return [HOME, ...fromEnv, ...extra].map((p) => path.resolve(p));
}

// Resolves symlinks in the part of `p` that exists, so a link can't lead outside a root.
function realpathOfNearest(p) {
  const missing = [];
  let current = p;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.join(fs.realpathSync.native(current), ...missing);
}

function isInside(root, p) {
  const rel = path.relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

// Checks an explicit board path and returns it resolved.
function checkBoardPath(raw, roots) {
  // UNC and device paths (\\server\share, //server/share, \\?\..., \\.\...) would reach
  // other machines or devices; on Windows that can also leak credentials over SMB.
  if (/^[\\/]{2}/.test(raw)) {
    throw new NamespaceError(`Network and device paths aren't allowed: "${raw}".`, 400);
  }
  if (!path.isAbsolute(raw)) {
    throw new NamespaceError(`The board file path must be absolute: "${raw}".`, 400);
  }
  const resolved = path.resolve(raw);
  // A colon after the drive letter names an NTFS alternate data stream.
  if (process.platform === "win32" && resolved.slice(2).includes(":")) {
    throw new NamespaceError(`Invalid board file path: "${raw}".`, 400);
  }
  if (!resolved.toLowerCase().endsWith(".json")) {
    throw new NamespaceError(`The board file must be a .json file: "${raw}".`, 400);
  }
  const real = realpathOfNearest(resolved);
  const allowed = roots.some((root) => {
    let realRoot;
    try {
      realRoot = fs.realpathSync.native(root);
    } catch {
      realRoot = root;
    }
    return isInside(realRoot, real);
  });
  if (!allowed) {
    throw new NamespaceError(
      `${resolved} is outside the folders boards may be kept in (${roots.join(", ")}). ` +
        `To allow it, add its folder to BUNBUN_BOARD_ROOTS and restart.`,
      403
    );
  }
  return resolved;
}

/** Every namespace, "default" first: [{ name, file }]. */
export function listNamespaces() {
  const list = [{ name: DEFAULT_NAMESPACE, file: DEFAULT_FILE }];
  const entries = readRegistry();
  for (const name of Object.keys(entries).sort()) {
    const entry = entries[name];
    if (name === DEFAULT_NAMESPACE || !NAME_PATTERN.test(name) || typeof entry?.path !== "string") continue;
    list.push({ name, file: path.resolve(HOME, entry.path) });
  }
  return list;
}

// Only the default board is created when its file is missing (first run). Other
// boards may live in repos, where a missing file means "not on this branch".
const stores = new Map();
function storeFor(file, { createIfMissing = false } = {}) {
  const key = `${createIfMissing}:${file}`;
  if (!stores.has(key)) stores.set(key, createStore(file, { createIfMissing }));
  return stores.get(key);
}

/** The namespace called `name`, with its store: { name, file, store }. */
export function getNamespace(name) {
  const ns = listNamespaces().find((n) => n.name === name);
  if (!ns) {
    const names = listNamespaces().map((n) => n.name).join(", ");
    const note = registryProblem ? ` ${registryProblem}` : "";
    throw new NamespaceError(`No namespace "${name}". Namespaces: ${names}.${note}`, 404);
  }
  return { ...ns, store: storeFor(ns.file, { createIfMissing: name === DEFAULT_NAMESPACE }) };
}

/**
 * Registers a namespace. Without `filePath` its board goes in <home>/boards/<name>.json.
 * A given path must be absolute, end in .json and lie inside one of `roots`; if the
 * file exists it must already be a board (it's adopted as is), otherwise it's created
 * with the default columns.
 */
export function createNamespace(name, filePath, { roots = boardRoots() } = {}) {
  name = typeof name === "string" ? name.trim() : "";
  if (!NAME_PATTERN.test(name)) {
    throw new NamespaceError(`Invalid namespace name "${name}": use ${NAME_RULES}.`, 400);
  }
  let stored;
  if (filePath == null || String(filePath).trim() === "") {
    stored = `boards/${name}.json`;
  } else {
    stored = checkBoardPath(String(filePath).trim(), roots);
  }
  const file = path.resolve(HOME, stored);

  return withFileLock(REGISTRY_FILE, () => {
    const entries = readRegistry({ strict: true });
    if (name === DEFAULT_NAMESPACE || entries[name]) {
      throw new NamespaceError(`Namespace "${name}" already exists.`, 409);
    }
    const clash = listNamespaces().find((n) => samePath(n.file, file));
    if (clash) {
      throw new NamespaceError(`${file} is already the board of namespace "${clash.name}".`, 409);
    }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
      throw new NamespaceError(`${file} is a folder, not a board file.`, 400);
    }
    const raw = readFileIfExists(file);
    if (raw !== null) {
      try {
        parseBoard(raw);
      } catch {
        throw new NamespaceError(`${file} exists but isn't a bunbun board file.`, 400);
      }
    }
    entries[name] = { path: stored };
    writeRegistry(entries);
    storeFor(file).ensureBoard(); // creates the file if it's new
    return { name, file, existed: raw !== null };
  });
}

/** Unregisters a namespace. Its board file is left on disk. */
export function removeNamespace(name) {
  if (name === DEFAULT_NAMESPACE) {
    throw new NamespaceError(`The "${DEFAULT_NAMESPACE}" namespace can't be removed.`, 400);
  }
  return withFileLock(REGISTRY_FILE, () => {
    const entries = readRegistry({ strict: true });
    if (!entries[name]) throw new NamespaceError(`No namespace "${name}".`, 404);
    const file = path.resolve(HOME, entries[name].path);
    delete entries[name];
    writeRegistry(entries);
    return { name, file };
  });
}
