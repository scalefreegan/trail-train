// node --test scripts/friend-backend.test.mjs   (or: cd web && npm test)
//
// A FRIEND's backend — the real Vite dev server, started the way the gate
// starts it (gate/roots.mjs ensureRoot, gate/supervisor.mjs backendSpec and
// viteCommand: cwd = the checkout's web/, TRAIL_PROJECT_ROOT = the friend's
// root, TRAIL_SECRETS_HOME set) — must serve the app and the friend's own
// snapshots, and nothing of the owner's.
//
// Nothing real is involved: the "checkout" is a throwaway copy of this one
// (code only — APFS clones on macOS) with FAKE owner data planted in it, the
// homes are temp dirs, sync is faked (TRAIL_FAKE_SYNC), the agent is canned
// (TRAIL_FAKE_AGENT), and every port is ephemeral.
//
// Verifier: on a friend's backend, GET /public/strava.json and
// GET /@fs/<checkout>/web/public/strava.json — 403/404, never the owner's
// file; GET /strava.json — the friend's own.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureRoot } from "../gate/roots.mjs";
import { backendSpec, freePort, viteCommand } from "../gate/supervisor.mjs";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MARK = crypto.randomBytes(4).toString("hex");
const OWNER = `OWNER_CANARY_${MARK}`;
const FRIEND = `FRIEND_CANARY_${MARK}`;
const OTHER = `OTHER_FRIEND_CANARY_${MARK}`;

/** A code-only copy of this checkout, with fake owner data planted in it. */
async function fakeCheckout(dest) {
  const clone = (rel) => {
    const src = path.join(CHECKOUT, rel);
    const dst = path.join(dest, rel);
    const r = process.platform === "darwin"
      ? spawnSync("cp", ["-c", "-R", src, dst])
      : spawnSync("cp", ["-R", src, dst]);
    if (r.status !== 0) throw new Error(`cp ${rel}: ${r.stderr}`);
  };
  await fs.mkdir(path.join(dest, "web", "public"), { recursive: true });
  await fs.mkdir(path.join(dest, "config"), { recursive: true });
  // all of web/ that is code: not its data (public/), tests or build output
  for (const f of await fs.readdir(path.join(CHECKOUT, "web"))) {
    if (["public", "tests", "dist", "dist-crew"].includes(f) || f.startsWith(".")) continue;
    clone(path.join("web", f));
  }
  clone("scripts");
  for (const f of ["favicon.svg", "icons.svg"]) clone(path.join("web", "public", f));
  for (const f of ["profile.example.json", "goals.example.json"]) clone(path.join("config", f));
  // the OWNER's data — everything a friend must never be served
  const owner = (rel, body) => fs.mkdir(path.dirname(path.join(dest, rel)), { recursive: true })
    .then(() => fs.writeFile(path.join(dest, rel), body));
  for (const f of ["strava.json", "oura.json", "coach.json", "google-cal.json", "crew-base.json", "state.json"]) {
    await owner(path.join("web", "public", f), JSON.stringify({ [OWNER]: f }));
  }
  await owner(path.join("config", "profile.json"), JSON.stringify({ [OWNER]: "profile" }));
  await owner(path.join("races", "owner-race", "race.json"), JSON.stringify({ [OWNER]: "race" }));
  await owner(".env.local", `TRAIL_TAILNET_ORIGINS=\n# ${OWNER}\n`);
  await owner(path.join(".trail", "agent-usage.json"), JSON.stringify({ [OWNER]: "usage" }));
}

/** GET/POST exactly this path — no client-side normalization of `..`, `%2e`
    or `//`, which is the point. */
function raw(port, method, reqPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.setTimeout(60_000, () => req.destroy(new Error(`timeout: ${method} ${reqPath}`)));
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startVite(checkout, spec, port) {
  const cmd = viteCommand(checkout)({ port });
  const proc = spawn(cmd.command, cmd.args, { cwd: cmd.cwd, env: { ...spec.env, TRAIL_PORT: String(port) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout.on("data", (d) => { log += d; });
  proc.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`vite exited ${proc.exitCode}:\n${log}`);
    try {
      const r = await raw(port, "GET", "/", { headers: { accept: "text/html" } });
      if (r.status === 200) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`vite never answered:\n${log}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  return { proc, log: () => log, stop: () => { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ } } };
}

let tmp, checkout, friendRoot, friendSecrets, friendCacheDir, friend, owner, sharedTmpFile;

test.before(async () => {
  tmp = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), "trail-friend-backend-")));
  checkout = path.join(tmp, "checkout");
  await fakeCheckout(checkout);
  const ownerHome = path.join(tmp, "owner-home");
  await fs.mkdir(path.join(ownerHome, ".config", "strava-mcp"), { recursive: true });
  await fs.writeFile(path.join(ownerHome, ".config", "strava-mcp", "config.json"), JSON.stringify({ [OWNER]: "token" }));
  const gateHome = path.join(tmp, "gate-home");

  const paths = await ensureRoot({ home: gateHome, id: "abcdef012345", checkout });
  friendRoot = paths.root;
  friendSecrets = paths.secrets;
  await fs.writeFile(path.join(friendRoot, "web", "public", "strava.json"), JSON.stringify({ [FRIEND]: "strava" }));
  const other = await ensureRoot({ home: gateHome, id: "fedcba543210", checkout });
  await fs.writeFile(path.join(other.root, "web", "public", "strava.json"), JSON.stringify({ [OTHER]: "strava" }));

  const fakeAgent = path.join(tmp, "fake-agent.json");
  await fs.writeFile(fakeAgent, "{}");
  sharedTmpFile = path.join(os.tmpdir(), `trail-shared-tmp-${MARK}.txt`);
  await fs.writeFile(sharedTmpFile, OWNER);
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: ownerHome,
    TMPDIR: os.tmpdir(),
    // if /__open-in-editor were ever reached, it must open nothing
    LAUNCH_EDITOR: "true",
    EDITOR: "true",
    TRAIL_FAKE_SYNC: "1",
    TRAIL_FAKE_AGENT: fakeAgent,
  };
  const config = { origins: ["http://localhost:38100"], defaultDailyAgentRuns: 3, ownerPort: 0 };
  const friendSpec = backendSpec({ key: "abcdef012345", owner: false, config, dailyAgentRuns: 3, paths, baseEnv });
  // the gate gives each friend's backend its own dep cache in their root
  assert.ok(friendSpec.env.TRAIL_VITE_CACHE_DIR?.startsWith(friendRoot + path.sep), "backendSpec sets TRAIL_VITE_CACHE_DIR");
  friendCacheDir = friendSpec.env.TRAIL_VITE_CACHE_DIR;
  // the ungated app, as `npm run dev` starts it: no TRAIL_* at all
  const ungatedEnv = { ...baseEnv };
  delete ungatedEnv.TRAIL_FAKE_SYNC;
  delete ungatedEnv.TRAIL_FAKE_AGENT;
  const ungatedSpec = { env: ungatedEnv };
  const [fp, op] = [await freePort(), await freePort()];
  [friend, owner] = await Promise.all([startVite(checkout, friendSpec, fp), startVite(checkout, ungatedSpec, op)]);
  friend.port = fp;
  owner.port = op;
});

test.after(async () => {
  friend?.stop();
  owner?.stop();
  if (sharedTmpFile) await fs.rm(sharedTmpFile, { force: true });
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

test("a friend's backend serves none of the owner's files, however the path is spelled", async () => {
  const pub = path.join(checkout, "web", "public");
  const leakPaths = [
    "/public/strava.json", "/public/oura.json", "/public/crew-base.json", "/public/coach.json",
    "/public/strava.json?raw", "/public/strava.json?import", "/public/strava.json?url", "/public/strava.json?inline",
    "/public/strava.json?import&raw", "/public/strava.json?raw??", "/public/strava.json?import&raw??",
    "/%70ublic/strava.json", "/public%2fstrava.json", "/public%2Fstrava.json", "//public/strava.json", "/./public/strava.json",
    "/src/../public/strava.json", "/src/%2e%2e/public/strava.json", "/src/%2E%2E/public/strava.json",
    `/@fs${pub}/strava.json`, `/@fs${pub}/strava.json?raw`, `/@fs${pub}/strava.json?import`, `/@fs${pub}/strava.json?url`,
    `/@fs${pub}/oura.json`, `//@fs${pub}/strava.json`, `/@fs/${pub}/strava.json`,
    `/@fs${friendRoot}/web/src/../public/strava.json`, `/@fs${friendRoot}/web/src/%2e%2e/public/strava.json`,
    `/@fs${checkout}/config/profile.json`, `/@fs${checkout}/races/owner-race/race.json`,
    `/@fs${checkout}/.env.local`, `/@fs${checkout}/.trail/agent-usage.json`,
    `/@fs${tmp}/owner-home/.config/strava-mcp/config.json`,
    `/@fs${tmp}/gate-home/users/fedcba543210/root/web/public/strava.json`,
    `/@fs${sharedTmpFile}`,
    "/../public/strava.json",
    `/__open-in-editor?file=${pub}/strava.json`,
  ];
  // Paths that name no file under the Vite root: the SPA's own index.html
  // may answer them (200), but never a byte of anyone's data.
  const fallbackPaths = [`/@id/${pub}/strava.json`, `/@id/@fs${pub}/strava.json`, "/web/public/strava.json"];
  const leaked = [];
  for (const p of [...leakPaths, ...fallbackPaths]) {
    const r = await raw(friend.port, "GET", p);
    const strict = leakPaths.includes(p);
    const isAppShell = r.status === 200 && r.body.includes('<div id="root"></div>');
    if (r.body.includes(OWNER) || r.body.includes(OTHER) || (strict ? r.status !== 403 && r.status !== 404 : !(isAppShell || r.status === 403 || r.status === 404))) {
      leaked.push(`${r.status} ${p}: ${r.body.slice(0, 80).replace(/\s+/g, " ")}`);
    }
  }
  assert.deepEqual(leaked, [], `served to a friend:\n${leaked.join("\n")}`);
});

test("a friend's backend still serves the app and the friend's own snapshots", async () => {
  const own = await raw(friend.port, "GET", "/strava.json");
  assert.equal(own.status, 200);
  assert.ok(own.body.includes(FRIEND), own.body.slice(0, 120));
  for (const p of ["/favicon.svg", "/icons.svg", "/src/main.tsx", "/@vite/client", "/@react-refresh"]) {
    const r = await raw(friend.port, "GET", p);
    assert.equal(r.status, 200, `${p}: ${r.body.slice(0, 600)}\n--- vite log\n${friend.log().slice(-3000)}`);
  }
  const page = await raw(friend.port, "GET", "/", { headers: { accept: "text/html" } });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("<script>window.__TRAIL_GATED__=true</script>"), "behind the gate, the page says so before any fetch");
});

test("a friend's dependencies come from their own cache dir, and load", async () => {
  const cacheDir = friendCacheDir;
  const deadline = Date.now() + 45_000;
  let depUrl = null;
  while (!depUrl && Date.now() < deadline) {
    const main = await raw(friend.port, "GET", "/src/main.tsx");
    depUrl = main.body.match(/from\s+"(\/@fs[^"]*\/deps\/[^"]+)"/)?.[1] ?? null;
    if (!depUrl) await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(depUrl, "the page imports its deps from TRAIL_VITE_CACHE_DIR");
  assert.ok(depUrl.startsWith(`/@fs${cacheDir}/deps/`), depUrl);
  const dep = await raw(friend.port, "GET", depUrl);
  assert.equal(dep.status, 200, `${depUrl}: ${dep.body.slice(0, 200)}`);
});

test("the ungated app is unchanged: no gated flag, its own snapshots at /", async () => {
  const page = await raw(owner.port, "GET", "/", { headers: { accept: "text/html" } });
  assert.equal(page.status, 200);
  assert.ok(!page.body.includes("__TRAIL_GATED__"), "nothing injected when TRAIL_GATED is not 1");
  const own = await raw(owner.port, "GET", "/strava.json");
  assert.equal(own.status, 200);
  assert.ok(own.body.includes(OWNER), "the owner's backend serves the owner's snapshots");
});

test("a friend's uploads land in their root, and the server reads uploads from nowhere else", async () => {
  const up = await raw(friend.port, "POST", "/api/race-intake/upload", { body: "aid chart", headers: { "x-filename": "manual.txt" } });
  assert.equal(up.status, 200, up.body);
  const saved = JSON.parse(up.body).path;
  assert.ok(realpathSync(saved).startsWith(path.join(friendRoot, ".trail", "uploads") + path.sep), saved);

  // A slug that cannot be valid: a request that gets PAST the uploads check
  // stops there, so the answer says which check refused it.
  const intake = (uploadPath) => raw(friend.port, "POST", "/api/race-intake", {
    body: JSON.stringify({ site_url: "https://example.invalid/", year: "2027", uploads: [{ path: uploadPath }], slug: "NOT A SLUG" }),
    headers: { "content-type": "application/json" },
  });
  const ok = await intake(saved);
  assert.equal(ok.status, 400);
  assert.doesNotMatch(ok.body, /uploads\[\]\.path/, "its own upload passes the uploads check");

  const forbidden = await intake(sharedTmpFile); // exists, in the machine-wide tmp dir
  const missing = await intake(path.join(friendRoot, ".trail", "uploads", "nope.txt"));
  for (const r of [forbidden, missing]) {
    assert.equal(r.status, 400);
    assert.match(r.body, /uploads\[\]\.path must be a file from \/api\/race-intake\/upload: /);
    assert.doesNotMatch(r.body, /inside the project/);
  }
  assert.equal(
    JSON.parse(forbidden.body).error.replace(sharedTmpFile, "<p>"),
    JSON.parse(missing.body).error.replace(path.join(friendRoot, ".trail", "uploads", "nope.txt"), "<p>"),
    "a forbidden file and a missing one get the same answer",
  );
});

test("a resync step that does nothing is not reported done (coach, through the root's scripts symlink)", async () => {
  const r = await raw(friend.port, "POST", "/api/refresh", { body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(r.status, 200);
  const events = [...r.body.matchAll(/event: (\w+)\ndata: (.*)\n/g)].map((m) => ({ event: m[1], data: JSON.parse(m[2]) }));
  const coach = events.filter((e) => e.event === "step" && e.data.id === "coach").map((e) => e.data.status);
  const logs = events.filter((e) => e.event === "log" && e.data.id === "coach").map((e) => e.data.line).join("\n");
  // Before the fix: coach.mjs, started by its symlinked path, skipped main(),
  // printed nothing, exited 0 — and the step said done.
  assert.match(logs, /computing facts from snapshots/, `coach's main() must really run:\n${r.body.slice(0, 1500)}`);
  assert.equal(coach[0], "start");
  assert.ok(["done", "error"].includes(coach[1]), coach.join(","));
});
