// The long readout's size limits — the backstop behind the prompt.
//
// The prompt (coach-prompt.mjs, "For length") asks the agent for a short
// summary, a few one-sentence bullets, and outline-only key sessions for the
// later plan weeks. This module holds the same numbers so the two cannot
// drift, caps what can be capped without rewriting the agent's prose (the
// NUMBER of bullets), and reports the rest. Text is never cut here: a
// sentence chopped mid-clause reads worse than a long one, so over-length
// prose is surfaced as a warning in the coach log, where a prompt that has
// stopped holding the line shows up.

export const READOUT_LIMITS = Object.freeze({
  summaryWords: 90,
  watchOuts: 3,
  watchOutWords: 20,
  recommendations: 4,
  recommendationWords: 30,
  /** key_session, this week and next */
  nearKeyWords: 40,
  /** key_session, the four later weeks: an outline */
  laterKeyWords: 15,
  /** prose runs long before it is worth a warning */
  slack: 1.25,
});

const words = (v) => (typeof v === "string" ? v.trim().split(/\s+/).filter(Boolean).length : 0);
const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()) : []);

/**
 * Cap the readout's bullet lists in place and report what ran long.
 *
 * @param {object} payload the readout about to be written to coach.json
 * @param {{currentWeek?: number|null}} [opts] the block's current week, to
 *   tell this week and next (full key_session) from the later, outline weeks
 * @returns {string[]} warnings, one per field over its limit (empty when clean)
 */
export function capReadout(payload, { currentWeek = null } = {}) {
  const L = READOUT_LIMITS;
  const warnings = [];
  const over = (n, max) => n > Math.round(max * L.slack);

  const n = words(payload.summary);
  if (over(n, L.summaryWords)) warnings.push(`summary is ${n} words (limit ${L.summaryWords})`);

  for (const [key, max, wordMax] of [
    ["watch_outs", L.watchOuts, L.watchOutWords],
    ["recommendations", L.recommendations, L.recommendationWords],
  ]) {
    if (!Array.isArray(payload[key])) continue;
    const items = strings(payload[key]);
    if (items.length > max) warnings.push(`${key}: kept the first ${max} of ${items.length}`);
    payload[key] = items.slice(0, max);
    const long = payload[key].filter((t) => over(words(t), wordMax)).length;
    if (long) warnings.push(`${key}: ${long} item${long === 1 ? "" : "s"} over ${wordMax} words`);
  }

  if (Array.isArray(payload.plan_blocks)) {
    const first = Number.isFinite(currentWeek) ? currentWeek
      : Math.min(...payload.plan_blocks.map((b) => Number(b?.wk)).filter(Number.isFinite));
    for (const b of payload.plan_blocks) {
      const wk = Number(b?.wk);
      if (!Number.isFinite(wk)) continue;
      const max = wk - first <= 1 ? L.nearKeyWords : L.laterKeyWords;
      const k = words(b.key_session);
      if (over(k, max)) warnings.push(`plan week ${wk}: key_session is ${k} words (limit ${max})`);
    }
  }
  return warnings;
}
