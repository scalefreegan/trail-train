// node --test scripts/backend-token.test.mjs   (or: cd web && npm test)
//
// TRAIL_BACKEND_TOKEN: with it set, a backend — the real Vite dev server,
// started the way the gate starts it — answers only requests that carry it
// in x-trail-backend-token: every HTTP path (API, static, /@fs, /@vite,
// index.html, CORS preflights) and the HMR WebSocket upgrade. Without it set,
// nothing changes.
//
// Nothing real is involved: a temp root from gate/roots.mjs, temp HOME, fake
// sync, a temp dep cache, ephemeral ports.
//
// Verifier: start a backend with TRAIL_BACKEND_TOKEN=t; `curl -i
// http://127.0.0.1:<port>/` is 403, with `-H 'x-trail-backend-token: t'` 200.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureRoot } from "../gate/roots.mjs";
import { freePort, viteCommand } from "../gate/supervisor.mjs";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = crypto.randomBytes(24).toString("hex");
const HEADER = "x-trail-backend-token";

function request(port, method, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.setTimeout(60_000, () => req.destroy(new Error(`timeout: ${method} ${reqPath}`)));
    req.end();
  });
}

/** A raw WebSocket handshake: the status the server answers it with (101 = upgraded). */
function handshake(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port, path: reqPath,
      headers: {
        host: `127.0.0.1:${port}`, connection: "Upgrade", upgrade: "websocket",
        "sec-websocket-version": "13", "sec-websocket-key": crypto.randomBytes(16).toString("base64"),
        "sec-websocket-protocol": "vite-hmr", ...headers,
      },
    });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on("response", (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", (e) => (e.code === "ECONNRESET" ? resolve("reset") : reject(e)));
    req.setTimeout(15_000, () => req.destroy(new Error("handshake timeout")));
    req.end();
  });
}

/** A real WebSocket client (Node's own): "open", or "refused" if it never opens. */
function wsClient(port, wsToken, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${wsToken}`, { protocols: ["vite-hmr"], headers });
    const t = setTimeout(() => { ws.close(); resolve("timeout"); }, 15_000);
    ws.onopen = () => { clearTimeout(t); ws.close(); resolve("open"); };
    ws.onerror = () => { clearTimeout(t); resolve("refused"); };
  });
}

async function startVite(env, port) {
  const cmd = viteCommand(CHECKOUT)({ port });
  const proc = spawn(cmd.command, cmd.args, { cwd: cmd.cwd, env: { ...env, TRAIL_PORT: String(port) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout.on("data", (d) => { log += d; });
  proc.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`vite exited ${proc.exitCode}:\n${log}`);
    try {
      // any HTTP answer at all means it is listening (403 included)
      await request(port, "GET", "/__trail_probe");
      break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`vite never answered:\n${log}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  return { port, stop: () => { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ } } };
}

let tmp, root, guarded, open;

test.before(async () => {
  tmp = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), "trail-backend-token-")));
  ({ root } = await ensureRoot({ home: path.join(tmp, "gate-home"), id: "abcdef012345", checkout: CHECKOUT }));
  await fs.writeFile(path.join(root, "web", "public", "strava.json"), JSON.stringify({ mine: true }));
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(tmp, "home"),
    TMPDIR: os.tmpdir(),
    TRAIL_PROJECT_ROOT: root,
    TRAIL_GATED: "1",
    TRAIL_FAKE_SYNC: "1",
    // never the checkout's own node_modules/.vite
    TRAIL_VITE_CACHE_DIR: path.join(tmp, "vite-cache"),
  };
  const [a, b] = [await freePort(), await freePort()];
  [guarded, open] = await Promise.all([startVite({ ...env, TRAIL_BACKEND_TOKEN: TOKEN }, a), startVite(env, b)]);
});

test.after(async () => {
  guarded?.stop();
  open?.stop();
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

const PATHS = ["/", "/index.html", "/strava.json", "/api/settings", "/@vite/client", "/src/main.tsx", "/@fs" + path.join(CHECKOUT, "web", "index.html"), "/__open-in-editor?file=x"];

test("with TRAIL_BACKEND_TOKEN set, a request without it, or with a wrong one, is 403 — every path, every method", async () => {
  const wrong = { [HEADER]: crypto.randomBytes(24).toString("hex") };
  const short = { [HEADER]: TOKEN.slice(0, 8) };
  const longer = { [HEADER]: `${TOKEN}0` };
  for (const p of PATHS) {
    for (const headers of [{}, wrong, short, longer]) {
      const r = await request(guarded.port, "GET", p, headers);
      assert.equal(r.status, 403, `${p} ${JSON.stringify(Object.keys(headers))}`);
      assert.equal(r.body, "forbidden");
    }
  }
  const preflight = await request(guarded.port, "OPTIONS", "/api/settings", { origin: "http://127.0.0.1", "access-control-request-method": "POST" });
  assert.equal(preflight.status, 403, "a CORS preflight, answered by Vite ahead of any plugin middleware, is refused too");
  const post = await request(guarded.port, "POST", "/api/refresh");
  assert.equal(post.status, 403);
});

test("with the right token, the backend serves as usual", async () => {
  const ok = { [HEADER]: TOKEN };
  for (const p of ["/", "/strava.json", "/@vite/client", "/src/main.tsx", "/api/settings"]) {
    const r = await request(guarded.port, "GET", p, { ...ok, accept: p === "/" ? "text/html" : "*/*" });
    assert.equal(r.status, 200, `${p}: ${r.body.slice(0, 200)}`);
  }
  const own = await request(guarded.port, "GET", "/strava.json", ok);
  assert.deepEqual(JSON.parse(own.body), { mine: true });
});

test("the HMR WebSocket upgrade needs the token too", async () => {
  const client = await request(guarded.port, "GET", "/@vite/client", { [HEADER]: TOKEN });
  const wsToken = client.body.match(/const wsToken = "([^"]+)"/)?.[1];
  assert.ok(wsToken, "Vite's client names its socket token");
  const wsPath = `/?token=${wsToken}`;

  assert.equal(await handshake(guarded.port, wsPath), 403, "no header: 403, never upgraded");
  assert.equal(await handshake(guarded.port, wsPath, { [HEADER]: "nope" }), 403, "wrong header: 403");
  assert.equal(await handshake(guarded.port, wsPath, { [HEADER]: TOKEN }), 101, "right header: upgraded");

  assert.equal(await wsClient(guarded.port, wsToken, {}), "refused");
  assert.equal(await wsClient(guarded.port, wsToken, { [HEADER]: "nope" }), "refused");
  assert.equal(await wsClient(guarded.port, wsToken, { [HEADER]: TOKEN }), "open");
});

test("without TRAIL_BACKEND_TOKEN, nothing changes: no header needed for HTTP or the socket", async () => {
  for (const p of ["/", "/strava.json", "/@vite/client"]) {
    const r = await request(open.port, "GET", p, { accept: p === "/" ? "text/html" : "*/*" });
    assert.equal(r.status, 200, p);
  }
  const client = await request(open.port, "GET", "/@vite/client");
  const wsToken = client.body.match(/const wsToken = "([^"]+)"/)?.[1];
  assert.equal(await handshake(open.port, `/?token=${wsToken}`), 101);
  assert.equal(await wsClient(open.port, wsToken, {}), "open");
});
