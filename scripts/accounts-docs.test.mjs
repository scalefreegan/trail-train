// What README.md and PRIVACY.md tell the owner and an invited friend about
// accounts, held to what the app does: there is no setup wizard (a new
// friend's Today points at Settings → Connections → Strava), a friend's
// folder has a size limit whose default is the code's, and signing out
// leaves the browser's copy until someone else signs in (web/src/account/person.ts).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULT_ROOT_QUOTA_MB } from "../web/backend-env.ts";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(repo, f), "utf8").replace(/\s+/g, " ");
const readme = read("README.md");
const privacy = read("PRIVACY.md");
const today = read("web/src/today/TodayView.tsx");

test("no setup wizard is promised: a new friend is sent to Settings → Connections → Strava, as Today does", () => {
  assert.doesNotMatch(readme, /setup wizard takes it/i);
  assert.doesNotMatch(read("docs/PRD-accounts.md"), /setup wizard takes it/i);
  assert.match(readme, /Settings → Connections → Strava\*\*, which is step one/);
  assert.match(today, /Settings → Connections → Strava<\/a>/);
});

test("the README states a friend's storage limit, at the code's default", () => {
  assert.match(readme, /TRAIL_ROOT_QUOTA_MB/);
  assert.equal(DEFAULT_ROOT_QUOTA_MB, 1024, "the README says 1 GB");
  assert.match(readme, /folder may hold 1 GB/);
});

test("PRIVACY and the README say that signing out leaves the browser's copy, and how to clear it", () => {
  for (const doc of [privacy, readme]) {
    assert.match(doc, /coach chat/);
    assert.match(doc, /different\*? (Trail Train )?person signs in/);
    assert.match(doc, /clear the site's data/);
  }
  // web/src/account/person.ts: nothing kept is shown before the gate has
  // named who is signed in (outside a tab it has named that person in)
  assert.match(privacy, /shows nothing it kept until Trail Train has confirmed who signed in/);
  assert.doesNotMatch(privacy, /offline on race day included/, "a new sign-in never opens on what is kept");
  assert.match(readme, /Nothing kept is\s+shown before the gate has said who is signed in/);
});
