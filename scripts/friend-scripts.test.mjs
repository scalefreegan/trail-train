// node --test scripts/friend-scripts.test.mjs   (or: cd web && npm test)
//
// What the scripts do differently on a FRIEND's backend (TRAIL_SECRETS_HOME
// set — web/backend-env.ts isFriendBackend), each beside what the owner keeps:
//
//   - crew export: a friend's root has no build tooling. TRAIL_CREW_SHELL (the
//     gate passes it) is honored; without it the export is a clear
//     `shell_unavailable`, not a vite build that dies on a missing module.
//     Verifier: unset TRAIL_CREW_SHELL on a friend backend, click crew export
//     → "not available on this account right now — ask the owner …".
//   - weather cache: per person, under secretsHome(), written atomically.
//     Verifier: resync as a friend → <secrets>/.cache/trail-train/weather.json
//     appears; the owner's ~/.cache one is untouched.
//   - token-store errors name settings → connections, not a terminal command
//     or a path under the owner's home.
//
// Each case runs in a child process: these modules read the environment, and
// weather.mjs keeps its cache in module state.

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));

function runModule(code, env) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    timeout: 30_000,
    env: { PATH: process.env.PATH, ...env },
  });
  if (r.status !== 0) throw new Error(`child failed (${r.status}):\n${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

const imp = (f) => JSON.stringify(path.join(SCRIPTS, f));

test("crew export on a friend's root: TRAIL_CREW_SHELL is used, and no shell is a clear error", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "trail-crew-friend-"));
  try {
    const root = path.join(tmp, "root");
    await fs.mkdir(path.join(root, "web"), { recursive: true });
    const shell = path.join(tmp, "crew.html");
    await fs.writeFile(shell, "<html></html>");
    const probe = `
      import { ensureShell } from ${imp("crew-export.mjs")};
      const out = {};
      try { out.path = await ensureShell(${JSON.stringify(root)}); } catch (e) { out.code = e.code; out.message = e.message; }
      console.log(JSON.stringify(out));`;
    const friend = { HOME: tmp, TRAIL_SECRETS_HOME: path.join(tmp, "secrets") };

    assert.deepEqual(runModule(probe, { ...friend, TRAIL_CREW_SHELL: shell }), { path: shell });

    const none = runModule(probe, friend);
    assert.equal(none.code, "shell_unavailable");
    assert.match(none.message, /not available on this account right now — ask the owner of this trail-train/);
    assert.ok(!none.message.includes(tmp), "no paths under the owner's home in a friend's message");

    const gone = runModule(probe, { ...friend, TRAIL_CREW_SHELL: path.join(tmp, "missing.html") });
    assert.equal(gone.code, "shell_unavailable", "a set-but-missing shell is the same clear error, never a build");

    const owner = runModule(probe, { HOME: tmp });
    assert.equal(owner.code, "shell_unavailable");
    assert.match(owner.message, /has no node_modules — run `npm ci` in web\//, "the owner gets the CLI fix");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("the weather cache is per person and written atomically; the owner's stays where it was", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "trail-weather-"));
  try {
    const home = path.join(tmp, "home");
    const secrets = path.join(tmp, "secrets");
    // one cached entry, so the lookup below needs no network
    // (the key's last part is the window in ms/60, as weather.mjs computes it)
    const key = "37.90|-107.80|2026-07-01_2026-07-01_60000";
    const cached = { temp_min_c: 10, temp_max_c: 20, temp_avg_c: 15, apparent_avg_c: 15, humidity_avg: 40, source: "cache" };
    const probe = `
      globalThis.fetch = () => { throw new Error("no network in this test — the cache key missed"); };
      const { cachePath, fetchWeather, flushWeatherCache } = await import(${imp("weather.mjs")});
      const w = await fetchWeather({ lat: 37.9, lng: -107.8, startIso: "2026-07-01T12:00:00Z", durationS: 3600 });
      await flushWeatherCache();
      console.log(JSON.stringify({ path: cachePath(), w }));`;
    for (const base of [path.join(home, ".cache", "trail-train"), path.join(secrets, ".cache", "trail-train")]) {
      await fs.mkdir(base, { recursive: true });
      await fs.writeFile(path.join(base, "weather.json"), JSON.stringify({ [key]: cached }));
    }

    const friend = runModule(probe, { HOME: home, TRAIL_SECRETS_HOME: secrets });
    assert.equal(friend.path, path.join(secrets, ".cache", "trail-train", "weather.json"));
    assert.deepEqual(friend.w, cached, "read from the friend's own cache, no network");
    const owner = runModule(probe, { HOME: home });
    assert.equal(owner.path, path.join(home, ".cache", "trail-train", "weather.json"), "the owner's path is unchanged");

    for (const dir of [path.join(home, ".cache", "trail-train"), path.join(secrets, ".cache", "trail-train")]) {
      const left = (await fs.readdir(dir)).filter((f) => f !== "weather.json");
      assert.deepEqual(left, [], "no temp files left behind");
    }
    const src = await fs.readFile(path.join(SCRIPTS, "weather.mjs"), "utf8");
    assert.match(src, /await writeJsonAtomic\(_cachePath, _cache\)/, "saved with the atomic writer");
    assert.doesNotMatch(src, /os\.homedir\(\)/, "no shared cache for everyone");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a friend's sync errors point at settings → connections, never a terminal command or the owner's paths", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "trail-friend-errors-"));
  try {
    const probe = `
      import { loadConfig } from ${imp("strava-auth.mjs")};
      let message = null;
      try { await loadConfig(); } catch (e) { message = e.message; }
      console.log(JSON.stringify({ message }));`;
    const friend = runModule(probe, { HOME: tmp, TRAIL_SECRETS_HOME: path.join(tmp, "secrets") });
    assert.equal(friend.message, "Strava is not connected — connect Strava from settings → connections");
    const owner = runModule(probe, { HOME: tmp });
    assert.match(owner.message, /ENOENT/, "the owner keeps the raw error, as before");

    const oura = spawnSync(process.execPath, [path.join(SCRIPTS, "sync-oura.mjs")], {
      encoding: "utf8", timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: tmp, TRAIL_SECRETS_HOME: path.join(tmp, "secrets"), TRAIL_PROJECT_ROOT: tmp },
    });
    assert.equal(oura.status, 2);
    assert.match(oura.stderr, /Oura is not connected — connect Oura from settings → connections/);
    assert.doesNotMatch(oura.stderr, /--auth|node scripts|\.config/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
