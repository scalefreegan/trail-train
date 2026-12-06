// The today view's wording thresholds (web/src/today/standing.ts), imported
// straight from the TypeScript the app bundles.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  localDay, dayDiff, readBrief, upcomingDays, briefAgeDays, leadSentences,
  loadStanding, recoveryStanding, needsYou, RECOVERY_FRESH_DAYS, CALENDAR_STALE_DAYS,
} from "../web/src/today/standing.ts";

test("localDay is the local calendar day and dayDiff counts whole days", () => {
  assert.equal(localDay(new Date(2026, 11, 6, 23, 59)), "2026-12-06");
  assert.equal(localDay(new Date(2026, 0, 3, 0, 0)), "2026-01-03");
  assert.equal(dayDiff("2026-12-06", "2026-12-13"), 7);
  assert.equal(dayDiff("2026-12-06", "2026-12-04"), -2);
  assert.equal(dayDiff("2026-03-07", "2026-03-09"), 2); // across a DST change
});

test("readBrief refuses a brief with no headline or summary and drops bad days", () => {
  assert.equal(readBrief(undefined), null);
  assert.equal(readBrief({ headline: "h" }), null);
  assert.equal(readBrief({ headline: " ", summary: "s" }), null);
  const b = readBrief({
    headline: "Rest today.", summary: "Done.",
    reasons: [{ title: "t", detail: "d" }, { title: "no detail" }, null],
    week: [{ date: "2026-12-07", title: "Easy", dist_mi: 4, elev_ft: 0, key: true, detail: " " }, { date: "bad", title: "x" }, 4],
  });
  assert.equal(b.reasons.length, 1);
  assert.deepEqual(b.week, [{ date: "2026-12-07", title: "Easy", dist_mi: 4, elev_ft: null, key: true, detail: null }]);
});

test("upcomingDays drops days that have passed", () => {
  const brief = readBrief({ headline: "h", summary: "s", week: [
    { date: "2026-12-05", title: "a" }, { date: "2026-12-06", title: "b" }, { date: "2026-12-07", title: "c" }] });
  assert.deepEqual(upcomingDays(brief, "2026-12-06").map((d) => d.title), ["b", "c"]);
  assert.deepEqual(upcomingDays(null, "2026-12-06"), []);
});

test("briefAgeDays counts calendar days, not 24-hour blocks", () => {
  const now = new Date(2026, 11, 6, 8, 0);
  assert.equal(briefAgeDays(new Date(2026, 11, 6, 1, 0).toISOString(), now), 0);
  assert.equal(briefAgeDays(new Date(2026, 11, 5, 23, 0).toISOString(), now), 1);
  assert.equal(briefAgeDays(new Date(2026, 11, 4, 14, 0).toISOString(), now), 2);
  assert.equal(briefAgeDays("not a date", now), null);
  assert.equal(briefAgeDays(undefined, now), null);
});

test("leadSentences does not split inside a number", () => {
  const s = "Week 12 closed at 32.2 km / 1,953 m across four runs. The metres did not. 1,953 m is 28% over.";
  assert.equal(leadSentences(s), "Week 12 closed at 32.2 km / 1,953 m across four runs. The metres did not.");
  assert.equal(leadSentences("One sentence only"), "One sentence only");
});

test("loadStanding names the worse of the two ratios in words", () => {
  assert.deepEqual(loadStanding(1.9, 2.25), { label: "Ramping fast", tone: "warn", detail: "Climbing is 2.25× your four-week average" });
  assert.equal(loadStanding(1.5, 1.2).label, "Steady"); // 1.5 itself is in band
  assert.equal(loadStanding(1.51, 1.2).detail, "Distance is 1.51× your four-week average");
  assert.equal(loadStanding(0.79, 0.5).label, "Light week");
  assert.equal(loadStanding(0.8, 0.8).label, "Steady");
  assert.equal(loadStanding(0, 0).label, "No runs yet");
});

test("recoveryStanding refuses to call an old night last night", () => {
  const night = (day, extra = {}) => ({ day, readiness_score: 67, avg_hrv: 34, total_sleep_s: 31980, ...extra });
  assert.deepEqual(recoveryStanding([night("2026-12-06")], false, "2026-12-06"), { state: "disconnected" });
  assert.equal(recoveryStanding([night("2026-12-05"), night("2026-09-25")], true, "2026-12-06").state, "fresh");
  assert.equal(recoveryStanding([night("2026-12-04")], true, "2026-12-06").state, "fresh");
  assert.equal(RECOVERY_FRESH_DAYS, 2);
  assert.deepEqual(recoveryStanding([night("2026-12-03")], true, "2026-12-06"), { state: "stale", lastDay: "2026-12-03", daysAgo: 3 });
  // newer rows that recorded nothing do not count as a night
  const empty = { day: "2026-12-06", readiness_score: null, avg_hrv: null, total_sleep_s: null };
  assert.deepEqual(recoveryStanding([empty, night("2026-09-25")], true, "2026-12-06"), { state: "stale", lastDay: "2026-09-25", daysAgo: 72 });
  assert.deepEqual(recoveryStanding([], true, "2026-12-06"), { state: "stale", lastDay: null, daysAgo: null });
});

test("needsYou returns one item, calendar before ring", () => {
  const now = new Date("2026-12-06T16:00:00Z");
  const stale = { state: "stale", lastDay: "2026-09-25", daysAgo: 72 };
  const fresh = { state: "fresh", lastDay: "2026-12-06", readiness: 70, hrv: 40, sleepS: 28000 };
  const old = "2026-09-09T16:00:00Z";
  assert.equal(needsYou({ calendarConnected: true, calendarFetchedAt: old, recovery: stale, now }).kind, "calendar");
  assert.match(needsYou({ calendarConnected: true, calendarFetchedAt: old, recovery: fresh, now }).text, /88 days out of date/);
  assert.equal(needsYou({ calendarConnected: true, calendarFetchedAt: "2026-12-05T16:00:00Z", recovery: stale, now }).kind, "ring");
  assert.equal(CALENDAR_STALE_DAYS, 3);
  assert.equal(needsYou({ calendarConnected: true, calendarFetchedAt: "2026-12-03T16:00:00Z", recovery: fresh, now }).kind, "calendar");
  assert.equal(needsYou({ calendarConnected: true, calendarFetchedAt: "2026-12-04T16:00:00Z", recovery: fresh, now }), null);
  // a calendar that was never connected is the setup drawer's business, not a nag
  assert.equal(needsYou({ calendarConnected: false, calendarFetchedAt: null, recovery: fresh, now }), null);
  assert.equal(needsYou({ calendarConnected: false, calendarFetchedAt: null, recovery: { state: "disconnected" }, now }), null);
});
