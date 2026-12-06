import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeBrief, BRIEF_LIMITS } from "./coach-brief.mjs";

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
  assert.deepEqual(b, { headline: "h", summary: "s", reasons: [], week: [] });
});

test("lengths and counts are capped", () => {
  const raw = good();
  raw.headline = "x".repeat(500);
  raw.reasons = Array.from({ length: 9 }, (_, i) => ({ title: `t${i}`, detail: "d ".repeat(400) }));
  raw.week = Array.from({ length: 12 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, "0")}`, title: "Easy" }));
  const b = normalizeBrief(raw);
  assert.equal(b.headline.length, BRIEF_LIMITS.headline);
  assert.ok(b.headline.endsWith("…"));
  assert.equal(b.reasons.length, BRIEF_LIMITS.reasons);
  assert.ok(b.reasons[0].detail.length <= BRIEF_LIMITS.reasonDetail);
  assert.equal(b.week.length, BRIEF_LIMITS.days);
  assert.equal(b.week[0].date, "2026-12-01");
});

test("only a literal true marks a key day, and whitespace is collapsed", () => {
  const b = normalizeBrief({ headline: "  Run \n easy ", summary: "s", week: [{ date: "2026-12-07", title: "a", key: "yes" }] });
  assert.equal(b.headline, "Run easy");
  assert.equal(b.week[0].key, false);
});
