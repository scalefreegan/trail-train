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
  /** the day the brief was written for (the coach machine's local date);
      null on a brief from before the stamp existed */
  for_date: string | null;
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

/** A real calendar day in YYYY-MM-DD ("2026-02-31" is refused). */
export function isDay(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(v + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * The brief, if this readout carries a usable one.
 *
 * coach.mjs normalizes the brief before writing coach.json
 * (scripts/coach-brief.mjs), but a coach.json from before the brief existed
 * has none, and a hand-edited one can hold anything — so the shape is checked
 * again rather than cast, to the same rules: real dates, non-empty text, one
 * row per day, in date order. Only the length caps are left to the server.
 */
export function readBrief(raw: unknown): CoachBrief | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const headline = str(b.headline);
  const summary = str(b.summary);
  if (!headline || !summary) return null;
  const reasons: CoachBrief["reasons"] = [];
  for (const r of Array.isArray(b.reasons) ? b.reasons : []) {
    if (!r || typeof r !== "object") continue;
    const title = str((r as Record<string, unknown>).title);
    const detail = str((r as Record<string, unknown>).detail);
    if (title && detail) reasons.push({ title, detail });
  }
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  const byDate = new Map<string, BriefDay>();
  for (const d of Array.isArray(b.week) ? b.week : []) {
    if (!d || typeof d !== "object") continue;
    const r = d as Record<string, unknown>;
    const title = str(r.title);
    if (!isDay(r.date) || !title || byDate.has(r.date)) continue;
    byDate.set(r.date, {
      date: r.date, title, dist_mi: num(r.dist_mi), elev_ft: num(r.elev_ft),
      key: r.key === true, detail: str(r.detail),
    });
  }
  const week = [...byDate.values()].sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
  return { for_date: isDay(b.for_date) ? b.for_date : null, headline, summary, reasons, week };
}

/** The brief's days from `today` on — a brief written on Thursday still
    lists Friday correctly on Friday, it just no longer lists Thursday. */
export function upcomingDays(brief: CoachBrief | null, today: string): BriefDay[] {
  return (brief?.week ?? []).filter((d) => d.date >= today);
}

/**
 * How many calendar days ago the brief's "today" was (0 = it is still that
 * day), or null when that cannot be told. A headline is a call about ONE
 * day, so the view says so when that day has passed.
 *
 * `forDate` is the day the coach wrote for, as a calendar date — preferred,
 * because it needs no timezone. `generatedAt` is the fallback for a brief
 * without the stamp: an instant, bucketed into the BROWSER's local day, which
 * is only right when the browser and the coach machine share a timezone.
 */
export function briefAgeDays(forDate: string | null, generatedAt: string | undefined, now: Date): number | null {
  const today = localDay(now);
  if (forDate && isDay(forDate)) return Math.max(0, dayDiff(forDate, today));
  if (!generatedAt) return null;
  const t = new Date(generatedAt);
  if (Number.isNaN(t.getTime())) return null;
  return Math.max(0, dayDiff(localDay(t), today));
}

/** Abbreviations whose full stop does not end a sentence. */
/* Case-sensitive and short on purpose: with an `i` flag "Ms" also matched
   "41 ms." — a unit that really does end the sentence. */
const NOT_A_STOP = /(?:\b(?:vs|approx|cf|Dr)|\be\.g|\bi\.e)\.$/;

/**
 * The first `n` sentences of the long summary — what the today view shows
 * for a readout written before the brief existed. Capped at `maxChars`, so a
 * summary with no sentence break cannot put the whole readout on the page.
 */
export function leadSentences(summary: string, n = 2, maxChars = 320): string {
  const flat = summary.replace(/\s+/g, " ").trim();
  // a sentence ends at . ! or ? followed by a space and a capital or digit;
  // "32.2 km" and "9:12" have no space after the dot, so they do not split
  const pieces = flat.split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/);
  // …unless the stop belongs to an abbreviation ("vs. 41 ms"): rejoin those
  const sentences: string[] = [];
  for (const piece of pieces) {
    const prev = sentences[sentences.length - 1];
    if (prev != null && NOT_A_STOP.test(prev)) sentences[sentences.length - 1] = `${prev} ${piece}`;
    else sentences.push(piece);
  }
  const lead = sentences.slice(0, n).join(" ");
  const cp = [...lead];
  return cp.length > maxChars ? cp.slice(0, maxChars - 1).join("").trimEnd() + "…" : lead;
}

export type Tone = "good" | "watch" | "warn" | "mute";

/**
 * Training load in words. Each ratio is this week against the average week
 * of the last four (data.ts `acr_*`); the bands match the vitals tiles and
 * the coach's own flags — over 1.5 is a spike, under 0.8 is light.
 *
 * `d28DistMi` is what tells "nothing this week" from "nothing at all":
 * computeCoachFacts reports a ratio of 1 when the four weeks are empty (so
 * an athlete with no runs would read "steady") and 0 when only this week is.
 */
export function loadStanding(acrDist: number, acrElev: number, d28DistMi: number): { label: string; tone: Tone; detail: string } {
  if (!(d28DistMi > 0)) return { label: "No runs yet", tone: "mute", detail: "Nothing recorded in the last four weeks" };
  // compare what is displayed: a ratio shown as "1.50×" must not be called a spike
  const round2 = (v: number) => Math.round(v * 100) / 100;
  const ratios = [
    { which: "Distance", v: acrDist },
    { which: "Climbing", v: acrElev },
  ].filter((r) => !Number.isNaN(r.v) && r.v >= 0).map((r) => ({ ...r, v: Number.isFinite(r.v) ? round2(r.v) : r.v }));
  if (ratios.length === 0) return { label: "No reading", tone: "mute", detail: "The load ratio could not be worked out" };
  const worst = ratios.reduce((a, b) => (b.v > a.v ? b : a));
  const detail = Number.isFinite(worst.v)
    ? `${worst.which} is ${worst.v.toFixed(2)}× your four-week average`
    : `${worst.which} is far above your four-week average`;
  if (worst.v > 1.5) return { label: "Ramping fast", tone: "warn", detail };
  if (worst.v === 0) return { label: "Light week", tone: "watch", detail: "Nothing run in the last 7 days" };
  if (worst.v < 0.8) return { label: "Light week", tone: "watch", detail };
  return { label: "Steady", tone: "good", detail };
}

export type RecoveryStanding =
  | { state: "disconnected" }
  | { state: "stale"; lastDay: string | null; daysAgo: number | null }
  | { state: "fresh"; lastDay: string; daysAgo: number; readiness: number | null; hrv: number | null; sleepS: number | null };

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
  // (a malformed day, or one dated after today, is not a night to trust)
  const recorded = days
    .filter((d) => isDay(d.day) && d.day <= today
      && (d.readiness_score != null || d.avg_hrv != null || d.total_sleep_s != null))
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  const last = recorded[0];
  if (!last) return { state: "stale", lastDay: null, daysAgo: null };
  const daysAgo = dayDiff(last.day, today);
  if (daysAgo > RECOVERY_FRESH_DAYS) return { state: "stale", lastDay: last.day, daysAgo };
  return {
    state: "fresh", lastDay: last.day, daysAgo,
    readiness: last.readiness_score ?? null, hrv: last.avg_hrv ?? null, sleepS: last.total_sleep_s ?? null,
  };
}

/** A calendar snapshot older than this has stopped describing the week. */
export const CALENDAR_STALE_DAYS = 3;

/**
 * One connection that wants the athlete's hands.
 *  - "warn": it WAS connected and has gone quiet — the coach is now working
 *    from old data, and the fix is to sign in again ("reconnect").
 *  - "info": it was never connected — nothing is wrong, the coach just works
 *    without it, and the fix is the first-time setup ("connect").
 */
export type ConnectionNotice = {
  kind: "calendar" | "ring";
  level: "warn" | "info";
  mode: "connect" | "reconnect";
  text: string;
};

/**
 * The connections the athlete has to tend themselves: the calendar first
 * (the coach schedules sessions around it, and a wrong schedule is worse
 * than a missing recovery read), then the ring. Empty when both are live.
 */
export function connectionNotices(input: {
  calendarConnected: boolean; calendarFetchedAt: string | null;
  recovery: RecoveryStanding; now: Date;
}): ConnectionNotice[] {
  const { calendarConnected, calendarFetchedAt, recovery, now } = input;
  const out: ConnectionNotice[] = [];
  if (!calendarConnected) {
    out.push({
      kind: "calendar", level: "info", mode: "connect",
      text: "No calendar is connected, so the coach plans without knowing your schedule.",
    });
  } else {
    // calendar days, like every other "N days" on this view
    const t = calendarFetchedAt ? new Date(calendarFetchedAt) : null;
    const days = !t || Number.isNaN(t.getTime()) ? null : dayDiff(localDay(t), localDay(now));
    if (days == null) {
      // a snapshot that cannot say when it was taken cannot be trusted as current
      out.push({
        kind: "calendar", level: "warn", mode: "reconnect",
        text: "Your calendar has no sync date, so the coach cannot tell whether your schedule is current.",
      });
    } else if (days >= CALENDAR_STALE_DAYS) {
      out.push({
        kind: "calendar", level: "warn", mode: "reconnect",
        text: `Your calendar is ${days} days out of date, so the coach is guessing at your schedule.`,
      });
    }
  }
  if (recovery.state === "disconnected") {
    out.push({
      kind: "ring", level: "info", mode: "connect",
      text: "No ring is connected, so the coach has no recovery read.",
    });
  } else if (recovery.state === "stale") {
    out.push({
      kind: "ring", level: "warn", mode: "reconnect",
      text: recovery.daysAgo != null
        ? `Your ring has recorded nothing for ${recovery.daysAgo} days, so the coach has no recovery read.`
        : "Your ring is connected but has recorded no nights, so the coach has no recovery read.",
    });
  }
  return out;
}
