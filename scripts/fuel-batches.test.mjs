// The fuel view's batches and its leg wording (web/src/race/fuelBatches.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fuelBatches, resolveBatch, gelWords } from "../web/src/race/fuelBatches.ts";

test("a night race with drop bags has all six batches, race day first", () => {
  assert.deepEqual(fuelBatches({ night: true, dropBags: true }).map((b) => b.id),
    ["race", "caffeine", "before", "bags", "wrong", "after"]);
});

test("a daylight race has no caffeine batch", () => {
  assert.ok(!fuelBatches({ night: false, dropBags: true }).some((b) => b.id === "caffeine"));
});

test("with no drop bags the batch is still there, as the shopping list", () => {
  const bags = fuelBatches({ night: true, dropBags: false }).find((b) => b.id === "bags");
  assert.equal(bags.label, "Shopping list");
  assert.equal(fuelBatches({ night: true, dropBags: true }).find((b) => b.id === "bags").label, "Drop bags");
});

test("a batch this race lacks, or nonsense, falls back to the first", () => {
  const day = fuelBatches({ night: false, dropBags: false });
  assert.equal(resolveBatch(day, "caffeine"), "race");
  assert.equal(resolveBatch(day, "nope"), "race");
  assert.equal(resolveBatch(day, null), "race");
  assert.equal(resolveBatch(day, "after"), "after");
});

test("gels in words: caffeinated ones are part of the count, not extra", () => {
  assert.deepEqual(gelWords(0, 0), { text: "no gels", over: false });
  assert.deepEqual(gelWords(1, 0), { text: "1 plain gel", over: false });
  assert.deepEqual(gelWords(3, 0), { text: "3 plain gels", over: false });
  assert.deepEqual(gelWords(1, 1), { text: "1 caffeinated gel", over: false });
  assert.deepEqual(gelWords(5, 3), { text: "5 gels, 3 of them caffeinated", over: false });
});

test("more caffeinated gels than the carb plan asks gels for is said, and flagged", () => {
  assert.deepEqual(gelWords(1, 2), { text: "2 caffeinated gels, where the carb plan asks for only 1", over: true });
  assert.deepEqual(gelWords(0, 1), { text: "1 caffeinated gel, where the carb plan asks for only 0", over: true });
});
