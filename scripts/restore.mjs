#!/usr/bin/env node
// Restores a previously-saved backup into the working tree.
// By default picks the most recent backup in ~/Documents/trail-train-backups/.
//
// Usage:
//   node scripts/restore.mjs                       # latest backup
//   node scripts/restore.mjs --from 2026-05-27-1430
//   node scripts/restore.mjs --list                # show backups, exit
//   node scripts/restore.mjs --oauth               # also restore OAuth tokens
//   node scripts/restore.mjs --gate                # also restore the accounts gate's home
//   node scripts/restore.mjs --gate --oauth        # …and invited people's tokens
//
// By default OAuth tokens are NOT restored — they're sensitive and you
// usually don't want to overwrite what's currently active. Pass --oauth
// to opt in.
//
// Nor is the accounts gate's home (~/.trail-train, TRAIL_GATE_HOME) without
// --gate: restoring your own snapshot must not roll every invited person's
// data back with it, and gate.json comes back as it was — anyone removed
// since is invited again. Quit Trail Train (stop the gate) first: it keeps
// users.json in memory and would write over the restored one. Their tokens
// come back only with --oauth as well, like yours.

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { backupHasGate, gateHome, gateMapping } from "./gate-backup.mjs";
import { arg, projectRoot } from "./lib.mjs";

const ROOT = projectRoot();
const DEST_ROOT = arg("dest", path.join(os.homedir(), "Documents", "trail-train-backups"));
const FROM = arg("from", null);
const LIST = !!arg("list", false);
const INCLUDE_OAUTH = !!arg("oauth", false);
const INCLUDE_GATE = !!arg("gate", false);

async function listBackups() {
  const entries = await fs.readdir(DEST_ROOT, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
}

// `secret`: a token file or another person's data — any folder it creates
// is 0700 and a new file 0600, as backup.mjs wrote them, rather than the
// umask's world-readable defaults.
async function copyIfExists(from, to, { secret = false } = {}) {
  try {
    const buf = await fs.readFile(from);
    await fs.mkdir(path.dirname(to), { recursive: true, ...(secret ? { mode: 0o700 } : {}) });
    await fs.writeFile(to, buf, secret ? { mode: 0o600 } : {});
    return buf.length;
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Race-folder files present in this backup, mapped back to races/<slug>/.
 * Read from the backup rather than from the working tree: restoring must be
 * able to recreate a race folder that is not there any more.
 * @returns {Promise<{from: string, to: string}[]>}
 */
async function raceMapping(src) {
  const out = [];
  const slugs = await fs.readdir(path.join(src, "races"), { withFileTypes: true }).catch(() => []);
  for (const ent of slugs) {
    if (!ent.isDirectory()) continue;
    const names = await fs.readdir(path.join(src, "races", ent.name)).catch(() => []);
    for (const name of names) {
      out.push({ from: `races/${ent.name}/${name}`, to: path.join(ROOT, "races", ent.name, name) });
    }
  }
  return out;
}

async function main() {
  const backups = await listBackups();
  if (LIST) {
    if (backups.length === 0) {
      console.log(`(no backups at ${DEST_ROOT})`);
    } else {
      console.log(`backups in ${DEST_ROOT}:`);
      for (const b of backups) console.log(`  ${b}`);
    }
    return;
  }
  if (backups.length === 0) {
    console.error(`✗ no backups at ${DEST_ROOT}. Run scripts/backup.mjs first.`);
    process.exit(2);
  }

  const which = FROM || backups[0];
  const src = path.join(DEST_ROOT, which);
  try { await fs.access(src); }
  catch { console.error(`✗ ${src} not found. Available: ${backups.join(", ")}`); process.exit(2); }

  console.log(`• restoring from ${src}`);
  const mapping = [
    { from: "snapshots/strava.json",    to: path.join(ROOT, "web/public/strava.json") },
    { from: "snapshots/cross-train.json", to: path.join(ROOT, "web/public/cross-train.json") },
    { from: "snapshots/oura.json",      to: path.join(ROOT, "web/public/oura.json") },
    { from: "snapshots/coach.json",     to: path.join(ROOT, "web/public/coach.json") },
    { from: "snapshots/state.json",     to: path.join(ROOT, "web/public/state.json") },
    { from: "snapshots/google-cal.json", to: path.join(ROOT, "web/public/google-cal.json") },
    { from: "config/profile.json",      to: path.join(ROOT, "config/profile.json") },
    { from: "config/active-race.json",  to: path.join(ROOT, "config/active-race.json") },
    { from: "config/goals.json",        to: path.join(ROOT, "config/goals.json") },
    { from: "config/generic-plan.json", to: path.join(ROOT, "config/generic-plan.json") },
    // races/<slug>/{plan,result,*.private}.json — whatever the backup holds,
    // since the set of races differs between backups.
    ...(await raceMapping(src)),
  ];
  if (INCLUDE_OAUTH) {
    // os.homedir(), not lib.mjs secretsHome(), on purpose: an owner-only tool that restores the owner's own machine-level tokens.
    mapping.push(
      { from: "oauth/strava-mcp.config.json", to: path.join(os.homedir(), ".config/strava-mcp/config.json"), secret: true },
      { from: "oauth/oura.config.json",       to: path.join(os.homedir(), ".config/oura/config.json"),       secret: true },
      { from: "oauth/google.tokens.json",     to: path.join(os.homedir(), ".config/google/tokens.json"),     secret: true },
      { from: "oauth/google.config.json",     to: path.join(os.homedir(), ".config/google/config.json"),     secret: true },
    );
  }
  const hasGate = await backupHasGate(src);
  const gateJson = INCLUDE_GATE ? path.join(gateHome(), "gate.json") : null;
  if (INCLUDE_GATE) {
    console.log(`  (accounts gate data goes to ${gateHome()} — quit Trail Train first, or the running gate writes over users.json)`);
    mapping.push(...(await gateMapping(src, gateHome(), { secrets: INCLUDE_OAUTH })));
  }

  let restored = 0, gateJsonBack = false;
  for (const m of mapping) {
    const size = await copyIfExists(path.join(src, m.from), m.to, { secret: !!m.secret });
    if (size != null) {
      restored += 1;
      if (m.to === gateJson) gateJsonBack = true;
      console.log(`  ✓ ${m.from.padEnd(36)} → ${path.relative(ROOT, m.to) || m.to}`);
    } else {
      console.log(`  · ${m.from.padEnd(36)} not in this backup, skipped`);
    }
  }
  console.log(`\n✓ restored ${restored} files from ${which}`);
  if (!INCLUDE_OAUTH) {
    console.log(`  OAuth tokens not restored (pass --oauth to include them).`);
  }
  if (hasGate && !INCLUDE_GATE) {
    console.log(`  Accounts gate data not restored (pass --gate to include it, --gate --oauth for invited people's tokens).`);
  }
  if (gateJsonBack) {
    console.log(`  gate.json is back as it was at ${which}: check its "users" — anyone removed since is invited again.`);
  }
}

main().catch((e) => { console.error("✗", e.message || e); process.exit(1); });
