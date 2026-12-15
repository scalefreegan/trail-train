// node --test scripts/backend-token-gate.test.mjs   (or: cd web && npm test)
//
// The other half of backend-token.test.mjs: with the gate's REAL app, proxy
// and supervisor in front of a REAL Vite backend that demands its token, a
// signed-in friend's requests and HMR socket still work, and going around the
// gate to the backend's port does not.
//
// Nothing real is involved: temp gate home, temp HOME, Google stood in for by
// a local key set, fake sync, ephemeral ports.
//
// Verifier: GET through the gate with a session is 200; the same GET straight
// to the backend's port is 403.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// The gate's own dependencies (jose) live in gate/node_modules.
let gate;
try {
  gate = {
    ...(await import("../gate/app.mjs")),
    ...(await import("../gate/config.mjs")),
    ...(await import("../gate/connect.mjs")),
    ...(await import("../gate/google.mjs")),
    ...(await import("../gate/harness.mjs")),
    ...(await import("../gate/store.mjs")),
    ...(await import("../gate/supervisor.mjs")),
    ...(await import("../gate/testkit.mjs")),
  };
} catch (e) {
  if (e.code !== "ERR_MODULE_NOT_FOUND") throw e;
}

test("a friend's requests and HMR socket pass through the real gate to a backend that demands its token", { skip: gate ? false : "run `npm ci` in gate/ first", timeout: 180_000 }, async (t) => {
  const { CHECKOUT, FRIEND, createGate, createSupervisor, viteCommand, watchConfig, createConnector, makeVerifier, openStore, googleStandIn, writeGateJson, request, cookieValue, pageNonce, nonceCookieHeader } = gate;
  const tmp = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), "trail-token-gate-")));
  // backendSpec inherits this process's environment (node --test runs each
  // file in its own process): no real HOME, no real syncs.
  process.env.HOME = path.join(tmp, "home");
  process.env.TRAIL_FAKE_SYNC = "1";
  delete process.env.TRAIL_BACKEND_TOKEN;

  const home = path.join(tmp, "gate-home");
  await fs.mkdir(home, { recursive: true });
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const origin = `http://localhost:${port}`;
  const config = watchConfig(writeGateJson(home, { origins: [origin] }), { log: () => {} });
  const store = await openStore(home);
  const google = await googleStandIn();
  const supervisor = createSupervisor({ logsDir: path.join(home, "logs"), command: viteCommand(CHECKOUT), log: () => {} });
  const app = createGate({
    config, store, supervisor, home, checkout: CHECKOUT, verify: makeVerifier(google.keys),
    bootWaitMs: { navigation: 90_000, other: 90_000 }, log: () => {},
    connector: createConnector({ ownerHome: path.join(tmp, "owner-home"), env: {}, log: () => {} }),
  });
  server.on("request", app.request);
  server.on("upgrade", app.upgrade);
  t.after(async () => {
    await supervisor.stopAll();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await app.idle();
    await store.flush();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const host = `localhost:${port}`;
  const login = await request(port, { path: "/__gate/login", headers: { host } });
  const nonce = pageNonce(login.headers["set-cookie"]);
  const credential = await google.token({ nonce, email: FRIEND, sub: "friend-sub" });
  const signedIn = await request(port, { method: "POST", path: "/__gate/google", headers: { host, origin, "content-type": "application/json", cookie: nonceCookieHeader(nonce) }, body: { credential } });
  const cookie = `tt_session=${cookieValue(signedIn.headers["set-cookie"], "tt_session")}`;

  for (const p of ["/", "/api/settings", "/@vite/client", "/src/main.tsx"]) {
    const r = await request(port, { path: p, headers: { host, cookie, accept: p === "/" ? "text/html" : "*/*" } });
    assert.equal(r.status, 200, `${p} through the gate: ${r.text.slice(0, 200)}`);
  }

  const [key] = supervisor.keys();
  const backend = supervisor.get(key);
  assert.ok(backend.token, "the supervisor gave this spawn a token");
  const around = await request(backend.port, { path: "/", headers: { host: `127.0.0.1:${backend.port}` } });
  assert.equal(around.status, 403, "straight to the backend's port, without the gate");

  const client = await request(port, { path: "/@vite/client", headers: { host, cookie } });
  const wsToken = client.text.match(/const wsToken = "([^"]+)"/)?.[1];
  const connect = (url, headers) => new Promise((resolve) => {
    const ws = new WebSocket(url, { protocols: ["vite-hmr"], headers });
    const timer = setTimeout(() => { ws.close(); resolve("timeout"); }, 15_000);
    ws.onopen = () => { clearTimeout(timer); ws.close(); resolve("open"); };
    ws.onerror = () => { clearTimeout(timer); resolve("refused"); };
  });
  assert.equal(await connect(`ws://localhost:${port}/?token=${wsToken}`, { cookie, origin }), "open", "HMR socket through the gate");
  assert.equal(await connect(`ws://127.0.0.1:${backend.port}/?token=${wsToken}`, {}), "refused", "HMR socket around the gate");
});
