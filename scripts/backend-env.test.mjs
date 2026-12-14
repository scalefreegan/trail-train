// node --test scripts/backend-env.test.mjs   (or: cd web && npm test)
//
// TRAIL_PORT and TRAIL_GATED — two of the variables the accounts gate sets on
// each person's backend (docs/PRD-accounts.md, "Backend environment"), parsed
// in web/backend-env.ts and read by web/vite.config.ts. Unset, both must leave
// the app exactly as it was: port 38100, strictPort, not gated.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_PORT, friendWatchIgnored, parseGated, parsePort } from "../web/backend-env.ts";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("TRAIL_PORT unset or blank is the old fixed port, with nothing to warn about", () => {
  assert.equal(DEFAULT_PORT, 38100, "the Trail Train.app launcher and every bookmark point here");
  for (const raw of [undefined, "", "   "]) {
    assert.deepEqual(parsePort(raw), { port: 38100, warning: null });
  }
});

test("a whole-number TRAIL_PORT from 1 to 65535 is the port", () => {
  assert.deepEqual(parsePort("38110"), { port: 38110, warning: null });
  assert.deepEqual(parsePort(" 1 "), { port: 1, warning: null });
  assert.deepEqual(parsePort("65535"), { port: 65535, warning: null });
});

test("anything else falls back to 38100 and says so, rather than picking a port", () => {
  for (const raw of ["0", "65536", "-1", "38110.5", "3.8e4", "0x9500", "38110abc", "abc"]) {
    const { port, warning } = parsePort(raw);
    assert.equal(port, 38100, raw);
    assert.match(warning ?? "", /ignoring TRAIL_PORT=.*whole number from 1 to 65535; using 38100/, raw);
  }
});

test("TRAIL_GATED is on for exactly \"1\"", () => {
  assert.equal(parseGated("1"), true);
  assert.equal(parseGated(" 1 "), true);
  for (const raw of [undefined, "", "0", "true", "yes", "11"]) assert.equal(parseGated(raw), false, String(raw));
});

test("web/vite.config.ts listens on the parsed port and tells the client whether it is gated", async () => {
  const src = await fs.readFile(path.join(CHECKOUT, "web", "vite.config.ts"), "utf8");
  assert.match(src, /parsePort\(process\.env\.TRAIL_PORT\)/);
  assert.match(src, /server:\s*\{\s*port:\s*PORT,\s*strictPort:\s*true/, "strictPort stays: a taken port must fail loudly");
  assert.match(src, /preview:\s*\{\s*port:\s*PORT,\s*strictPort:\s*true\s*\}/);
  assert.match(src, /parseGated\(process\.env\.TRAIL_GATED\)/);
  // GET /api/settings is how the settings page learns server facts; `gated`
  // rides along with `today` in the same response.
  assert.match(src, /today: localToday\(\),[\s\S]{0,300}?gated: GATED,/, "GET /api/settings must carry `gated`");
  const page = await fs.readFile(path.join(CHECKOUT, "web", "src", "settings", "SettingsPage.tsx"), "utf8");
  assert.match(page, /type SettingsPayload = \{[\s\S]*?\n {2}gated: boolean;\n\};/, "SettingsPayload must type `gated`");
});

test("a friend's Vite watches the app's code and config under web/, never the owner's files there", () => {
  const web = "/co/web";
  const ignored = friendWatchIgnored(web);
  for (const p of ["/co/web/src", "/co/web/src/main.tsx", "/co/web/src/race/x.tsx", "/co/web/index.html", "/co/web/crew.html",
    "/co/web/vite.config.ts", "/co/web/backend-env.ts", "/co/web/tsconfig.app.json", "/co/web/package.json",
    "/users/ab/root/web/public/strava.json", "/co/scripts/lib.mjs", "/co/web"]) {
    assert.equal(ignored(p), false, `watched: ${p}`);
  }
  for (const p of ["/co/web/public", "/co/web/public/strava.json", "/co/web/public/notes.html", "/co/web/notes.html",
    "/co/web/tests/x.spec.ts", "/co/web/dist", "/co/web/.env", "/co/web/.env.local", "/co/web/README.md", "/co/web/node_modules"]) {
    assert.equal(ignored(p), true, `skipped: ${p}`);
  }
});
