import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeBrief, attachBrief, BRIEF_LIMITS } from "./coach-brief.mjs";

const good = () => ({
  headline: "Rest today. The week is done.",
  summary: "You hit your distance target. Next week keeps the climbing to Thursday.",
  reasons: [{ title: "Distance on target", detail: "32 km run against 32 km planned." }],
  week: [
    { date: "2026-12-08", title: "Easy, flat", dist_mi: 4.5, elev_ft: 200, key: false },
    { date: "2026-12-07", title: "Easy, flat", dist_mi: 4.5, elev_ft: 0 },
    { date: "2026-12-10", title: "Long run", dist_mi: 13, elev_ft: 1970, key: true, detail: "Start 08:00." },
    { date: "2026-12-11", title: "Rest" },
  ],
});

test("a well-formed brief survives, with days in date order", () => {
  const b = normalizeBrief(good());
  assert.equal(b.headline, "Rest today. The week is done.");
  assert.deepEqual(b.week.map((d) => d.date), ["2026-12-07", "2026-12-08", "2026-12-10", "2026-12-11"]);
  assert.deepEqual(b.week[2], { date: "2026-12-10", title: "Long run", dist_mi: 13, elev_ft: 1970, key: true, detail: "Start 08:00." });
});

test("a rest day and a zero carry null amounts, never 0", () => {
  const b = normalizeBrief(good());
  assert.equal(b.week[0].elev_ft, null);
  assert.deepEqual(b.week[3], { date: "2026-12-11", title: "Rest", dist_mi: null, elev_ft: null, key: false, detail: null });
});

test("no headline or no summary means no brief at all", () => {
  for (const drop of ["headline", "summary"]) {
    const raw = good();
    delete raw[drop];
    assert.equal(normalizeBrief(raw), null);
    assert.equal(normalizeBrief({ ...good(), [drop]: "   " }), null);
    assert.equal(normalizeBrief({ ...good(), [drop]: 7 }), null);
  }
  for (const raw of [null, undefined, "brief", [], 3]) assert.equal(normalizeBrief(raw), null);
});

test("one bad row costs that row, not the brief", () => {
  const raw = good();
  raw.week.push({ date: "2026-02-31", title: "No such day" }, { date: "12/12", title: "Wrong shape" },
    { date: "2026-12-12" }, null, "sat", { date: "2026-12-07", title: "Duplicate day" });
  raw.reasons.push({ title: "No detail" }, null, { title: 3, detail: "x" });
  const b = normalizeBrief(raw);
  assert.equal(b.week.length, 4);
  assert.equal(b.week[0].title, "Easy, flat");
  assert.equal(b.reasons.length, 1);
});

test("missing or non-array lists become empty lists", () => {
  const b = normalizeBrief({ headline: "h", summary: "s", reasons: "none", week: { a: 1 } });
  assert.deepEqual(b, { for_date: null, headline: "h", summary: "s", reasons: [], week: [] });
});

test("lengths and counts are capped", () => {
  const raw = good();
  raw.headline = "x".repeat(500);
  raw.reasons = Array.from({ length: 9 }, (_, i) => ({ title: `t${i}`, detail: "word ".repeat(100) }));
  raw.week = Array.from({ length: 12 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, "0")}`, title: "Easy" }));
  const b = normalizeBrief(raw);
  assert.equal(b.headline.length, BRIEF_LIMITS.headline);
  assert.ok(b.headline.endsWith("…"));
  assert.equal(b.reasons.length, BRIEF_LIMITS.reasons);
  assert.ok(b.reasons[0].detail.length <= BRIEF_LIMITS.reasonDetail);
  // the cut fell after a space: it is trimmed before the ellipsis goes on
  assert.ok(b.reasons[0].detail.endsWith("wor…") || /\S…$/.test(b.reasons[0].detail));
  assert.ok(!/\s…$/.test(b.reasons[0].detail));
  assert.equal(b.week.length, BRIEF_LIMITS.days);
  assert.equal(b.week[0].date, "2026-12-01");
});

test("only a literal true marks a key day, and whitespace is collapsed", () => {
  const b = normalizeBrief({ headline: "  Run \n easy ", summary: "s", week: [{ date: "2026-12-07", title: "a", key: "yes" }] });
  assert.equal(b.headline, "Run easy");
  assert.equal(b.week[0].key, false);
});

test("with a today, days before it are dropped before the seven-day cap", () => {
  // the agent prepended yesterday: eight rows, and the LAST one is a real day
  const week = Array.from({ length: 8 }, (_, i) => ({ date: `2026-12-${String(5 + i).padStart(2, "0")}`, title: `d${i}` }));
  const b = normalizeBrief({ headline: "h", summary: "s", week }, { today: "2026-12-06" });
  assert.equal(b.for_date, "2026-12-06");
  assert.deepEqual(b.week.map((d) => d.date), ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"]);
  // without a today the earliest seven are kept, as before
  assert.equal(normalizeBrief({ headline: "h", summary: "s", week }).week[0].date, "2026-12-05");
  assert.equal(normalizeBrief({ headline: "h", summary: "s", week }).for_date, null);
});

test("a week dated wholly in the past is emptied, and a bad today is ignored", () => {
  const week = [{ date: "2025-12-06", title: "wrong year" }];
  assert.deepEqual(normalizeBrief({ headline: "h", summary: "s", week }, { today: "2026-12-06" }).week, []);
  const b = normalizeBrief({ headline: "h", summary: "s", week }, { today: "tomorrow" });
  assert.equal(b.for_date, null);
  assert.equal(b.week.length, 1);
});

test("truncation never splits a surrogate pair", () => {
  const b = normalizeBrief({ headline: "😀".repeat(100), summary: "s" });
  assert.equal([...b.headline].length, BRIEF_LIMITS.headline);
  assert.ok(b.headline.endsWith("😀…"));
  assert.equal(b.headline.isWellFormed(), true);
});

test("attachBrief replaces the agent's raw brief with the cleaned one, or removes it", () => {
  // coach.mjs spreads the agent's JSON into the payload, so the raw brief starts out on it
  const raw = { headline: "  Rest  today. ", summary: "Done.", extra: "dropped" };
  const kept = attachBrief({ summary: "long", brief: raw }, raw, "2026-12-06");
  assert.deepEqual(kept.brief, { for_date: "2026-12-06", headline: "Rest today.", summary: "Done.", reasons: [], week: [] });
  const bad = { headline: "no summary" };
  const dropped = attachBrief({ summary: "long", brief: bad }, bad, "2026-12-06");
  assert.equal("brief" in dropped, false);
  assert.equal(dropped.summary, "long");
});
