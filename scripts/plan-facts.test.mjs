// The race tab's one-line answers (web/src/race/planFacts.ts): where the goal
// sits in the band, which cutoff is tight, how much of the race is dark, and
// whether the model's inputs are current.
import { test } from "node:test";
import assert from "node:assert/strict";
import { goalStanding, tightestCutoffs, nightSummary, inputsVerdict, GOAL_TONE } from "../web/src/race/planFacts.ts";

const band = { best: 33, avg: 35.5, worst: 38 };

test("a goal faster than the best case is named as such, with the gap", () => {
  assert.deepEqual(goalStanding(band, 32.5), { kind: "faster-than-best", byH: 0.5 });
  assert.equal(GOAL_TONE["faster-than-best"], "warn");
});

test("a goal inside the band is placed against the expected finish", () => {
  assert.deepEqual(goalStanding(band, 34), { kind: "ahead-of-expected", byH: 1.5 });
  assert.deepEqual(goalStanding(band, 37), { kind: "behind-expected", byH: 1.5 });
});

test("the band's own edges count as inside it", () => {
  assert.equal(goalStanding(band, 33).kind, "ahead-of-expected");
  assert.equal(goalStanding(band, 35.5).kind, "on-expected");
  assert.equal(goalStanding(band, 38).kind, "behind-expected");
});

test("a goal within 30 seconds of expected is on it, either side", () => {
  assert.deepEqual(goalStanding(band, 35.5 + 20 / 3600), { kind: "on-expected" });
  assert.deepEqual(goalStanding(band, 35.5 - 20 / 3600), { kind: "on-expected" });
  assert.equal(goalStanding(band, 35.5 + 60 / 3600).kind, "behind-expected");
  assert.equal(GOAL_TONE["on-expected"], "ok");
});

test("a goal slower than the worst case, and no goal at all", () => {
  assert.deepEqual(goalStanding(band, 40), { kind: "slower-than-worst", byH: 2 });
  assert.deepEqual(goalStanding(band, null), { kind: "none" });
  assert.deepEqual(goalStanding(band, NaN), { kind: "none" });
});

test("the tightest cutoff is the smallest margin, with the runner-up", () => {
  const got = tightestCutoffs([
    { name: "Start", marginH: null, marginWorstH: null },
    { name: "A", marginH: 2.6, marginWorstH: 1.1 },
    { name: "B", marginH: 1.4, marginWorstH: 0.9 },
    { name: "C", marginH: 1.45, marginWorstH: 0.2 },
  ]);
  assert.deepEqual(got, {
    tightest: { name: "B", marginH: 1.4 },
    next: { name: "C", marginH: 1.45 },
    missedWorst: [],
  });
});

test("a worst-case miss is listed in course order even when the expected margin is fine", () => {
  const got = tightestCutoffs([
    { name: "A", marginH: 0.5, marginWorstH: -0.3 },
    { name: "B", marginH: -0.1, marginWorstH: -1 },
  ]);
  assert.equal(got.tightest.name, "B");
  assert.deepEqual(got.missedWorst, ["A", "B"]);
});

test("a course with no cutoffs has no cutoff summary; one cutoff has no runner-up", () => {
  assert.equal(tightestCutoffs([{ name: "Finish", marginH: null, marginWorstH: null }]), null);
  assert.equal(tightestCutoffs([{ name: "Finish", marginH: 3, marginWorstH: 1 }]).next, null);
});

test("night is the dark part of the expected race and the stations reached in it", () => {
  // 06:00 start, sunset 20:00 (14 h in), sunrise 06:00 (24 h in), 30 h race
  const got = nightSummary("06:00", "20:00", "06:00", 30, [
    { name: "Day", etaH: 10 },
    { name: "Dusk", etaH: 15 },
    { name: "Deep", etaH: 22 },
    { name: "Dawn", etaH: 26 },
  ]);
  assert.equal(got.darkH, 10);
  assert.deepEqual(got.stations, ["Dusk", "Deep"]);
});

test("the start line is not a station reached in the dark, even before dawn", () => {
  // 04:30 start, sunrise 06:30: two dark hours at the gun
  const got = nightSummary("04:30", "20:00", "06:30", 10, [{ name: "Start", etaH: 0 }, { name: "First", etaH: 1.5 }]);
  assert.equal(got.darkH, 2);
  assert.deepEqual(got.stations, ["First"]);
});

test("night is clipped to the finish", () => {
  const got = nightSummary("06:00", "20:00", "06:00", 18, [{ name: "Finish", etaH: 18 }]);
  assert.equal(got.darkH, 4);
  assert.deepEqual(got.stations, ["Finish"]);
});

test("a race done before dark, or with no sun times, has no night", () => {
  assert.equal(nightSummary("06:00", "20:00", "06:00", 8, []), null);
  assert.equal(nightSummary("06:00", null, null, 30, []), null);
});

test("inputs: problems lead, worst first; otherwise two reassurances", () => {
  const ok1 = { severity: "ok", label: "fit current" };
  const ok2 = { severity: "ok", label: "sample 35 of 65" };
  const ok3 = { severity: "ok", label: "grade curve fresh" };
  const watch = { severity: "watch", label: "race is 1.6× your longest run" };
  const warn = { severity: "warn", label: "newest run is 40 days old" };
  assert.deepEqual(inputsVerdict([ok1, ok2, ok3]), { tone: "ok", labels: ["fit current", "sample 35 of 65"] });
  assert.deepEqual(inputsVerdict([ok1, watch, ok2]), { tone: "watch", labels: [watch.label] });
  assert.deepEqual(inputsVerdict([watch, ok1, warn]), { tone: "warn", labels: [warn.label, watch.label] });
});
