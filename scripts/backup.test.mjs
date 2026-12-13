// node --test scripts/backup.test.mjs   (or: cd web && npm test)
//
// backup.mjs / restore.mjs and the accounts gate's home (scripts/gate-backup.mjs):
// what a backup takes from ~/.trail-train, what it leaves behind and why, and
// that restore puts it back only when asked — the gate's data with --gate,
// invited people's tokens only with --oauth as well.
//
// Every run is a real child process with HOME, TRAIL_PROJECT_ROOT and
// TRAIL_GATE_HOME pointed into a temp directory, and --dest there too:
// nothing reads or writes the real home, checkout or backups folder.

import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ID = "a1b2c3d4e5f6";

async function tempWorld(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "trail-backup-")));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const w = { base, home: path.join(base, "home"), root: path.join(base, "root"), dest: path.join(base, "backups") };
  w.gate = path.join(w.home, ".trail-train");
  await fs.mkdir(path.join(w.root, "web", "public"), { recursive: true });
  await fs.mkdir(w.home, { recursive: true });
  return w;
}

async function put(file, text = "{}") {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

/** A gate home as the gate leaves it after one invited person has used it. */
async function seedGate(gate, checkout) {
  await put(path.join(gate, "gate.json"), '{"owner":"owner@example.com"}');
  await put(path.join(gate, "users.json"), `{"google-sub-1":{"id":"${ID}","email":"friend@example.com"}}`);
  await put(path.join(gate, "sessions.json"), '{"deadbeef":{"sub":"google-sub-1","expiresAt":9999999999999}}');
  await put(path.join(gate, "logs", `${ID}.log`), "vite output\n");
  const root = path.join(gate, "users", ID, "root");
  await put(path.join(root, "config", "profile.json"), '{"name":"Friend"}');
  await put(path.join(root, "web", "public", "strava.json"), '{"runs":[]}');
  await put(path.join(root, "races", "their-100", "race.json"), '{"name":"Their 100"}');
  await put(path.join(root, "races", "their-100", "crew.private.json"), '{"phone":"555"}');
  await put(path.join(root, "races", "their-100", "sources", "page.html"), "<html>");
  await put(path.join(root, "races", "their-100", "build", "crew.html"), "<html>");
  await put(path.join(root, "races", "their-100", ".refresh", "race.json"), "{}");
  await put(path.join(root, ".cache", "streams", "1.json"), "[]");
  await put(path.join(root, ".trail", "agent-usage.json"), '{"date":"2026-12-13","count":3}');
  // The code side of a root: symlinks into the checkout, never copied.
  await put(path.join(checkout, "scripts", "lib.mjs"), "// code");
  await fs.symlink(path.join(checkout, "scripts"), path.join(root, "scripts"), "dir");
  await put(path.join(gate, "users", ID, "secrets", ".config", "strava-mcp", "config.json"), '{"refreshToken":"r"}');
}

function run(w, script, args = [], extraEnv = {}) {
  const env = { ...process.env, HOME: w.home, TRAIL_PROJECT_ROOT: w.root, ...extraEnv };
  for (const k of ["NODE_TEST_CONTEXT", "TRAIL_SECRETS_HOME", "TRAIL_GATE_HOME"]) if (!(k in extraEnv)) delete env[k];
  return execFileAsync(process.execPath, [path.join(SCRIPTS_DIR, script), "--dest", w.dest, ...args], { env });
}

async function onlyBackup(w) {
  const dirs = await fs.readdir(w.dest);
  assert.equal(dirs.length, 1, `expected one backup, got ${dirs.join(", ")}`);
  return path.join(w.dest, dirs[0]);
}

async function exists(p) {
  try { await fs.lstat(p); return true; } catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

const mode = async (p) => (await fs.stat(p)).mode & 0o777;

test("a backup takes the gate's config, registry and each person's root and tokens — not sessions, logs, caches or code", async (t) => {
  const w = await tempWorld(t);
  await seedGate(w.gate, path.join(w.base, "checkout"));
  const { stdout } = await run(w, "backup.mjs");
  const b = await onlyBackup(w);
  const g = path.join(b, "gate");

  for (const rel of [
    "gate.json",
    "users.json",
    `users/${ID}/root/config/profile.json`,
    `users/${ID}/root/web/public/strava.json`,
    `users/${ID}/root/races/their-100/race.json`,
    `users/${ID}/root/races/their-100/crew.private.json`,
    `users/${ID}/secrets/.config/strava-mcp/config.json`,
  ]) {
    assert.ok(await exists(path.join(g, rel)), `${rel} should be in the backup`);
    assert.equal(await mode(path.join(g, rel)), 0o600, `${rel} should be written 0600`);
  }
  assert.equal(await fs.readFile(path.join(g, `users/${ID}/secrets/.config/strava-mcp/config.json`), "utf8"), '{"refreshToken":"r"}');

  for (const rel of [
    "sessions.json",
    "logs",
    `users/${ID}/root/scripts`,
    `users/${ID}/root/.cache`,
    `users/${ID}/root/.trail`,
    `users/${ID}/root/races/their-100/sources`,
    `users/${ID}/root/races/their-100/build`,
    `users/${ID}/root/races/their-100/.refresh`,
  ]) {
    assert.equal(await exists(path.join(g, rel)), false, `${rel} should not be in the backup`);
  }

  const manifest = JSON.parse(await fs.readFile(path.join(b, "manifest.json"), "utf8"));
  assert.equal(manifest.gate_home, w.gate);
  assert.ok(manifest.sources.includes(`gate/users/${ID}/secrets/.config/strava-mcp/config.json`));
  assert.equal(await mode(w.dest), 0o700);
  assert.match(stdout, /invited people's data/);
});

test("with no gate home the backup is what it always was", async (t) => {
  const w = await tempWorld(t);
  await put(path.join(w.root, "web", "public", "strava.json"), '{"runs":[]}');
  await run(w, "backup.mjs");
  const b = await onlyBackup(w);
  assert.ok(await exists(path.join(b, "snapshots", "strava.json")));
  assert.equal(await exists(path.join(b, "gate")), false);
});

test("TRAIL_GATE_HOME moves where the gate's data is backed up from", async (t) => {
  const w = await tempWorld(t);
  const elsewhere = path.join(w.base, "gate-elsewhere");
  await seedGate(elsewhere, path.join(w.base, "checkout"));
  await put(path.join(w.gate, "gate.json"), '{"not":"this one"}');
  await run(w, "backup.mjs", [], { TRAIL_GATE_HOME: elsewhere });
  const b = await onlyBackup(w);
  assert.equal(await fs.readFile(path.join(b, "gate", "gate.json"), "utf8"), '{"owner":"owner@example.com"}');
  assert.ok(await exists(path.join(b, "gate", "users", ID, "root", "config", "profile.json")));
});

test("restore leaves the gate home alone without --gate, and invited people's tokens without --oauth", async (t) => {
  const w = await tempWorld(t);
  await seedGate(w.gate, path.join(w.base, "checkout"));
  await run(w, "backup.mjs");
  // The Mac died: nothing of the gate home is left.
  await fs.rm(w.gate, { recursive: true, force: true });

  const plain = await run(w, "restore.mjs");
  assert.equal(await exists(w.gate), false, "a plain restore must not touch the gate home");
  assert.match(plain.stdout, /pass --gate/);

  const gated = await run(w, "restore.mjs", ["--gate"]);
  assert.equal(await fs.readFile(path.join(w.gate, "gate.json"), "utf8"), '{"owner":"owner@example.com"}');
  assert.ok(await exists(path.join(w.gate, "users.json")));
  assert.equal(await fs.readFile(path.join(w.gate, "users", ID, "root", "races", "their-100", "crew.private.json"), "utf8"), '{"phone":"555"}');
  assert.equal(await exists(path.join(w.gate, "users", ID, "secrets")), false, "tokens need --oauth too");
  assert.equal(await exists(path.join(w.gate, "sessions.json")), false);
  assert.match(gated.stdout, /anyone removed since is invited again/);
  assert.equal(await mode(w.gate), 0o700);
  assert.equal(await mode(path.join(w.gate, "users", ID)), 0o700);
  assert.equal(await mode(path.join(w.gate, "gate.json")), 0o600);

  await run(w, "restore.mjs", ["--gate", "--oauth"]);
  const token = path.join(w.gate, "users", ID, "secrets", ".config", "strava-mcp", "config.json");
  assert.equal(await fs.readFile(token, "utf8"), '{"refreshToken":"r"}');
  assert.equal(await mode(token), 0o600);
  assert.equal(await mode(path.join(w.gate, "users", ID, "secrets")), 0o700);
});

test("restore --oauth writes the owner's own token files 0600 too", async (t) => {
  const w = await tempWorld(t);
  await put(path.join(w.home, ".config", "oura", "config.json"), '{"clientSecret":"s"}');
  await run(w, "backup.mjs");
  await fs.rm(path.join(w.home, ".config"), { recursive: true, force: true });
  await run(w, "restore.mjs", ["--oauth"]);
  const file = path.join(w.home, ".config", "oura", "config.json");
  assert.equal(await fs.readFile(file, "utf8"), '{"clientSecret":"s"}');
  assert.equal(await mode(file), 0o600);
});
