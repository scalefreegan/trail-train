/* ------------------------------------------------------------------ */
/*  The today view's judgement calls, as pure functions.               */
/*                                                                    */
/*  Everything here turns numbers the app already has into the few     */
/*  WORDS the today view shows instead — "ramping fast" for a load     */
/*  ratio, "no data" for a ring that stopped recording. Kept out of    */
/*  the component so the wording thresholds are unit-testable          */
/*  (scripts/today-standing.test.mjs imports this file directly).      */
/* ------------------------------------------------------------------ */

export type BriefDay = {
  date: string; // YYYY-MM-DD
  title: string;
  dist_mi: number | null;
  elev_ft: number | null;
  key: boolean;
  detail: string | null;
};
export type CoachBrief = {
  headline: string;
  summary: string;
  reasons: { title: string; detail: string }[];
  week: BriefDay[];
};

const DAY_MS = 86_400_000;

/** A Date as its LOCAL calendar day — the athlete's "today", not UTC's. */
export function localDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Whole calendar days from one YYYY-MM-DD to another (negative if `to` is earlier). */
export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / DAY_MS);
}

/**
 * The brief, if this readout carries a usable one.
 *
 * coach.mjs normalizes the brief before writing coach.json, but a coach.json
 * from before the brief existed has none, and a hand-edited one can hold
 * anything — so the shape is checked again rather than cast.
 */
export function readBrief(raw: unknown): CoachBrief | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  if (typeof b.headline !== "string" || !b.headline.trim()) return null;
  if (typeof b.summary !== "string" || !b.summary.trim()) return null;
  const reasons = (Array.isArray(b.reasons) ? b.reasons : []).filter(
    (r): r is { title: string; detail: string } =>
      !!r && typeof r === "object" && typeof (r as { title?: unknown }).title === "string"
      && typeof (r as { detail?: unknown }).detail === "string");
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  const week: BriefDay[] = [];
  for (const d of Array.isArray(b.week) ? b.week : []) {
    if (!d || typeof d !== "object") continue;
    const r = d as Record<string, unknown>;
    if (typeof r.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.date) || typeof r.title !== "string") continue;
    week.push({
      date: r.date, title: r.title, dist_mi: num(r.dist_mi), elev_ft: num(r.elev_ft),
      key: r.key === true, detail: typeof r.detail === "string" && r.detail.trim() ? r.detail : null,
    });
  }
  return { headline: b.headline.trim(), summary: b.summary.trim(), reasons, week };
}

/** The brief's days from `today` on — a brief written on Thursday still
    lists Friday correctly on Friday, it just no longer lists Thursday. */
export function upcomingDays(brief: CoachBrief | null, today: string): BriefDay[] {
  return (brief?.week ?? []).filter((d) => d.date >= today);
}

/** How many calendar days ago the readout was written (0 = today), or null
    for an unparseable stamp. A headline is a call about ONE day, so the view
    says so when that day has passed. */
export function briefAgeDays(generatedAt: string | undefined, now: Date): number | null {
  if (!generatedAt) return null;
  const t = new Date(generatedAt);
  if (Number.isNaN(t.getTime())) return null;
  return Math.max(0, dayDiff(localDay(t), localDay(now)));
}

/** The first `n` sentences of the long summary — what the today view shows
    for a readout written before the brief existed. */
export function leadSentences(summary: string, n = 2): string {
  const flat = summary.replace(/\s+/g, " ").trim();
  // a sentence ends at . ! or ? followed by a space and a capital or digit;
  // "32.2 km" and "9:12" have no space after the dot, so they do not split
  const parts = flat.split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/);
  return parts.slice(0, n).join(" ");
}

export type Tone = "good" | "watch" | "warn" | "mute";

/**
 * Training load in words. The ratio is this week against the average week
 * of the last four (data.ts `acr_*`); the bands match the vitals tiles and
 * the coach's own flags — over 1.5 is a spike, under 0.8 is light.
 */
export function loadStanding(acrDist: number, acrElev: number): { label: string; tone: Tone; detail: string } {
  const worst = Math.max(acrDist, acrElev);
  const which = acrElev > acrDist ? "Climbing" : "Distance";
  const ratio = `${which} is ${worst.toFixed(2)}× your four-week average`;
  if (!Number.isFinite(worst) || worst <= 0) return { label: "No runs yet", tone: "mute", detail: "Nothing recorded in the last four weeks" };
  if (worst > 1.5) return { label: "Ramping fast", tone: "warn", detail: ratio };
  if (worst < 0.8) return { label: "Light week", tone: "watch", detail: ratio };
  return { label: "Steady", tone: "good", detail: ratio };
}

export type RecoveryStanding =
  | { state: "disconnected" }
  | { state: "stale"; lastDay: string | null; daysAgo: number | null }
  | { state: "fresh"; lastDay: string; readiness: number | null; hrv: number | null; sleepS: number | null };

/** A ring night older than this is history, not last night. Two days of
    slack covers a late sync and a night the ring was on the charger. */
export const RECOVERY_FRESH_DAYS = 2;

type Night = { day: string; readiness_score?: number | null; avg_hrv?: number | null; total_sleep_s?: number | null };

/**
 * Recovery in one of three states. The vitals tiles show the most recent
 * non-null reading however old it is, which reads as "last night" even when
 * the ring stopped recording months ago — the today view refuses to do that.
 */
export function recoveryStanding(days: Night[], connected: boolean, today: string): RecoveryStanding {
  if (!connected) return { state: "disconnected" };
  // newest night that actually recorded something
  const recorded = days
    .filter((d) => d.readiness_score != null || d.avg_hrv != null || d.total_sleep_s != null)
    .sort((a, b) => (a.day < b.day ? 1 : -1));
  const last = recorded[0];
  if (!last) return { state: "stale", lastDay: null, daysAgo: null };
  const daysAgo = dayDiff(last.day, today);
  if (daysAgo > RECOVERY_FRESH_DAYS) return { state: "stale", lastDay: last.day, daysAgo };
  return {
    state: "fresh", lastDay: last.day,
    readiness: last.readiness_score ?? null, hrv: last.avg_hrv ?? null, sleepS: last.total_sleep_s ?? null,
  };
}

export type NeedsYou = { kind: "calendar" | "ring"; text: string; action: string };

/** A calendar snapshot older than this has stopped describing the week. */
export const CALENDAR_STALE_DAYS = 3;

/**
 * The ONE thing the athlete has to do themselves, or null. One, not a list:
 * the calendar outranks the ring because the coach schedules sessions around
 * it, and a wrong schedule is worse than a missing recovery read.
 */
export function needsYou(input: {
  calendarConnected: boolean; calendarFetchedAt: string | null;
  recovery: RecoveryStanding; now: Date;
}): NeedsYou | null {
  const { calendarConnected, calendarFetchedAt, recovery, now } = input;
  if (calendarConnected && calendarFetchedAt) {
    const t = new Date(calendarFetchedAt).getTime();
    const days = Number.isNaN(t) ? null : Math.floor((now.getTime() - t) / DAY_MS);
    if (days != null && days >= CALENDAR_STALE_DAYS) {
      return {
        kind: "calendar",
        text: `Your calendar is ${days} days out of date, so the coach is guessing at your schedule.`,
        action: "Reconnect calendar",
      };
    }
  }
  if (recovery.state === "stale") {
    return {
      kind: "ring",
      text: recovery.daysAgo != null
        ? `Your ring has recorded nothing for ${recovery.daysAgo} days, so the coach has no recovery read.`
        : "Your ring is connected but has recorded no nights, so the coach has no recovery read.",
      action: "Check the ring",
    };
  }
  return null;
}
