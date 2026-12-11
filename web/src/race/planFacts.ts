import { nightIntervals } from "./nightWindow.ts";

/* ------------------------------------------------------------------ */
/*  The race tab's one-line answers, as plain data.                    */
/*                                                                    */
/*  The planner used to print every number and leave the reading to    */
/*  the athlete. These functions do the reading: where the goal sits   */
/*  in the band, which cutoff is the tight one, how much of the race   */
/*  is dark, whether the inputs are current. They take numbers and     */
/*  return facts; the components put the words and the units on.       */
/*  No React and no formatting here, so node can test them directly    */
/*  (scripts/plan-facts.test.mjs).                                   */
/* ------------------------------------------------------------------ */

export type Tone = "ok" | "watch" | "warn" | "info";

export type GoalStanding =
  /** no goal typed, or one the planned stops make unreachable */
  | { kind: "none" }
  | { kind: "faster-than-best"; byH: number }
  /** within 30 s of the expected finish */
  | { kind: "on-expected" }
  | { kind: "ahead-of-expected"; byH: number }
  | { kind: "behind-expected"; byH: number }
  | { kind: "slower-than-worst"; byH: number };

/** Where a goal time sits against the projected band. `byH` is always a
    positive distance from the edge the kind names. */
export function goalStanding(
  finish: { best: number; avg: number; worst: number },
  goalH: number | null,
): GoalStanding {
  if (goalH == null || !Number.isFinite(goalH)) return { kind: "none" };
  // within 30 s of expected: "0 min ahead of expected" would be a non-answer
  if (Math.abs(goalH - finish.avg) < 1 / 120) return { kind: "on-expected" };
  if (goalH < finish.best) return { kind: "faster-than-best", byH: finish.best - goalH };
  if (goalH <= finish.avg) return { kind: "ahead-of-expected", byH: finish.avg - goalH };
  if (goalH <= finish.worst) return { kind: "behind-expected", byH: goalH - finish.avg };
  return { kind: "slower-than-worst", byH: goalH - finish.worst };
}

export const GOAL_TONE: Record<GoalStanding["kind"], Tone> = {
  "none": "info",
  "faster-than-best": "warn",
  "on-expected": "ok",
  "ahead-of-expected": "watch",
  "behind-expected": "ok",
  "slower-than-worst": "ok",
};

export type CutoffRow = { name: string; marginH: number | null; marginWorstH: number | null };
export type CutoffSummary = {
  /** the smallest expected margin on the course */
  tightest: { name: string; marginH: number };
  /** the second smallest, when there is one */
  next: { name: string; marginH: number } | null;
  /** stations a worst-case day reaches after their cutoff */
  missedWorst: string[];
};

/** The cutoff to worry about, or null on a course that posts none. */
export function tightestCutoffs(rows: CutoffRow[]): CutoffSummary | null {
  const withCutoff = rows
    .filter((r): r is CutoffRow & { marginH: number } => r.marginH != null)
    .sort((a, b) => a.marginH - b.marginH);
  if (withCutoff.length === 0) return null;
  const pick = (r: CutoffRow & { marginH: number }) => ({ name: r.name, marginH: r.marginH });
  return {
    tightest: pick(withCutoff[0]),
    next: withCutoff.length > 1 ? pick(withCutoff[1]) : null,
    missedWorst: rows.filter((r) => r.marginWorstH != null && r.marginWorstH < 0).map((r) => r.name),
  };
}

export type NightSummary = {
  /** hours of the expected race run in the dark */
  darkH: number;
  /** stations the expected arrival reaches in the dark, in course order */
  stations: string[];
};

/** How much of the expected race is dark, and which stations fall in it.
    Null when the sun times are unknown or the race ends before dark. */
export function nightSummary(
  startClock: string,
  sunset: string | null | undefined,
  sunrise: string | null | undefined,
  finishH: number,
  stations: { name: string; etaH: number }[],
): NightSummary | null {
  const nights = nightIntervals(startClock, sunset, sunrise, finishH);
  const darkH = nights.reduce((sum, [a, b]) => sum + Math.max(0, b - a), 0);
  if (darkH <= 0) return null;
  return {
    darkH,
    // the start line is where the race begins, not a station you reach
    stations: stations.filter((s) => s.etaH > 0 && nights.some(([a, b]) => s.etaH >= a && s.etaH <= b)).map((s) => s.name),
  };
}

export type InputFlag = { severity: "ok" | "watch" | "warn"; label: string };

/** One line for the "are the inputs current" check: the problems when there
    are any, otherwise the first couple of reassurances. */
export function inputsVerdict(flags: InputFlag[]): { tone: Tone; labels: string[] } {
  const warn = flags.filter((f) => f.severity === "warn");
  const watch = flags.filter((f) => f.severity === "watch");
  if (warn.length > 0) return { tone: "warn", labels: [...warn, ...watch].map((f) => f.label) };
  if (watch.length > 0) return { tone: "watch", labels: watch.map((f) => f.label) };
  return { tone: "ok", labels: flags.slice(0, 2).map((f) => f.label) };
}
