// The coach's short brief — the "today" view's whole diet.
//
// The readout's `summary` is 150-250 words of numbers; the today view wants a
// headline, two sentences and one line per day. The agent writes both in the
// same turn (see the "brief" block in coach-prompt.mjs) and this module is the
// gate between what it wrote and coach.json: the dashboard renders the brief
// without re-validating it, so anything malformed is dropped HERE — a missing
// brief is a state the today view already handles (it falls back to the long
// summary), a half-valid one is not.

export const BRIEF_LIMITS = Object.freeze({
  headline: 80,
  summary: 400,
  reasons: 4,
  reasonTitle: 60,
  reasonDetail: 240,
  days: 7,
  dayTitle: 60,
  dayDetail: 400,
});

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const text = (v, max) => {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  if (!t) return null;
  // by code point, so a cut never lands inside a surrogate pair
  const cp = [...t];
  return cp.length > max ? cp.slice(0, max - 1).join("").trimEnd() + "…" : t;
};

/** A real calendar day, not just the right shape ("2026-02-31" is refused). */
const isDay = (v) => {
  if (typeof v !== "string" || !ISO_DAY.test(v)) return false;
  const d = new Date(v + "T00:00:00Z");
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

const amount = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/**
 * The agent's `brief`, cleaned — or null when it is not usable.
 *
 * Usable means a headline and a summary. Reasons and days are each kept
 * item by item: one bad row costs that row, not the brief.
 *
 * `today` is the day the brief was written FOR (facts.today, the coach
 * machine's local date). With it, days before today are dropped BEFORE the
 * seven-day cap — an agent that prepends yesterday would otherwise push the
 * last real day off the end — and the day is stamped on the brief as
 * `for_date`, so the view can tell how old the call is without guessing a
 * timezone from `generated_at`.
 *
 * @param {unknown} raw the `brief` key of the agent's JSON
 * @param {{today?: string}} [opts]
 * @returns {{for_date: string|null, headline: string, summary: string,
 *   reasons: {title: string, detail: string}[],
 *   week: {date: string, title: string, dist_mi: number|null, elev_ft: number|null, key: boolean, detail: string|null}[]} | null}
 */
export function normalizeBrief(raw, { today } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const headline = text(raw.headline, BRIEF_LIMITS.headline);
  const summary = text(raw.summary, BRIEF_LIMITS.summary);
  if (!headline || !summary) return null;

  const reasons = [];
  for (const r of Array.isArray(raw.reasons) ? raw.reasons : []) {
    if (reasons.length >= BRIEF_LIMITS.reasons) break;
    if (!r || typeof r !== "object") continue;
    const title = text(r.title, BRIEF_LIMITS.reasonTitle);
    const detail = text(r.detail, BRIEF_LIMITS.reasonDetail);
    if (title && detail) reasons.push({ title, detail });
  }

  const byDate = new Map();
  for (const d of Array.isArray(raw.week) ? raw.week : []) {
    if (!d || typeof d !== "object" || !isDay(d.date) || byDate.has(d.date)) continue;
    const title = text(d.title, BRIEF_LIMITS.dayTitle);
    if (!title) continue;
    byDate.set(d.date, {
      date: d.date,
      title,
      dist_mi: amount(d.dist_mi),
      elev_ft: amount(d.elev_ft),
      key: d.key === true,
      detail: text(d.detail, BRIEF_LIMITS.dayDetail),
    });
  }
  const forDate = isDay(today) ? today : null;
  const week = [...byDate.values()]
    .filter((d) => forDate == null || d.date >= forDate)
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .slice(0, BRIEF_LIMITS.days);

  return { for_date: forDate, headline, summary, reasons, week };
}

/**
 * Put the cleaned brief on the coach.json payload — or make sure there is
 * none. The payload is built by spreading the agent's whole JSON, so an
 * unusable `brief` is already ON it and has to be removed, not just skipped.
 *
 * @param {Record<string, unknown>} payload mutated in place
 * @param {unknown} rawBrief the agent's `brief`
 * @param {string} [today] the day the readout was written for
 */
export function attachBrief(payload, rawBrief, today) {
  const brief = normalizeBrief(rawBrief, { today });
  if (brief) payload.brief = brief;
  else delete payload.brief;
  return payload;
}
