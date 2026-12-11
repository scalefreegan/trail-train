import { fmtElapsed } from "./pacing";
import type { Tone } from "./planFacts";

/* Small shared pieces of the race tab that are not components. */

export const TONE: Record<Tone, string> = {
  ok: "var(--pine)", watch: "var(--lamp)", warn: "var(--ember)", info: "var(--mist-mute)",
};

export function marginColor(marginH: number | null): string {
  if (marginH == null) return "var(--mist-mute)";
  if (marginH < 0) return "var(--ember)";
  if (marginH < 2) return "var(--lamp)";
  return "var(--pine)";
}

export function fmtDrive(min: number): string {
  return min < 60 ? `${min}m` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m`;
}

/** A length of time for a sentence: "38 min" under an hour, "1h 26m" over. */
export function fmtSpan(h: number): string {
  const min = Math.round(Math.abs(h) * 60);
  return min < 60 ? `${min} min` : fmtElapsed(Math.abs(h));
}

/** A cutoff margin with its sign: "+1h 26m", "−0h 12m". */
export function fmtMargin(h: number): string {
  return `${h >= 0 ? "+" : "−"}${fmtElapsed(Math.abs(h))}`;
}
