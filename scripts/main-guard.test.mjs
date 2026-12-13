// node --test scripts/main-guard.test.mjs   (or: cd web && npm test)
//
// A friend's root reaches the scripts through a `scripts -> <checkout>/scripts`
// symlink (gate/roots.mjs), and the dev server starts them by that path. Node
// realpaths the main module but not process.argv[1], so a guard that compares
// the two by hand is false: main() never runs and the process exits 0 having
// done nothing — the resync then showed "running coach ✓" and "syncing climb
// streams ✓" for steps that never happened. scripts/lib.mjs isMainModule
// compares real paths; this pins it, and pins that no script rolls its own.
//
// Verifier: `node <friend root>/scripts/sync-streams.mjs` with no strava.json
// in that root — exit 1 and an ENOENT, not a silent exit 0.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));

async function friendLikeRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "trail-main-guard-"));
  await fs.symlink(SCRIPTS, path.join(root, "scripts"), "dir");
  await fs.writeFile(path.join(root, "fake-agent.json"), "{}");
  return root;
}

/** Run a script by its symlinked path, against the throwaway root. Nothing
    here can reach the network or a real `claude`: every case fails on a
    missing local file first, and TRAIL_FAKE_AGENT is set regardless. */
function runViaLink(root, script, args = []) {
  return spawnSync(process.execPath, [path.join(root, "scripts", script), ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TRAIL_PROJECT_ROOT: root,
      TRAIL_SECRETS_HOME: path.join(root, "secrets"),
      TRAIL_FAKE_AGENT: path.join(root, "fake-agent.json"),
    },
  });
}

test("guarded scripts started through a symlinked scripts/ dir really run", async () => {
  const root = await friendLikeRoot();
  try {
    const streams = runViaLink(root, "sync-streams.mjs");
    assert.equal(streams.status, 1, `sync-streams must run main() and fail on the missing strava.json\n${streams.stderr}`);
    assert.match(streams.stderr, /ENOENT[\s\S]*strava\.json/);

    const coach = runViaLink(root, "coach.mjs");
    assert.notEqual(coach.status, 0, `coach must run main() and fail on the empty root\n${coach.stdout}${coach.stderr}`);
    assert.match(coach.stdout, /computing facts from snapshots/);

    const build = runViaLink(root, "race-build.mjs");
    assert.equal(build.status, 2, "race-build without --race prints its usage");
    assert.match(build.stderr, /usage: node scripts\/race-build\.mjs/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("importing a guarded script still runs nothing", async () => {
  const r = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(path.join(SCRIPTS, "race-build.mjs"))}).then(() => console.log("imported"))`], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "imported");
});

test("no script compares process.argv[1] by hand — every main guard is isMainModule", async () => {
  const offenders = [];
  for (const f of await fs.readdir(SCRIPTS)) {
    if (!f.endsWith(".mjs") || f.endsWith(".test.mjs") || f === "lib.mjs") continue;
    const src = await fs.readFile(path.join(SCRIPTS, f), "utf8");
    if (/process\.argv\[1\]/.test(src)) offenders.push(f);
  }
  assert.deepEqual(offenders, []);
});

test("the resync spawns each step by its real path and fails a step that exits 0 having said nothing", async () => {
  const src = await fs.readFile(path.join(SCRIPTS, "..", "web", "vite.config.ts"), "utf8");
  assert.match(src, /script = fs\.realpathSync\(path\.join\(projectRoot, s\.script\)\)/);
  assert.match(src, /const silent = code === 0 && !saidAnything/);
  assert.match(src, /const ok = code === 0 && !silent/);
  assert.match(src, /realOrSelf\(path\.join\(projectRoot, 'scripts\/sync-google-cal\.mjs'\)\)/);
});
