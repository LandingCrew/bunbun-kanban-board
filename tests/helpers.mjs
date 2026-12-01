// Shared helpers for the test scripts. Each test runs the real server on a
// temporary board file, so it never touches data/board.json.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

let failures = 0;
export function check(name, ok, extra = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && extra ? "  " + extra : ""}`);
}
export function finish() {
  console.log(failures ? `${failures} failure(s)` : "all passed");
  process.exit(failures ? 1 : 0);
}
export function fail(err) {
  failures++;
  console.log("FAIL  test crashed:", err.stack || err.message);
}

/** Polls `fn` until it returns something truthy, or gives up after `ms`. */
export async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      if (await fn()) return true;
    } catch {
      // not ready yet
    }
    if (Date.now() > end) return false;
    await sleep(100);
  }
}

/** Lists every file under `dir`, as paths relative to it. */
export function filesUnder(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)));
}

/**
 * Starts server/index.js (needs dist/; run `npm run build` first). `home` is the
 * data folder (namespace registry, boards/); `data` the default board's file.
 */
export async function startServer({ port, data, home = path.dirname(data), env = {} }) {
  if (!fs.existsSync(path.join(repo, "dist", "index.html"))) {
    throw new Error("dist/ is missing; run `npm run build` first");
  }
  const proc = spawn(process.execPath, ["server/index.js"], {
    cwd: repo,
    env: {
      ...process.env,
      PORT: String(port),
      BUNBUN_HOME: home,
      BUNBUN_DATA: data,
      HOST: "127.0.0.1",
      ...env,
    },
    stdio: "ignore",
  });
  const up = await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/board`)).ok, 10000);
  if (!up) throw new Error("server did not start");
  const exited = new Promise((r) => proc.once("exit", r));
  return {
    async stop() {
      proc.kill();
      await exited;
    },
  };
}
