// HTTP API for the boards, as a connect-style middleware so it can run inside
// the Vite dev/preview server or the standalone server in server/index.js.
//
//   GET    /api/namespaces          -> { namespaces: [{ name, file }] }
//   POST   /api/namespaces          <- { name, path? }   (201 + { name, file })
//   DELETE /api/namespaces/:name    unregisters it; the board file is kept
//   GET    /api/ns/:name/board      -> { version, updatedAt, containers, etag }
//   PUT    /api/ns/:name/board      <- { baseEtag, containers }   (409 + current board if stale;
//                                      baseVersion is accepted instead of baseEtag)
//   GET    /api/ns/:name/events     -> server-sent events: { version, etag, origin } on every change
//
// etag is a fingerprint of the board file's contents, so a file replaced with the same
// version number (git pull, a restored backup) still counts as a change.
//
// /api/board and /api/events are the same as /api/ns/default/...

import net from "node:net";
import {
  listNamespaces,
  getNamespace,
  createNamespace,
  removeNamespace,
  DEFAULT_NAMESPACE,
  REGISTRY_FILE,
} from "./namespaces.js";

// Images are stored inline as data URLs, so boards get big. BUNBUN_MAX_BODY (bytes) is
// mainly for tests.
const MAX_BODY = Number(process.env.BUNBUN_MAX_BODY) || 100 * 1024 * 1024;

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
  // One channel per board file: the open event streams, and a watcher that sees
  // changes from other processes (the MCP server, hand edits). Started on first use.
  const channels = new Map();

  function channel(ns) {
    let ch = channels.get(ns.file);
    if (ch) return ch;
    ch = { clients: new Set(), lastBroadcast: null };
    // Compared by content, not version: versions can repeat or go down when the file is
    // replaced (git pull, a restored backup).
    ch.broadcast = (board, origin = null) => {
      if (board.etag === ch.lastBroadcast) return;
      ch.lastBroadcast = board.etag;
      const msg = `data: ${JSON.stringify({ version: board.version, etag: board.etag, origin })}\n\n`;
      for (const res of ch.clients) res.write(msg);
    };
    channels.set(ns.file, ch);
    ns.store.watchBoard((board) => ch.broadcast(board));
    return ch;
  }

  console.log(`[bunbun] namespaces: ${REGISTRY_FILE}`);
  console.log(`[bunbun] default board: ${getNamespace(DEFAULT_NAMESPACE).file}`);

  function send(res, status, body) {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(body));
  }

  function readBody(req, res) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on("data", (c) => {
        if (tooLarge) return; // drain the rest so the 413 reply can be delivered
        size += c.length;
        if (size > MAX_BODY) {
          tooLarge = true;
          chunks.length = 0;
          // Close the connection once the reply is out, rather than reading on.
          res.setHeader("Connection", "close");
          res.once("finish", () => req.destroy());
          reject(
            Object.assign(new Error(`The board is too big to save (over ${MAX_BODY / 1024 / 1024} MB).`), {
              status: 413,
            })
          );
        } else chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  async function readJson(req, res) {
    const text = await readBody(req, res);
    try {
      return JSON.parse(text || "{}");
    } catch {
      throw Object.assign(new Error("The request body isn't valid JSON."), { status: 400 });
    }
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
      if (url.pathname === "/api/namespaces") {
        if (req.method === "GET") {
          return send(res, 200, { namespaces: listNamespaces() });
        }
        if (req.method === "POST") {
          const { name, path } = await readJson(req, res);
          const created = createNamespace(name, path);
          return send(res, 201, { name: created.name, file: created.file });
        }
        return send(res, 405, { error: "Method not allowed" });
      }

      const removal = url.pathname.match(/^\/api\/namespaces\/([^/]+)$/);
      if (removal) {
        if (req.method !== "DELETE") return send(res, 405, { error: "Method not allowed" });
        return send(res, 200, removeNamespace(decodeURIComponent(removal[1])));
      }

      // Which board, and which resource of it.
      let name, resource;
      const scoped = url.pathname.match(/^\/api\/ns\/([^/]+)\/(board|events)$/);
      if (scoped) {
        name = decodeURIComponent(scoped[1]);
        resource = scoped[2];
      } else if (url.pathname === "/api/board" || url.pathname === "/api/events") {
        name = DEFAULT_NAMESPACE;
        resource = url.pathname.slice("/api/".length);
      } else {
        return send(res, 404, { error: "Not found" });
      }
      const ns = getNamespace(name);
      const ch = channel(ns);

      if (resource === "board" && req.method === "GET") {
        return send(res, 200, ns.store.readBoard());
      }

      if (resource === "board" && req.method === "PUT") {
        const { baseVersion, baseEtag, containers } = await readJson(req, res);
        const result = ns.store.replaceBoard(containers, { baseVersion, baseEtag });
        if (!result.ok) return send(res, 409, result.board);
        ch.broadcast(result.board, req.headers["x-client-id"] || null);
        const { version, updatedAt, etag } = result.board;
        return send(res, 200, { version, updatedAt, etag });
      }

      if (resource === "events" && req.method === "GET") {
        const { version, etag } = ns.store.readBoard();
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ version, etag, origin: null })}\n\n`);
        ch.clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        req.on("close", () => {
          clearInterval(ping);
          ch.clients.delete(res);
        });
        return;
      }

      send(res, 405, { error: "Method not allowed" });
    } catch (err) {
      // A bad percent-escape in the URL is the client's fault.
      const status = err.status || (err instanceof URIError ? 400 : 500);
      if (status >= 500) console.error(`[bunbun] ${req.method} ${url.pathname}:`, err);
      if (res.headersSent) res.end();
      else send(res, status, { error: err.message });
    }
  };
}
