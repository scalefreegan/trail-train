// The settings page's connection states (web/src/settings/connectionStatus.ts),
// imported straight from the TypeScript the app bundles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { connectionStatus, SYNC_STALE_DAYS } from "../web/src/settings/connectionStatus.ts";
import { parseSettingsHash, settingsHash } from "../web/src/settings/route.ts";

const now = new Date(2026, 11, 11, 9, 0);
const daysAgo = (n) => new Date(2026, 11, 11 - n, 22, 0);
const base = { loading: false, present: true, failed: false, now };

test("a snapshot synced today is ok; one SYNC_STALE_DAYS calendar days old is stale", () => {
  assert.equal(SYNC_STALE_DAYS, 3, "the same rule the today view holds the calendar to");
  assert.equal(connectionStatus({ ...base, syncedAt: new Date(2026, 11, 11, 1, 0) }).state, "ok");
  const two = connectionStatus({ ...base, syncedAt: daysAgo(2) });
  assert.equal(two.state, "ok");
  assert.equal(two.ageDays, 2);
  const three = connectionStatus({ ...base, syncedAt: daysAgo(3) });
  assert.equal(three.state, "stale");
  assert.match(three.problem, /3 days ago/);
});

test("no snapshot is missing once loaded, loading before; a dateless one is stale", () => {
  assert.equal(connectionStatus({ ...base, present: false, syncedAt: null }).state, "missing");
  assert.equal(connectionStatus({ ...base, loading: true, present: false, syncedAt: null }).state, "loading");
  const dateless = connectionStatus({ ...base, syncedAt: new Date("not a date") });
  assert.equal(dateless.state, "stale");
  assert.equal(dateless.syncedAt, null);
  assert.match(dateless.problem, /no sync date/);
});

test("a failed resync step outranks everything, even a fresh snapshot", () => {
  const s = connectionStatus({ ...base, failed: true, syncedAt: daysAgo(0) });
  assert.equal(s.state, "failed");
  assert.equal(connectionStatus({ ...base, failed: true, present: false, syncedAt: null }).state, "failed");
});

test("the ring is stale when it synced but recorded nothing, as on the today view", () => {
  const recent = { ...base, syncedAt: daysAgo(0) };
  assert.equal(connectionStatus({ ...recent, recovery: { state: "stale", lastDay: "2026-12-05", daysAgo: 6 } }).problem,
    "Synced, but the ring has recorded nothing for 6 days.");
  assert.match(connectionStatus({ ...recent, recovery: { state: "stale", lastDay: null, daysAgo: null } }).problem, /no nights/);
  assert.equal(connectionStatus({ ...recent, recovery: { state: "fresh", lastDay: "2026-12-10", daysAgo: 1, readiness: 80, hrv: 40, sleepS: 1 } }).state, "ok");
});

test("settings hashes: tab, optional connection to open, unknown tabs fall back", () => {
  assert.equal(parseSettingsHash(""), null);
  assert.equal(parseSettingsHash("#/race-day"), null);
  assert.equal(parseSettingsHash("#/settingsx"), null);
  assert.deepEqual(parseSettingsHash("#/settings"), { tab: "athlete", focus: null });
  assert.deepEqual(parseSettingsHash("#/settings/goals"), { tab: "goals", focus: null });
  assert.deepEqual(parseSettingsHash("#/settings/connections/google"), { tab: "connections", focus: "google" });
  assert.deepEqual(parseSettingsHash("#/settings/connections/fax"), { tab: "connections", focus: null });
  assert.deepEqual(parseSettingsHash("#/settings/goals/google"), { tab: "goals", focus: null });
  assert.deepEqual(parseSettingsHash("#/settings/nope"), { tab: "athlete", focus: null });
  assert.equal(settingsHash("connections", "oura"), "#/settings/connections/oura");
  assert.deepEqual(parseSettingsHash(settingsHash("calendar")), { tab: "calendar", focus: null });
});
