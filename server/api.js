// HTTP API for the board, as a connect-style middleware so it can run inside
// the Vite dev/preview server or the standalone server in server/index.js.
//
//   GET  /api/board   -> { version, updatedAt, containers }
//   PUT  /api/board   <- { baseVersion, containers }   (409 + current board if stale)
//   GET  /api/events  -> server-sent events: { version, origin } on every change

import net from "node:net";
import { readBoard, replaceBoard, watchBoard, DATA_FILE } from "./store.js";

const MAX_BODY = 100 * 1024 * 1024; // images are stored inline as data URLs

// Hostnames the API answers to, besides localhost and IP addresses. Checking the Host
// header stops DNS rebinding: a web page whose domain is re-pointed at 127.0.0.1 would
// otherwise count as same-origin and could read and replace the board.
const EXTRA_HOSTS = [process.env.HOST, ...(process.env.BUNBUN_ALLOWED_HOSTS || "").split(",")]
  .map((h) => (h || "").trim().toLowerCase())
  .filter(Boolean);

function hostnameOf(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isAllowedHost(hostHeader) {
  const name = hostnameOf(hostHeader);
  if (!name) return false;
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    net.isIP(name.replace(/^\[|\]$/g, "")) !== 0 || // an IP can't be rebound
    EXTRA_HOSTS.includes(name)
  );
}

// Writes must come from a page served by this same server.
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // not sent by a browser (curl, scripts)
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export function createApi() {
  const clients = new Set();
  let lastBroadcast = null;

  // Versions can go down (file deleted, a backup restored), so compare for any change.
  function broadcast(board, origin = null) {
    if (board.version === lastBroadcast) return;
    lastBroadcast = board.version;
    const msg = `data: ${JSON.stringify({ version: board.version, origin })}\n\n`;
    for (const res of clients) res.write(msg);
  }

  // Changes from other processes (the MCP server, hand edits) arrive through the file watcher.
  watchBoard((board) => broadcast(board));
  console.log(`[bunbun] board file: ${DATA_FILE}`);

  function send(res, status, body) {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(body));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(Object.assign(new Error("Body too large"), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  return async function api(req, res, next) {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return send(res, 400, { error: "Bad request" });
    }
    if (!url.pathname.startsWith("/api/")) return next();

    if (!isAllowedHost(req.headers.host)) {
      return send(res, 403, {
        error: `Host "${req.headers.host}" is not allowed. Add it to BUNBUN_ALLOWED_HOSTS.`,
      });
    }
    if (req.method !== "GET" && !isSameOrigin(req)) {
      return send(res, 403, { error: "Cross-origin writes are not allowed." });
    }

    try {
      if (url.pathname === "/api/board" && req.method === "GET") {
        return send(res, 200, readBoard());
      }

      if (url.pathname === "/api/board" && req.method === "PUT") {
        const { baseVersion, containers } = JSON.parse(await readBody(req));
        const result = replaceBoard(containers, baseVersion);
        if (!result.ok) return send(res, 409, result.board);
        broadcast(result.board, req.headers["x-client-id"] || null);
        return send(res, 200, { version: result.board.version, updatedAt: result.board.updatedAt });
      }

      if (url.pathname === "/api/events" && req.method === "GET") {
        const { version } = readBoard();
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ version, origin: null })}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }

      send(res, 404, { error: "Not found" });
    } catch (err) {
      console.error(`[bunbun] ${req.method} ${url.pathname}:`, err);
      if (res.headersSent) res.end();
      else send(res, err.status || 500, { error: err.message });
    }
  };
}
