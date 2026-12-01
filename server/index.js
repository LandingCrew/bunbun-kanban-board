// Standalone server: serves the built app from dist/ plus the board API.
// Build first with `npm run build`, or just run `npm start`.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApi } from "./api.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const port = Number(process.env.PORT || 4310);
const host = process.env.HOST || "127.0.0.1";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

if (!fs.existsSync(path.join(root, "index.html"))) {
  console.error("dist/ is missing. Run `npm run build` first (or `npm start`).");
  process.exit(1);
}

const api = createApi();

function fail(res, status, message) {
  if (res.headersSent) return res.destroy();
  res.statusCode = status;
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(message);
}

function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  } catch {
    return fail(res, 400, "Bad request");
  }
  let file = path.join(root, pathname);
  // The separator matters: without it, a sibling such as dist-ssr/ would also match.
  const inside = file.startsWith(root + path.sep);
  if (!inside || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(root, "index.html");
  }
  res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream");
  fs.createReadStream(file)
    .on("error", () => fail(res, 500, "Could not read file"))
    .pipe(res);
}

http
  .createServer((req, res) => {
    api(req, res, () => serveStatic(req, res)).catch((err) => {
      console.error(`[bunbun] ${req.method} ${req.url}:`, err);
      fail(res, 500, "Internal error");
    });
  })
  .listen(port, host, () => console.log(`[bunbun] http://${host}:${port}`));
