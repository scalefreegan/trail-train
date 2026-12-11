/* ------------------------------------------------------------------ */
/*  The fuel plan, in batches.                                         */
/*                                                                    */
/*  The nutrition view is race week, the course, the caffeine          */
/*  schedule, the drop bags, the troubleshooting and the recovery      */
/*  week: six different moments, read at six different times. It      */
/*  shows one at a time. Which batches exist depends on the race: a   */
/*  daylight race has no caffeine schedule, a course with no drop     */
/*  bags still has a shopping list.                                    */
/*  No React here, so node can test it (scripts/fuel-batches.test.mjs).*/
/* ------------------------------------------------------------------ */

export type FuelBatchId = "race" | "caffeine" | "before" | "bags" | "wrong" | "after";
export type FuelBatch = { id: FuelBatchId; label: string };

/** The batches this race has, in the order they are offered. */
export function fuelBatches(opts: { night: boolean; dropBags: boolean }): FuelBatch[] {
  return [
    { id: "race", label: "Race day" },
    ...(opts.night ? [{ id: "caffeine" as const, label: "Caffeine" }] : []),
    { id: "before", label: "Before" },
    { id: "bags", label: opts.dropBags ? "Drop bags" : "Shopping list" },
    { id: "wrong", label: "If it goes wrong" },
    { id: "after", label: "After" },
  ];
}

/** The batch to show: the one asked for when this race has it, else the first. */
export function resolveBatch(batches: FuelBatch[], wanted: string | null | undefined): FuelBatchId {
  return batches.find((b) => b.id === wanted)?.id ?? batches[0].id;
}

/** What a leg carries in gels, in words. Caffeinated gels are a SUBSET of
    the gel count, not extra — except where the darkness-driven dose schedule
    puts more caffeinated gels on a leg than the carb model asks gels for;
    then the leg carries the caffeinated ones and runs over its carb target. */
export function gelWords(gels: number, caf: number): { text: string; over: boolean } {
  const s = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (caf > gels) return { text: `${s(caf, "caffeinated gel")}, where the carb plan asks for only ${gels}`, over: true };
  if (gels === 0) return { text: "no gels", over: false };
  if (caf === 0) return { text: s(gels, "plain gel"), over: false };
  if (caf === gels) return { text: s(gels, "caffeinated gel"), over: false };
  return { text: `${s(gels, "gel")}, ${caf} of them caffeinated`, over: false };
}
