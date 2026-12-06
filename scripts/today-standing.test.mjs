// The today view's wording thresholds (web/src/today/standing.ts), imported
// straight from the TypeScript the app bundles.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  localDay, dayDiff, isDay, readBrief, upcomingDays, briefAgeDays, leadSentences,
  loadStanding, recoveryStanding, connectionNotices, RECOVERY_FRESH_DAYS, CALENDAR_STALE_DAYS,
} from "../web/src/today/standing.ts";
import { normalizeBrief } from "./coach-brief.mjs";

test("localDay is the local calendar day and dayDiff counts whole days", () => {
  assert.equal(localDay(new Date(2026, 11, 6, 23, 59)), "2026-12-06");
  assert.equal(localDay(new Date(2026, 0, 3, 0, 0)), "2026-01-03");
  assert.equal(dayDiff("2026-12-06", "2026-12-13"), 7);
  assert.equal(dayDiff("2026-12-06", "2026-12-04"), -2);
  assert.equal(dayDiff("2026-03-07", "2026-03-09"), 2); // across a DST change
});

test("readBrief refuses a brief with no headline or summary and drops bad rows", () => {
  assert.equal(readBrief(undefined), null);
  assert.equal(readBrief([]), null);
  assert.equal(readBrief({ headline: "h" }), null);
  assert.equal(readBrief({ headline: " ", summary: "s" }), null);
  const b = readBrief({
    headline: " Rest today. ", summary: "Done.", for_date: "2026-12-06",
    reasons: [{ title: "t", detail: "d" }, { title: "no detail" }, { title: " ", detail: " " }, null],
    week: [
      { date: "2026-12-08", title: "Later" },
      { date: "2026-12-07", title: "Easy", dist_mi: 4, elev_ft: 0, key: true, detail: " " },
      { date: "2026-12-07", title: "Duplicate day" }, { date: "2026-02-31", title: "No such day" },
      { date: "bad", title: "x" }, { date: "2026-12-09", title: " " }, 4,
    ],
  });
  assert.equal(b.headline, "Rest today.");
  assert.equal(b.for_date, "2026-12-06");
  assert.deepEqual(b.reasons, [{ title: "t", detail: "d" }]);
  assert.deepEqual(b.week, [
    { date: "2026-12-07", title: "Easy", dist_mi: 4, elev_ft: null, key: true, detail: null },
    { date: "2026-12-08", title: "Later", dist_mi: null, elev_ft: null, key: false, detail: null },
  ]);
  assert.equal(readBrief({ headline: "h", summary: "s", for_date: "soon" }).for_date, null);
});

test("what the server writes, the client reads back unchanged", () => {
  const written = normalizeBrief({
    headline: "Rest today.", summary: "Done.",
    reasons: [{ title: "t", detail: "d" }],
    week: [{ date: "2026-12-07", title: "Easy", dist_mi: 4, key: true, detail: "Go." }, { date: "2026-12-06", title: "Rest" }],
  }, { today: "2026-12-06" });
  assert.deepEqual(readBrief(written), written);
});

test("isDay accepts real calendar days only", () => {
  assert.equal(isDay("2026-12-06"), true);
  for (const bad of ["2026-02-31", "2026-13-01", "12/06/2026", "2026-12-06 ", 20261206, null]) assert.equal(isDay(bad), false);
});

test("upcomingDays drops days that have passed", () => {
  const brief = readBrief({ headline: "h", summary: "s", week: [
    { date: "2026-12-05", title: "a" }, { date: "2026-12-06", title: "b" }, { date: "2026-12-07", title: "c" }] });
  assert.deepEqual(upcomingDays(brief, "2026-12-06").map((d) => d.title), ["b", "c"]);
  assert.deepEqual(upcomingDays(null, "2026-12-06"), []);
});

test("briefAgeDays prefers the day the brief was written for", () => {
  const now = new Date(2026, 11, 6, 8, 0);
  // the stamp wins even when generated_at would say something else
  assert.equal(briefAgeDays("2026-12-06", new Date(2026, 11, 1).toISOString(), now), 0);
  assert.equal(briefAgeDays("2026-12-04", undefined, now), 2);
  assert.equal(briefAgeDays("2026-12-31", undefined, new Date(2027, 0, 2, 9, 0)), 2); // across a year end
  assert.equal(briefAgeDays("2026-12-09", undefined, now), 0); // a future stamp is not negative
  // no usable stamp: fall back to generated_at, by calendar day rather than 24-hour block
  assert.equal(briefAgeDays(null, new Date(2026, 11, 6, 1, 0).toISOString(), now), 0);
  assert.equal(briefAgeDays(null, new Date(2026, 11, 5, 23, 0).toISOString(), now), 1);
  assert.equal(briefAgeDays("garbage", new Date(2026, 11, 4, 14, 0).toISOString(), now), 2);
  assert.equal(briefAgeDays(null, "not a date", now), null);
  assert.equal(briefAgeDays(null, undefined, now), null);
});

test("leadSentences splits on sentences, not on numbers or abbreviations", () => {
  const s = "Week 12 closed at 32.2 km / 1,953 m across four runs. The metres did not. 1,953 m is 28% over.";
  assert.equal(leadSentences(s), "Week 12 closed at 32.2 km / 1,953 m across four runs. The metres did not.");
  assert.equal(leadSentences("One sentence only"), "One sentence only");
  assert.equal(leadSentences("HRV is 34 ms vs. 41 ms baseline. Load is high. Rest."), "HRV is 34 ms vs. 41 ms baseline. Load is high.");
  assert.equal(leadSentences("Hold the long run (e.g. 3 hours). Then rest. More."), "Hold the long run (e.g. 3 hours). Then rest.");
  assert.equal(leadSentences("Ask Dr. Smith. Then rest. More."), "Ask Dr. Smith. Then rest.");
  // an abbreviation-shaped word that really does end the sentence still ends it
  assert.equal(leadSentences("Heart rate hit its max. Then it settled. More."), "Heart rate hit its max. Then it settled.");
  // a unit is not an abbreviation: "ms." ends its sentence
  assert.equal(leadSentences("HRV fell to 41 ms. Sleep was short. Rest today."), "HRV fell to 41 ms. Sleep was short.");
  // no sentence break at all: capped, not the whole readout
  const run = "word ".repeat(200).trim();
  const lead = leadSentences(run);
  assert.equal([...lead].length, 320);
  assert.ok(lead.endsWith("…"));
});

test("loadStanding names the worse of the two ratios in words", () => {
  assert.deepEqual(loadStanding(1.9, 2.25, 40), { label: "Ramping fast", tone: "warn", detail: "Climbing is 2.25× your four-week average" });
  assert.equal(loadStanding(1.5, 1.2, 40).label, "Steady"); // 1.5 itself is in band
  assert.equal(loadStanding(1.51, 1.2, 40).detail, "Distance is 1.51× your four-week average");
  assert.equal(loadStanding(0.79, 0.5, 40).label, "Light week");
  assert.equal(loadStanding(0.8, 0.8, 40).label, "Steady");
});

test("loadStanding judges the ratio it displays", () => {
  // 1.504 is shown as 1.50, which is in band — the label must agree
  assert.deepEqual(loadStanding(1.504, 1, 40), { label: "Steady", tone: "good", detail: "Distance is 1.50× your four-week average" });
  assert.equal(loadStanding(1.506, 1, 40).label, "Ramping fast");
  assert.equal(loadStanding(0.796, 0.5, 40).label, "Steady");
});

test("loadStanding tells no runs this week from no runs at all", () => {
  // computeCoachFacts: ratio 1 when the four weeks are empty, 0 when only this week is
  assert.deepEqual(loadStanding(1, 1, 0), { label: "No runs yet", tone: "mute", detail: "Nothing recorded in the last four weeks" });
  assert.deepEqual(loadStanding(0, 0, 38), { label: "Light week", tone: "watch", detail: "Nothing run in the last 7 days" });
});

test("loadStanding survives a ratio that is not a number", () => {
  assert.equal(loadStanding(NaN, 1.2, 40).label, "Steady");
  assert.equal(loadStanding(NaN, 1.2, 40).detail, "Climbing is 1.20× your four-week average");
  assert.deepEqual(loadStanding(Infinity, 1, 40), { label: "Ramping fast", tone: "warn", detail: "Distance is far above your four-week average" });
  assert.equal(loadStanding(-1, 1.6, 40).label, "Ramping fast");
  assert.equal(loadStanding(NaN, NaN, 40).label, "No reading");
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
  // a fresh night says how old it is, so the view can name the night
  assert.equal(recoveryStanding([night("2026-12-05")], true, "2026-12-06").daysAgo, 1);
  // a night dated after today, or with a malformed day, is not trusted
  assert.equal(recoveryStanding([night("2026-12-09"), night("2026-12-01")], true, "2026-12-06").lastDay, "2026-12-01");
  assert.deepEqual(recoveryStanding([night("yesterday")], true, "2026-12-06"), { state: "stale", lastDay: null, daysAgo: null });
});

test("connectionNotices: a warning for a connection gone quiet, an info for one never made, calendar first", () => {
  const now = new Date("2026-12-06T16:00:00Z");
  const stale = { state: "stale", lastDay: "2026-09-25", daysAgo: 72 };
  const fresh = { state: "fresh", lastDay: "2026-12-06", daysAgo: 0, readiness: 70, hrv: 40, sleepS: 28000 };
  const old = "2026-09-09T16:00:00Z";
  const shape = (n) => n.map((x) => `${x.kind}:${x.level}:${x.mode}`);
  const on = (calendarFetchedAt, recovery, at = now) =>
    connectionNotices({ calendarConnected: true, calendarFetchedAt, recovery, now: at });

  // both gone quiet: two warnings, calendar first
  assert.deepEqual(shape(on(old, stale)), ["calendar:warn:reconnect", "ring:warn:reconnect"]);
  assert.match(on(old, fresh)[0].text, /88 days out of date/);
  assert.match(on(old, stale)[1].text, /nothing for 72 days/);
  assert.deepEqual(shape(on("2026-12-05T16:00:00Z", stale)), ["ring:warn:reconnect"]);
  // the calendar goes stale on its third calendar day
  assert.equal(CALENDAR_STALE_DAYS, 3);
  assert.deepEqual(shape(on("2026-12-03T16:00:00Z", fresh)), ["calendar:warn:reconnect"]);
  assert.deepEqual(on("2026-12-04T16:00:00Z", fresh), []);
  // counted in calendar days: late Monday to early Thursday is three days, not two-and-a-bit
  assert.deepEqual(
    shape(on(new Date(2026, 11, 7, 23, 0).toISOString(), fresh, new Date(2026, 11, 10, 7, 0))),
    ["calendar:warn:reconnect"]
  );
  // a snapshot with no usable sync date is a warning, not silence
  assert.match(on(null, fresh)[0].text, /no sync date/);
  assert.deepEqual(shape(on("not a date", fresh)), ["calendar:warn:reconnect"]);
  // never connected: an info with the first-time steps, not a warning
  assert.deepEqual(
    shape(connectionNotices({ calendarConnected: false, calendarFetchedAt: null, recovery: fresh, now })),
    ["calendar:info:connect"]
  );
  assert.deepEqual(
    shape(connectionNotices({ calendarConnected: false, calendarFetchedAt: null, recovery: { state: "disconnected" }, now })),
    ["calendar:info:connect", "ring:info:connect"]
  );
  // a ring connected but with no nights at all is still a warning, worded without a count
  assert.match(on("2026-12-06T10:00:00Z", { state: "stale", lastDay: null, daysAgo: null })[0].text, /recorded no nights/);
});
