// Board server tests: HTTP hardening, live-reload events and the lock file.
// Run with `npm test` (or `node tests/server.test.mjs` after `npm run build`).
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { repo, sleep, tempDir, check, finish, fail, startServer } from "./helpers.mjs";

const PORT = 4399;
const work = tempDir("bunbun-server-test-");
const data = path.join(work, "board.json");

function request(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, method, path: p, headers }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode, body: text }));
    });
    req.on("error", (e) => resolve({ status: "ERR " + e.code, body: "" }));
    if (body) req.write(body);
    req.end();
  });
}

let server;
try {
  server = await startServer({ port: PORT, data });

  let r = await request("GET", "/%");
  check("malformed URL answers 400", r.status === 400, r.status);
  r = await request("GET", "/api/board");
  check("server survives a malformed URL", r.status === 200, r.status);
  const board = JSON.parse(r.body);

  const sibling = path.join(repo, "dist-ssr");
  const siblingExisted = fs.existsSync(sibling);
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, "bunbun-test-secret.txt"), "SECRET");
  r = await request("GET", "/..%2fdist-ssr%2fbunbun-test-secret.txt");
  check("files next to dist/ are not served", !r.body.includes("SECRET"));
  if (siblingExisted) fs.rmSync(path.join(sibling, "bunbun-test-secret.txt"));
  else fs.rmSync(sibling, { recursive: true });

  for (const [host, want] of [
    ["attacker.example:4399", 403],
    ["localhost:4399", 200],
    ["192.168.1.10:4399", 200],
    ["[::1]:4399", 200],
  ]) {
    r = await request("GET", "/api/board", { headers: { Host: host } });
    check(`Host ${host} answers ${want}`, r.status === want, r.status);
  }

  const put = (baseVersion, origin) =>
    request("PUT", "/api/board", {
      headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify({ baseVersion, containers: board.containers }),
    });
  r = await put(board.version, "http://evil.example");
  check("cross-origin write rejected", r.status === 403, r.status);
  r = await put(board.version, `http://127.0.0.1:${PORT}`);
  check("same-origin write accepted", r.status === 200, r.status);
  r = await put(board.version, null);
  check("stale baseVersion answers 409", r.status === 409, r.status);

  // Live-reload events, including when the version goes down (file replaced).
  const events = [];
  const sse = http.get({ host: "127.0.0.1", port: PORT, path: "/api/events" }, (res) =>
    res.on("data", (d) => events.push(String(d)))
  );
  await sleep(300);
  fs.writeFileSync(data, JSON.stringify(board.containers)); // a bare array loads as version 0
  await sleep(1200);
  sse.destroy();
  check("event sent when the version goes down", events.some((e) => e.includes('"version":0')), JSON.stringify(events));

  // A lock left by a process that no longer exists is broken right away.
  fs.writeFileSync(data + ".lock", "999999");
  let t = Date.now();
  r = await put(0, null);
  check("dead process's lock broken at once", r.status === 200 && Date.now() - t < 1000, `${r.status} ${Date.now() - t}ms`);
  check("lock released after the write", !fs.existsSync(data + ".lock"));

  // A lock held by a live process is waited on until it counts as hung (10 s).
  fs.writeFileSync(data + ".lock", String(process.pid));
  t = Date.now();
  r = await put(1, null);
  const waited = Date.now() - t;
  check("live lock waited out, then broken", r.status === 200 && waited >= 9900, `${r.status} ${waited}ms`);
  fs.rmSync(data + ".lock", { force: true });

  await server.stop();
  const leftovers = fs.readdirSync(work).filter((f) => f !== "board.json");
  check("no stray lock or temp files", leftovers.length === 0, leftovers.join(","));
} catch (err) {
  fail(err);
} finally {
  await server?.stop();
  fs.rmSync(work, { recursive: true, force: true });
}
finish();
