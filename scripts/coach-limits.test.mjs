import { test } from "node:test";
import assert from "node:assert/strict";
import { capReadout, READOUT_LIMITS } from "./coach-limits.mjs";

const w = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

test("a readout inside its limits is left alone and raises nothing", () => {
  const p = {
    summary: w(80), watch_outs: [w(15)], recommendations: [w(25), w(25)],
    plan_blocks: [{ wk: 5, key_session: w(40) }, { wk: 6, key_session: w(38) }, { wk: 7, key_session: w(12) }],
  };
  const before = structuredClone(p);
  assert.deepEqual(capReadout(p, { currentWeek: 5 }), []);
  assert.deepEqual(p, before);
});

test("extra bullets are dropped from the end; prose is reported, never cut", () => {
  const p = {
    summary: w(260),
    watch_outs: ["a", "b", "c", "d", 7, " "],
    recommendations: [w(60), "b", "c", "d", "e"],
  };
  const warnings = capReadout(p);
  assert.deepEqual(p.watch_outs, ["a", "b", "c"]);
  assert.equal(p.recommendations.length, READOUT_LIMITS.recommendations);
  assert.equal(p.summary, w(260));
  assert.equal(p.recommendations[0], w(60));
  assert.deepEqual(warnings, [
    "summary is 260 words (limit 90)",
    "watch_outs: kept the first 3 of 4",
    "recommendations: kept the first 4 of 5",
    "recommendations: 1 item over 30 words",
  ]);
});

test("later plan weeks are held to an outline; this week and next are not", () => {
  const blocks = [5, 6, 7, 8].map((wk) => ({ wk, key_session: w(38) }));
  assert.deepEqual(capReadout({ plan_blocks: blocks }, { currentWeek: 5 }), [
    "plan week 7: key_session is 38 words (limit 15)",
    "plan week 8: key_session is 38 words (limit 15)",
  ]);
  // with no current week given, the first block is taken as this week
  assert.equal(capReadout({ plan_blocks: blocks }).length, 2);
});

test("a little over is not worth a warning, and missing fields are fine", () => {
  assert.deepEqual(capReadout({ summary: w(105) }), []);
  assert.deepEqual(capReadout({}), []);
  assert.deepEqual(capReadout({ watch_outs: null, plan_blocks: [null, {}] }), []);
});
