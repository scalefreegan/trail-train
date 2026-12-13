// node --test scripts/secrets-home.test.mjs   (or: cd web && npm test)
//
// TRAIL_SECRETS_HOME — the directory that stands in for os.homedir() for the
// third-party token stores (docs/PRD-accounts.md, "Backend environment"). The
// accounts gate starts one backend per person with it pointed at that
// person's own secrets folder, so a script that quietly re-derived a store
// from os.homedir() would sync — and refresh, and REWRITE — the owner's
// Strava, Oura and Google tokens from someone else's session.
//
// Nothing here touches a real store: every read and write lands in a temp
// directory, and the unset case is only ever compared as a path.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { secretsHome } from "./lib.mjs";
import * as strava from "./strava-auth.mjs";
import * as google from "./google-keys.mjs";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CHECKOUT = path.resolve(SCRIPTS_DIR, "..");

/** Run `fn` with TRAIL_SECRETS_HOME set to `value`, then put it back. */
async function withSecretsHome(value, fn) {
  const before = process.env.TRAIL_SECRETS_HOME;
  if (value === undefined) delete process.env.TRAIL_SECRETS_HOME;
  else process.env.TRAIL_SECRETS_HOME = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env.TRAIL_SECRETS_HOME;
    else process.env.TRAIL_SECRETS_HOME = before;
  }
}

test("with no TRAIL_SECRETS_HOME the stores are where they have always been", async () => {
  await withSecretsHome(undefined, () => {
    assert.equal(secretsHome(), os.homedir());
    assert.equal(strava.configPath(), path.join(os.homedir(), ".config", "strava-mcp", "config.json"));
    assert.equal(google.configPath(), path.join(os.homedir(), ".config", "google", "config.json"));
    assert.equal(google.tokensPath(), path.join(os.homedir(), ".config", "google", "tokens.json"));
  });
  // Empty or blank is unset, not "the cwd".
  await withSecretsHome("", () => assert.equal(secretsHome(), os.homedir()));
  await withSecretsHome("   ", () => assert.equal(secretsHome(), os.homedir()));
});

test("a relative TRAIL_SECRETS_HOME is refused — never resolved against the cwd, never the owner's home", async () => {
  // A set TRAIL_SECRETS_HOME is what marks a friend's backend; falling back
  // to os.homedir() would hand that friend's sync the OWNER's tokens.
  for (const bad of ["people/b/secrets", "./secrets", "~/secrets"]) {
    await withSecretsHome(bad, () => {
      assert.throws(() => secretsHome(), /TRAIL_SECRETS_HOME=.*not an absolute path.*refusing to fall back/, bad);
      assert.throws(() => strava.configPath(), /not an absolute path/, `${bad}: the token stores refuse too`);
      assert.throws(() => google.tokensPath(), /not an absolute path/, bad);
    });
  }
});

test("an absolute TRAIL_SECRETS_HOME moves every store, resolved per call rather than at import", async () => {
  // The modules above were imported before the variable was set — exactly
  // the dev server's situation, which imports scripts lazily and caches them.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "trail-secrets-"));
  try {
    await withSecretsHome(`${tmp}/./`, () => {
      assert.equal(secretsHome(), path.resolve(tmp));
      assert.equal(strava.configPath(), path.join(tmp, ".config", "strava-mcp", "config.json"));
      assert.equal(google.configDir(), path.join(tmp, ".config", "google"));
      assert.equal(google.tokensPath(), path.join(tmp, ".config", "google", "tokens.json"));
    });
    await withSecretsHome(undefined, () => assert.equal(strava.configPath(), path.join(os.homedir(), ".config", "strava-mcp", "config.json")));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("the store helpers read and write under TRAIL_SECRETS_HOME", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "trail-secrets-"));
  try {
    await withSecretsHome(tmp, async () => {
      // Strava: the shape strava-mcp writes; saveConfig is what a token
      // refresh calls.
      await fs.mkdir(path.join(tmp, ".config", "strava-mcp"), { recursive: true });
      await fs.writeFile(strava.configPath(), JSON.stringify({ clientId: "1", accessToken: "a" }));
      const cfg = await strava.loadConfig();
      assert.equal(cfg.accessToken, "a");
      await strava.saveConfig({ ...cfg, accessToken: "b" });
      assert.equal(JSON.parse(await fs.readFile(path.join(tmp, ".config", "strava-mcp", "config.json"), "utf8")).accessToken, "b");

      // Google: client credentials from the file outrank the env fallback,
      // and the tokens land beside them, private to the owner of the folder.
      assert.deepEqual(await google.loadTokens(), {}, "no tokens yet is an empty object, as on a fresh machine");
      await fs.mkdir(google.configDir(), { recursive: true });
      await fs.writeFile(google.configPath(), JSON.stringify({ clientId: "cid", clientSecret: "secret" }));
      const creds = google.readCredentials();
      assert.equal(creds.clientId, "cid");
      assert.equal(creds.source, path.join(tmp, ".config", "google", "config.json"));
      await google.saveTokens({ refresh_token: "r" });
      assert.equal((await google.loadTokens()).refresh_token, "r");
      const st = await fs.stat(path.join(tmp, ".config", "google", "tokens.json"));
      assert.equal(st.mode & 0o777, 0o600);
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("no script re-derives a token store from os.homedir()", async () => {
  // The regression this guards: a new sync script (or a revert) writing
  // `path.join(os.homedir(), ".config", …)` again, which works for the owner
  // and silently hands every other person's backend the owner's tokens.
  //
  // Allowed, each with a comment at the call saying why: lib.mjs (where
  // secretsHome() falls back to it), backup.mjs / restore.mjs (owner-only
  // tools that copy the owner's own stores) and weather.mjs (a cache of
  // public forecasts, not a token store).
  const ALLOWED = new Set(["lib.mjs", "backup.mjs", "restore.mjs", "weather.mjs"]);
  const files = (await fs.readdir(SCRIPTS_DIR))
    .filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs") && !ALLOWED.has(f));
  // Comments may name os.homedir() (several explain the fallback); code may not.
  const callsHomedir = (src) => /\bhomedir\s*\(/.test(
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1"));
  const offenders = [];
  for (const f of files) {
    if (callsHomedir(await fs.readFile(path.join(SCRIPTS_DIR, f), "utf8"))) offenders.push(f);
  }
  // The dev server reaches the stores only through these scripts; it must
  // not grow its own copy of a path either.
  if (callsHomedir(await fs.readFile(path.join(CHECKOUT, "web", "vite.config.ts"), "utf8"))) {
    offenders.push("web/vite.config.ts");
  }
  assert.deepEqual(offenders, [], `these derive a path from os.homedir() instead of secretsHome(): ${offenders.join(", ")}`);
});
