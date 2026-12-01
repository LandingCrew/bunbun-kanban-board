// Board server tests: HTTP hardening, namespaces, live-reload events and the lock file.
// Run with `npm test` (or `node tests/server.test.mjs` after `npm run build`).
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repo, sleep, tempDir, check, finish, fail, startServer, filesUnder } from "./helpers.mjs";

const PORT = 4399;
const work = tempDir("bunbun-server-test-");
const data = path.join(work, "board.json");
// Folders outside the data folder: one allowed through BUNBUN_BOARD_ROOTS, one not.
const allowedRoot = tempDir("bunbun-allowed-root-");
const outsideRoot = tempDir("bunbun-outside-root-");
const BS = String.fromCharCode(92); // backslash
const MAX_BODY = 512 * 1024; // a small body limit, so the 413 test needn't send 100 MB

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
  server = await startServer({
    port: PORT,
    data,
    env: { BUNBUN_BOARD_ROOTS: allowedRoot, BUNBUN_MAX_BODY: String(MAX_BODY) },
  });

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
  r = await request("PUT", "/api/board", { body: "{nope" });
  check("invalid JSON body answers 400", r.status === 400, r.status);

  // ---- change detection by content (etag), not just version ----
  const putJson = (p, body) =>
    request("PUT", p, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let current = JSON.parse((await request("GET", "/api/board")).body);
  check("GET returns an etag", typeof current.etag === "string" && current.etag.length > 10, current.etag);
  r = await putJson("/api/board", { baseEtag: current.etag, containers: current.containers });
  const savedEtag = JSON.parse(r.body).etag;
  check("PUT with the current etag saves and returns the new etag", r.status === 200 && savedEtag && savedEtag !== current.etag, r.body);
  r = await putJson("/api/board", { baseEtag: current.etag, containers: current.containers });
  check("PUT with a stale etag answers 409", r.status === 409, r.status);

  // A file replaced by different content with the same version (git pull, a backup).
  current = JSON.parse((await request("GET", "/api/board")).body);
  const sameVersionEvents = [];
  const svSse = http.get({ host: "127.0.0.1", port: PORT, path: "/api/events" }, (res) =>
    res.on("data", (d) => sameVersionEvents.push(String(d)))
  );
  await sleep(400);
  fs.writeFileSync(
    data,
    JSON.stringify({ version: current.version, updatedAt: null, containers: [{ id: "pulled", title: "From git", cards: [] }] })
  );
  await sleep(1000);
  svSse.destroy();
  check(
    "same-version replacement is broadcast",
    sameVersionEvents.some((e) => e.includes(`"version":${current.version}`) && !e.includes(current.etag)),
    JSON.stringify(sameVersionEvents)
  );
  r = await putJson("/api/board", { baseEtag: current.etag, containers: current.containers });
  check("same-version replacement makes old saves conflict", r.status === 409 && r.body.includes("From git"), r.status);
  r = await putJson("/api/board", { baseVersion: current.version, containers: current.containers });
  check("baseVersion alone is still accepted (older clients)", r.status === 200, r.status);

  // A body over the limit gets a real 413 reply rather than a reset connection.
  r = await request("PUT", "/api/board", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ containers: [{ id: "big", title: "x".repeat(MAX_BODY * 2), cards: [] }] }),
  });
  check("oversized body answers 413", r.status === 413 && r.body.includes("too big"), `${r.status} ${r.body}`);
  r = await request("GET", "/api/board");
  check("server fine after a 413", r.status === 200, r.status);

  // The board's shape is checked; missing fields are filled in.
  current = JSON.parse((await request("GET", "/api/board")).body);
  r = await putJson("/api/board", { baseEtag: current.etag, containers: [{ title: "no id", cards: [] }] });
  check("column without an id answers 400", r.status === 400, r.status);
  r = await putJson("/api/board", { baseEtag: current.etag, containers: [{ id: "c", cards: [{ title: "no id" }] }] });
  check("card without an id answers 400", r.status === 400, r.status);
  r = await putJson("/api/board", { baseEtag: current.etag, containers: [{ id: "c", cards: [{ id: "k" }] }] });
  const filled = JSON.parse(fs.readFileSync(data, "utf8")).containers[0];
  check(
    "missing titles, notes and colours are filled in",
    r.status === 200 && filled.title === "" && filled.cards[0].title === "" && filled.cards[0].message === "" && filled.cards[0].color === "text-white",
    JSON.stringify(filled)
  );

  // ---- namespaces ----
  const json = (method, p, body) =>
    request(method, p, { headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
  r = await json("GET", "/api/namespaces");
  const listed = JSON.parse(r.body).namespaces;
  check("default namespace listed", listed.length === 1 && listed[0].name === "default" && listed[0].file === data, r.body);

  r = await json("POST", "/api/namespaces", { name: "alpha" });
  const alphaFile = path.join(work, "boards", "alpha.json");
  check("create namespace in the data folder", r.status === 201 && fs.existsSync(alphaFile), `${r.status} ${r.body}`);
  r = await json("POST", "/api/namespaces", { name: "alpha" });
  check("duplicate namespace answers 409", r.status === 409, r.status);
  r = await json("POST", "/api/namespaces", { name: "Bad Name" });
  check("invalid name answers 400", r.status === 400, r.status);
  r = await json("POST", "/api/namespaces", { name: "rel", path: "relative/board.json" });
  check("relative path answers 400", r.status === 400, r.status);
  r = await json("POST", "/api/namespaces", { name: "txt", path: path.join(work, "board.txt") });
  check("non-.json path answers 400", r.status === 400, r.status);

  const customFile = path.join(work, "elsewhere", "project", "board.json");
  r = await json("POST", "/api/namespaces", { name: "custom", path: customFile });
  check("create namespace at a given path", r.status === 201 && fs.existsSync(customFile), `${r.status} ${r.body}`);
  r = await json("POST", "/api/namespaces", { name: "custom2", path: customFile });
  check("a file can't belong to two namespaces", r.status === 409, r.status);

  // Explicit paths must stay inside the data folder or BUNBUN_BOARD_ROOTS.
  r = await json("POST", "/api/namespaces", { name: "outside", path: path.join(outsideRoot, "board.json") });
  check("path outside the allowed folders refused", r.status === 403 && !fs.existsSync(path.join(outsideRoot, "board.json")), `${r.status} ${r.body}`);
  r = await json("POST", "/api/namespaces", { name: "escape", path: path.join(work, "..", path.basename(outsideRoot), "x.json") });
  check("'..' can't climb out of the data folder", r.status === 403, r.status);
  const allowedFile = path.join(allowedRoot, "project", "board.json");
  r = await json("POST", "/api/namespaces", { name: "rooted", path: allowedFile });
  check("BUNBUN_BOARD_ROOTS allows a folder", r.status === 201 && fs.existsSync(allowedFile), `${r.status} ${r.body}`);
  for (const [label, p] of [
    ["UNC path", `${BS}${BS}server${BS}share${BS}board.json`],
    ["forward-slash UNC path", "//server/share/board.json"],
    ["device path", `${BS}${BS}?${BS}${work}${BS}device.json`],
  ]) {
    r = await json("POST", "/api/namespaces", { name: "unc", path: p });
    check(`${label} refused`, r.status === 400, `${r.status} ${r.body}`);
  }
  if (process.platform === "win32") {
    r = await json("POST", "/api/namespaces", { name: "ads", path: path.join(work, "x.json:stream.json") });
    check("alternate data stream refused", r.status === 400, r.status);
  }

  const notBoard = path.join(work, "not-a-board.json");
  fs.writeFileSync(notBoard, JSON.stringify({ hello: "world" }));
  r = await json("POST", "/api/namespaces", { name: "nb", path: notBoard });
  check("existing non-board file refused", r.status === 400 && fs.readFileSync(notBoard, "utf8").includes("hello"), r.status);

  const existing = path.join(work, "existing.json");
  fs.writeFileSync(existing, JSON.stringify({ version: 7, updatedAt: null, containers: [{ id: "c1", title: "Kept", cards: [] }] }));
  r = await json("POST", "/api/namespaces", { name: "adopted", path: existing });
  const adopted = JSON.parse((await json("GET", "/api/ns/adopted/board")).body);
  check("existing board file adopted as is", r.status === 201 && adopted.version === 7 && adopted.containers[0].title === "Kept", JSON.stringify(adopted));

  // Boards are separate.
  const alphaBoard = JSON.parse((await json("GET", "/api/ns/alpha/board")).body);
  r = await json("PUT", "/api/ns/alpha/board", {
    baseVersion: alphaBoard.version,
    containers: [{ id: "a1", title: "Alpha only", cards: [] }],
  });
  const defaultAfter = (await json("GET", "/api/board")).body;
  check("writes go to their own namespace", r.status === 200 && !defaultAfter.includes("Alpha only") && fs.readFileSync(alphaFile, "utf8").includes("Alpha only"), r.status);
  check("/api/ns/default is /api/board", (await json("GET", "/api/ns/default/board")).body === defaultAfter);
  r = await json("GET", "/api/ns/nope/board");
  check("unknown namespace answers 404", r.status === 404, r.status);
  r = await json("GET", "/api/ns/%E0%A4%A/board");
  check("bad escape in namespace answers 400", r.status === 400, r.status);

  // Events are per namespace.
  const { createStore } = await import(pathToFileURL(path.join(repo, "server/store.js")));
  const alphaEvents = [];
  const alphaSse = http.get({ host: "127.0.0.1", port: PORT, path: "/api/ns/alpha/events" }, (res) =>
    res.on("data", (d) => alphaEvents.push(String(d)))
  );
  await sleep(400);
  const before = alphaEvents.length;
  createStore(data).updateBoard((cs) => cs.push({ id: "d-only", title: "default only", cards: [] }));
  await sleep(800);
  const afterDefaultWrite = alphaEvents.length;
  createStore(alphaFile).updateBoard((cs) => cs.push({ id: "a2", title: "external alpha", cards: [] }));
  await sleep(800);
  alphaSse.destroy();
  check("namespace events ignore other boards", afterDefaultWrite === before, JSON.stringify(alphaEvents));
  check("namespace events see outside writes", alphaEvents.length > afterDefaultWrite, JSON.stringify(alphaEvents));

  // A namespace's missing board file is reported, not silently recreated.
  r = await json("POST", "/api/namespaces", { name: "gone" });
  const goneFile = path.join(work, "boards", "gone.json");
  fs.rmSync(goneFile);
  r = await json("GET", "/api/ns/gone/board");
  check("missing board file answers 404", r.status === 404 && r.body.includes("missing"), `${r.status} ${r.body}`);
  await json("GET", "/api/namespaces");
  await request("GET", "/api/ns/gone/events");
  r = await json("PUT", "/api/ns/gone/board", { containers: [] });
  check("saving to a missing board file answers 404", r.status === 404, r.status);
  check("missing board file not recreated", !fs.existsSync(goneFile));

  // A broken registry leaves "default" working and isn't overwritten.
  const registryFile = path.join(work, "namespaces.json");
  const goodRegistry = fs.readFileSync(registryFile, "utf8");
  fs.writeFileSync(registryFile, goodRegistry.replace(/\}\s*$/, ",}"));
  r = await request("GET", "/api/board");
  check("broken registry: default board still works", r.status === 200, r.status);
  r = await json("GET", "/api/namespaces");
  check("broken registry: only default listed", r.status === 200 && JSON.parse(r.body).namespaces.length === 1, r.body);
  r = await json("GET", "/api/ns/alpha/board");
  check("broken registry: lookups explain why", r.status === 404 && r.body.includes("can't be read"), r.body);
  const brokenText = fs.readFileSync(registryFile, "utf8");
  r = await json("POST", "/api/namespaces", { name: "while-broken" });
  check("broken registry: not overwritten by a create", r.status >= 500 && fs.readFileSync(registryFile, "utf8") === brokenText, r.status);
  fs.writeFileSync(registryFile, goodRegistry);

  const registry = JSON.parse(fs.readFileSync(path.join(work, "namespaces.json"), "utf8")).namespaces;
  check(
    "registry stores data-folder paths relatively and others absolutely",
    registry.alpha.path === "boards/alpha.json" && registry.custom.path === customFile && registry.adopted.path === existing,
    JSON.stringify(registry)
  );

  r = await json("DELETE", "/api/namespaces/alpha");
  check("remove namespace keeps its file", r.status === 200 && fs.existsSync(alphaFile), r.status);
  r = await json("GET", "/api/ns/alpha/board");
  check("removed namespace answers 404", r.status === 404, r.status);
  r = await json("DELETE", "/api/namespaces/default");
  check("default namespace can't be removed", r.status === 400, r.status);

  fs.rmSync(data);
  r = await request("GET", "/api/board");
  check("missing default board is recreated", r.status === 200 && JSON.parse(r.body).version === 1 && fs.existsSync(data), r.status);

  // Live-reload events, including when the version goes down (file replaced).
  // (The default board changed above; the tests below write it from scratch.)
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
  const leftovers = filesUnder(work).filter((f) => /.(lock|tmp|stale)$/.test(f));
  check("no stray lock or temp files", leftovers.length === 0, leftovers.join(","));
} catch (err) {
  fail(err);
} finally {
  await server?.stop();
  for (const dir of [work, allowedRoot, outsideRoot]) fs.rmSync(dir, { recursive: true, force: true });
}
finish();
