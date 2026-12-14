import { useMemo } from "react";
import { useTerminalHints } from "../account/useGate";
import { useStrava, useMeasuredWidth, useUnits } from "../data";
import { SectionTag } from "../atoms";
import { useRacePlan } from "./useRacePlan";
import { useClimbs, useRaceResult } from "./useRaceData";
import { BIAS_WORTH_ACTING_ON, HIGH_ALTITUDE_MARGIN_FT, calibrate, type Band, type Flag } from "./calibration";
import { fmtElapsed } from "./pacing";
import { Disclose } from "./Disclose";
import { GOAL_TONE, goalStanding, inputsVerdict, type Tone } from "./planFacts";
import { fmtSpan } from "./planBits";
import { ALTITUDE_THRESHOLD_FT } from "./altitude";

/* ------------------------------------------------------------------ */
/*  Model check — how much to trust the number above.                  */
/*                                                                    */
/*  The planner prints best / expected / worst and a goal, and it is   */
/*  not obvious how they relate: an expected time SLOWER than the goal */
/*  reads like a contradiction rather than what it is (the goal is an  */
/*  aspiration sitting between best and expected). So show the band    */
/*  and put the goal on it.                                            */
/*                                                                    */
/*  Then the harder question — is the fit itself any good? It is least */
/*  squares, so it is unbiased across its own training set by          */
/*  construction and the headline residual proves nothing. The         */
/*  back-test in calibration.ts looks for bias per band instead, and   */
/*  in particular at the distance the projection actually reads from.  */
/* ------------------------------------------------------------------ */

const SEV: Record<Flag["severity"], string> = {
  ok: "var(--pine)",
  watch: "var(--lamp)",
  warn: "var(--ember)",
};

/** Signed error bar: negative (faster than predicted) left, positive right. */
function ErrBar({ pct, max }: { pct: number; max: number }) {
  if (!Number.isFinite(pct)) return <div style={{ height: 8 }} />;
  const half = Math.max(1, max);
  const frac = Math.max(-1, Math.min(1, pct / half));
  const w = Math.abs(frac) * 50;
  const slow = pct > 0;
  return (
    <div style={{ position: "relative", height: 8, background: "var(--night-deep)", border: "1px solid var(--edge)" }}>
      <div style={{ position: "absolute", left: "50%", top: 0, bottom: 0, width: 1, background: "var(--edge-bright)" }} />
      <div
        style={{
          position: "absolute", top: 1, bottom: 1,
          left: slow ? "50%" : `${50 - w}%`,
          width: `${w}%`,
          background: slow ? "var(--ember)" : "var(--creek)",
          opacity: 0.75,
        }}
      />
    </div>
  );
}

/** Below this many runs a median is an anecdote; the row renders dimmed so a
    band of 3 cannot carry the same visual authority as a band of 37. */
const THIN_BAND_N = 8;

function BandRow({ b, max }: { b: Band; max: number }) {
  const thin = b.n < THIN_BAND_N;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "88px 30px 1fr 52px", gap: 8, alignItems: "center", padding: "3px 0", opacity: thin ? 0.55 : 1 }}
      title={thin ? `${b.n} runs — too few to weigh heavily` : undefined}>
      <span style={{ fontSize: 11.5, color: "var(--mist-dim)" }}>{b.label}</span>
      <span className="numerals" style={{ fontSize: 10, color: thin ? "var(--lamp)" : "var(--mist-mute)" }}>n{b.n}</span>
      <ErrBar pct={b.median_err_pct} max={max} />
      <span className="numerals" style={{ fontSize: 11, textAlign: "right", color: Math.abs(b.median_err_pct) >= 3 ? "var(--lamp)" : "var(--mist-dim)" }}>
        {b.median_err_pct >= 0 ? "+" : ""}{b.median_err_pct.toFixed(1)}%
      </span>
    </div>
  );
}

/** best — expected — worst as a scale, with the goal — and, once the race has
    been run, the actual finish — marked on it. */
function Band3({ best, avg, worst, goal, actual = null }: {
  best: number; avg: number; worst: number; goal: number | null; actual?: number | null;
}) {
  const { ref, width } = useMeasuredWidth();
  const lo = Math.min(best, goal ?? best, actual ?? best);
  const hi = Math.max(worst, goal ?? worst, actual ?? worst);
  const span = hi - lo || 1;
  const x = (h: number) => ((h - lo) / span) * 100;
  const H = 54;
  if (width < 60) return <div ref={ref} style={{ height: H }} />;
  const goalInside = goal != null && goal >= best && goal <= worst;
  return (
    <div ref={ref}>
      <svg viewBox={`0 0 100 ${H}`} preserveAspectRatio="none" style={{ display: "block", width: "100%", height: H }}>
        <rect x={x(best)} y={20} width={Math.max(0.4, x(worst) - x(best))} height={8} fill="var(--lamp)" opacity={0.18} />
        <rect x={x(best)} y={20} width={Math.max(0.4, x(avg) - x(best))} height={8} fill="var(--lamp)" opacity={0.28} />
        {([["best", best, "var(--pine)"], ["expected", avg, "var(--lamp)"], ["worst", worst, "var(--ember)"]] as const).map(([, h, c], i) => (
          <rect key={i} x={x(h) - 0.15} y={16} width={0.3} height={16} fill={c} />
        ))}
        {goal != null && (
          <rect x={x(goal) - 0.15} y={10} width={0.3} height={28} fill="var(--creek)" strokeDasharray="2 2" />
        )}
        {/* what actually happened: full height, solid, the loudest mark on the
            scale — every other tick is a prediction */}
        {actual != null && (
          <rect x={x(actual) - 0.25} y={4} width={0.5} height={40} fill="var(--mist)" />
        )}
      </svg>
      {/* Labels are pinned to the same scale as the ticks, not spread with
          space-between — those only coincide while `expected` happens to be
          the band midpoint. Anchors then get a one-pass separation sweep: a
          tight fit (small residStd) puts best and expected a fraction of a
          percent apart, where tick-exact anchors overlap the text. Ticks stay
          exact; only the words move. */}
      <div style={{ position: "relative", height: 14, marginTop: -6, fontSize: 10 }}>
        {(() => {
          const items = ([["best", best, "var(--pine)"], ["expected", avg, "var(--lamp)"], ["worst", worst, "var(--ember)"]] as const)
            .map(([label, h, c]) => ({ label, h, c, anchor: x(h), text: `${label} ${fmtElapsed(h)}` }));
          // Required separation is between text EDGES, not anchors: the first
          // label extends right of its anchor, the middle both ways, the last
          // left — so each adjacent pair needs (right-extent of the left one +
          // left-extent of the right one), estimated from character count
          // (10px monospace ≈ 6.1 px/char) and converted to % of the measured
          // width. A uniform anchor gap overlapped by exactly the anchoring
          // asymmetry on narrow panels.
          const pxW = (t: string) => t.length * 6.1;
          const rightExtent = (i: number) => (i === 0 ? pxW(items[i].text) : i === items.length - 1 ? 0 : pxW(items[i].text) / 2);
          const leftExtent = (i: number) => (i === 0 ? 0 : i === items.length - 1 ? pxW(items[i].text) : pxW(items[i].text) / 2);
          const gapPct = (i: number) => ((rightExtent(i) + leftExtent(i + 1) + 6) / Math.max(1, width)) * 100;
          // sweep left→right pushing labels right, then clamp the tail back
          // inside and sweep right→left so the whole cluster stays on-panel
          for (let i = 1; i < items.length; i++) {
            items[i].anchor = Math.max(items[i].anchor, items[i - 1].anchor + gapPct(i - 1));
          }
          items[items.length - 1].anchor = Math.min(items[items.length - 1].anchor, 100);
          for (let i = items.length - 2; i >= 0; i--) {
            items[i].anchor = Math.min(items[i].anchor, items[i + 1].anchor - gapPct(i));
          }
          items[0].anchor = Math.max(items[0].anchor, 0);
          return items.map(({ label, h, c, anchor }, i) => (
            <span
              key={label}
              className="numerals"
              style={{
                position: "absolute", top: 0, color: c, whiteSpace: "nowrap",
                left: `${anchor}%`,
                // clamp the end labels inward so neither runs off the panel
                transform: i === 0 ? "translateX(0)" : i === items.length - 1 ? "translateX(-100%)" : "translateX(-50%)",
              }}
            >
              {label} {fmtElapsed(h)}
            </span>
          ));
        })()}
      </div>
      {actual != null && (
        <div style={{ fontSize: 11.5, color: "var(--mist-dim)", lineHeight: 1.6, marginTop: 8 }}>
          You finished in <span className="numerals" style={{ color: "var(--mist)" }}>{fmtElapsed(actual)}</span>{" "}
          {actual < best
            ? <>— <strong style={{ color: "var(--pine)" }}>faster than the best case</strong> this model can produce, {fmtElapsed(best - actual)} under it. The projection was built from training that did not know what you had.</>
            : actual > worst
            ? <>— <strong style={{ color: "var(--ember)" }}>slower than the worst case</strong>, {fmtElapsed(actual - worst)} past it. Something the model does not carry — heat, altitude, stomach, a bad night — cost more than its spread allows for.</>
            : Math.abs(actual - avg) < 1 / 120
            ? <>— <strong style={{ color: "var(--mist)" }}>on</strong> the expected case.</>
            : actual < avg
            ? <>— inside the band, {fmtElapsed(avg - actual)} <strong style={{ color: "var(--pine)" }}>faster than expected</strong>.</>
            : <>— inside the band, {fmtElapsed(actual - avg)} <strong style={{ color: "var(--ember)" }}>slower than expected</strong>.</>}
        </div>
      )}
      {goal != null && (
        <div style={{ fontSize: 11.5, color: "var(--mist-dim)", lineHeight: 1.6, marginTop: 8 }}>
          Your goal of <span className="numerals" style={{ color: "var(--creek)" }}>{fmtElapsed(goal)}</span>{" "}
          {goalInside
            // inside the band, but WHICH side of expected changes the whole
            // sentence — fmtElapsed(avg - goal) on a goal slower than expected
            // rendered a garbled negative ("-2h 44m faster than expected")
            ? Math.abs(goal - avg) < 1 / 120
              // within 30s of expected — "0h 00m faster, not the expected
              // case" would contradict itself
              ? <>sits <strong style={{ color: "var(--mist)" }}>on</strong> the expected case — the model's median outcome is your target.</>
              : goal < avg
              ? <>sits <strong style={{ color: "var(--mist)" }}>inside</strong> the band, {fmtElapsed(avg - goal)} faster than expected — reachable, but it is not the expected case. An expected time slower than your goal is the model disagreeing with your target, not an error.</>
              : <>sits <strong style={{ color: "var(--mist)" }}>inside</strong> the band, {fmtElapsed(goal - avg)} <strong style={{ color: "var(--pine)" }}>slower than expected</strong> — the model thinks you beat it in the median case.</>
            : goal < best
            ? <>is <strong style={{ color: "var(--ember)" }}>faster than the best case</strong> this model can produce. Nothing in your training data supports it.</>
            : <>is <strong style={{ color: "var(--mist)" }}>slower than the worst case</strong> — you have it comfortably.</>}
        </div>
      )}
    </div>
  );
}

export function ModelCheck() {
  const hints = useTerminalHints() === true;
  const u = useUnits();
  const { course, proj, fit, paceGrade, settings, panels, raceConfig, physiology, acclimation } = useRacePlan();
  const alt = proj?.altitude ?? null;
  const { activities } = useStrava();
  // climbs.json carries one number per run the back-test needs and nothing
  // else does: the run's distance-weighted mean elevation, lifted out of the
  // gitignored stream cache by scripts/sync-streams.mjs.
  const { climbs } = useClimbs();
  // Where the acclimation day count came from — the same three words the
  // planner prints, because the two panels must not disagree about whether a
  // number was measured or assumed.
  const acclimSource =
    acclimation.source === "calendar" ? `from your calendar${acclimation.event ? `: ${acclimation.event}` : ""}`
    : acclimation.source === "override" ? "your manual override"
    : "assumed — nothing on the calendar matched";
  const meanElevationFtById = useMemo(() => {
    const m: Record<string, number> = {};
    for (const e of climbs?.activity_elevations ?? []) {
      if (Number.isFinite(e?.mean_ele_ft)) m[String(e.activity_id)] = e.mean_ele_ft;
    }
    return m;
  }, [climbs]);
  // An archived race puts its real finish on the band it was projected into.
  // Only a finish: a DNF has no time to compare, and saying so is the race
  // view's job, not this scale's.
  const { result } = useRaceResult(raceConfig?.status === "archived" ? raceConfig.slug : null);
  const actualFinishH = result?.status === "finished" ? result.finish_h : null;

  const cal = useMemo(
    () => calibrate({
      fit, course, activities, gradeCurve: paceGrade,
      currentCalibrationPct: settings.calibration,
      meanElevationFtById,
      homeElevationFt: physiology.home_elevation_ft,
      currentAltitudePct: settings.altitude,
    }),
    [fit, course, activities, paceGrade, settings.calibration, meanElevationFtById,
     physiology.home_elevation_ft, settings.altitude],
  );

  if (!proj || !cal) return null;
  if (!panels.model_check) return null;

  const maxErr = Math.max(
    5,
    ...cal.by_distance.map((b) => Math.abs(b.median_err_pct)),
    ...cal.by_vert.map((b) => Math.abs(b.median_err_pct)),
  );
  const anchor = cal.anchor_bias_pct;
  const pct = (n: number) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;

  /* Each check leads with its answer; the chart, table and reasoning that
     back it are one click down. Nothing the old panel printed is gone. */
  const goal = goalStanding(proj.finish_h, proj.goal_h);
  const range = `${fmtElapsed(proj.finish_h.best)} to ${fmtElapsed(proj.finish_h.worst)}`;
  const goalVerdict =
    goal.kind === "none" ? <>The model puts your finish between {range}, most likely {fmtElapsed(proj.finish_h.avg)}.</>
    : goal.kind === "faster-than-best" ? <>Your {fmtElapsed(proj.goal_h!)} goal is {fmtSpan(goal.byH)} faster than the model's best case.</>
    : goal.kind === "on-expected" ? <>Your {fmtElapsed(proj.goal_h!)} goal sits on the expected finish.</>
    : goal.kind === "ahead-of-expected" ? <>Your {fmtElapsed(proj.goal_h!)} goal is inside the range, {fmtSpan(goal.byH)} ahead of expected.</>
    : goal.kind === "behind-expected" ? <>Your {fmtElapsed(proj.goal_h!)} goal is inside the range, {fmtSpan(goal.byH)} behind expected.</>
    : <>Your {fmtElapsed(proj.goal_h!)} goal is {fmtSpan(goal.byH)} slower than the model's worst case.</>;

  const fitActionable = anchor != null && Math.abs(anchor) >= BIAS_WORTH_ACTING_ON;
  const fitVerdict =
    anchor == null ? <>No runs near the reference distance to test the model against yet.</>
    : fitActionable
      ? <>The model is {anchor > 0 ? "optimistic" : "pessimistic"}: you run {Math.abs(anchor).toFixed(1)}% {anchor > 0 ? "slower" : "faster"} than it predicts on long runs.</>
      : <>The model is tracking you: long runs come in {pct(anchor)} against its prediction.</>;

  const altShown = alt != null && alt.max_seg_ele_ft > ALTITUDE_THRESHOLD_FT;
  const altOff = alt != null && (alt.pct <= 0 || alt.max_penalty <= 0);
  const altTone: Tone = alt?.home_assumed && !altOff ? "warn" : altOff || cal.altitude.status === "calibrated" ? "watch" : "info";
  const altVerdict = !alt ? null
    : altOff ? <>Altitude is switched off. At 100% it would add {fmtElapsed(alt.added_h_at_full)}.</>
    : alt.home_assumed ? <>Altitude adds {fmtElapsed(alt.added_h)}, measured from sea level because no home elevation is set.</>
    : cal.altitude.status === "calibrated"
      ? <>Altitude adds {fmtElapsed(alt.added_h)}. Your own high runs suggest {cal.altitude.suggested_altitude_pct}% of the curve; you have it at {alt.pct}%.</>
      : <>Altitude adds {fmtElapsed(alt.added_h)} to the expected finish.</>;

  const inputs = inputsVerdict(cal.flags);

  return (
    <section>
      <SectionTag right={
        <span className="eyebrow numerals" style={{ fontSize: 9 }}>
          {cal.runs.length} runs back-tested
        </span>
      }>
        model check
      </SectionTag>

      <div className="panel notch">

        {/* ---- where the goal sits ---- */}
        <Disclose tone={GOAL_TONE[goal.kind]} verdict={goalVerdict} more="see the range">
          <div>
            <span className="eyebrow" style={{ fontSize: 8.5, display: "block", marginBottom: 8 }}>projection band</span>
            <Band3 best={proj.finish_h.best} avg={proj.finish_h.avg} worst={proj.finish_h.worst} goal={proj.goal_h} actual={actualFinishH} />
          </div>
        </Disclose>

        {/* ---- is the fit any good ---- */}
        <Disclose tone={anchor == null ? "info" : fitActionable ? "watch" : "ok"} verdict={fitVerdict} more="see the back-test">
          {/* ---- the number that actually propagates ---- */}
          {anchor != null && (
            <div>
            <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--mist)" }}>
                Anchor-band bias{" "}
                <span className="numerals" style={{ color: Math.abs(anchor) >= BIAS_WORTH_ACTING_ON ? "var(--lamp)" : "var(--pine)" }}>
                  {anchor >= 0 ? "+" : ""}{anchor.toFixed(1)}%
                </span>
              </span>
              <span className="eyebrow numerals" style={{ fontSize: 9, color: cal.anchor_n < THIN_BAND_N ? "var(--lamp)" : undefined }}>
                n{cal.anchor_n} · {u.dist(cal.anchor_lo_mi, 0)}–{u.dist(cal.anchor_hi_mi, 0)} {u.distUnit}{cal.anchor_n < THIN_BAND_N ? " · thin sample" : ""}
              </span>
            </div>
            <p style={{ fontSize: 11.5, color: "var(--mist-dim)", lineHeight: 1.6, margin: "6px 0 0", maxWidth: "72ch" }}>
              The projection evaluates its fitness pace at a single {u.dist(cal.d_ref_mi, 0)} {u.distUnit} reference point; past it the
              slowdown comes from the fatigue curve and your restraint setting. This band is the held-out check
              on how the model behaves around that point, so error here scales into the race time.{" "}
              {Math.abs(anchor) < BIAS_WORTH_ACTING_ON
                ? <>At {anchor >= 0 ? "+" : ""}{anchor.toFixed(1)}% it is inside the noise of {cal.anchor_n} held-out runs — the fit is
                    tracking you here, and your {settings.calibration}% calibration sits on top of it as a deliberate
                    race-day margin rather than a correction for anything measured.</>
                : <>That is large enough to matter. {cal.suggested_calibration_pct != null
                    ? <>Folding it into calibration would mean <span className="numerals" style={{ color: "var(--lamp)" }}>{cal.suggested_calibration_pct}%</span> instead
                       of the {settings.calibration}% set now — your call, the planner will not change it for you.</>
                    : null}</>}
            </p>
            </div>
          )}
          <div>
            <span className="eyebrow" style={{ fontSize: 8.5, display: "block", marginBottom: 4 }}>
              back-test · median error by distance
            </span>
          <p style={{ fontSize: 11.5, color: "var(--mist-mute)", lineHeight: 1.55, margin: "0 0 8px", maxWidth: "72ch" }}>
            Each run is predicted by a model refit <em>without</em> that run (leave-one-out), then compared to
            what you actually ran — an in-sample test would flatter the fit most exactly in the long-run band
            it weights hardest.{" "}
            <span style={{ color: "var(--ember)" }}>Positive = you ran slower</span> than predicted;{" "}
            <span style={{ color: "var(--creek)" }}>negative = faster</span>. Dimmed rows are too thin to weigh heavily.
          </p>
            {cal.by_distance.map((b) => <BandRow key={b.label} b={b} max={maxErr} />)}
          </div>
          <div>
            <span className="eyebrow" style={{ fontSize: 8.5, display: "block", marginBottom: 6 }}>by climb rate</span>
            {cal.by_vert.map((b) => <BandRow key={b.label} b={b} max={maxErr} />)}
          </div>
          {/* ---- the long efforts, named ---- */}
          {cal.long_cohort.length > 0 && (
            <div>
              <span className="eyebrow" style={{ fontSize: 8.5, display: "block", marginBottom: 6 }}>
                longest efforts · predicted vs actual
              </span>
            <div style={{ overflowX: "auto" }}>
              <div style={{ minWidth: 460 }}>
                {/* date+title alone collides on a double-run day with Strava's
                    default titles; distance disambiguates the realistic cases */}
                {[...cal.long_cohort].sort((a, b) => b.distance_mi - a.distance_mi).slice(0, 6).map((r, i) => (
                  <div key={`${r.date}-${r.title}-${r.distance_mi}-${i}`} style={{ display: "grid", gridTemplateColumns: "74px 56px 62px 1fr 52px", gap: 8, alignItems: "baseline", padding: "3px 0", borderBottom: "1px dotted var(--edge)" }}>
                    <span className="numerals" style={{ fontSize: 10.5, color: "var(--mist-mute)" }}>{r.date}</span>
                    <span className="numerals" style={{ fontSize: 11.5, color: "var(--mist)" }}>{u.dist(r.distance_mi, 1)} {u.distUnit}</span>
                    <span className="numerals" style={{ fontSize: 10.5, color: "var(--mist-mute)" }}>{u.system === "metric" ? `${Math.round(r.vert_ft_per_mi * 0.3048 / 1.609344)} m/km` : `${Math.round(r.vert_ft_per_mi)} ft/mi`}</span>
                    <span style={{ fontSize: 11.5, color: "var(--mist-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.title}</span>
                    <span className="numerals" style={{ fontSize: 11.5, textAlign: "right", color: r.err_pct > 0 ? "var(--ember)" : "var(--creek)" }}>
                      {r.err_pct >= 0 ? "+" : ""}{r.err_pct.toFixed(1)}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
            </div>
          )}
        </Disclose>

        {/* ---- altitude: how much of the band it is, and whether the curve
            fits THIS athlete. Shown only where the model does something: on
            a course that never reaches the threshold there is nothing to
            report. ---- */}
        {altShown && alt && (
          <Disclose tone={altTone} verdict={altVerdict} more="why">
            <div>
            <p style={{ fontSize: 11.5, color: "var(--mist-dim)", lineHeight: 1.55, margin: 0, maxWidth: "72ch" }}>
              {alt.pct <= 0 || alt.max_penalty <= 0 ? (
                <>
                  <strong>Altitude is modeled, and you have it switched off.</strong>{" "}
                  This course spends {u.dist(alt.miles_above_threshold, 0)} {u.distUnit} above{" "}
                  {u.elev(ALTITUDE_THRESHOLD_FT)} {u.elevUnit} and peaks at a{" "}
                  {u.elev(alt.max_seg_ele_ft)} {u.elevUnit} segment; at 100% the model would add{" "}
                  {fmtElapsed(alt.added_h_at_full)} to the expected finish. The three numbers above are a
                  lowland-equivalent projection until you turn the altitude slider back up.
                </>
              ) : (
                <>
                  <strong>Altitude adds {fmtElapsed(alt.added_h)}</strong> to the expected finish
                  — that much of the band above is thin air, not fitness.{" "}
                  {u.dist(alt.miles_above_threshold, 0)} {u.distUnit} of this course sit above{" "}
                  {u.elev(ALTITUDE_THRESHOLD_FT)} {u.elevUnit}, and the highest segment averages{" "}
                  {u.elev(alt.max_seg_ele_ft)} {u.elevUnit}, where the model charges{" "}
                  +{(alt.max_penalty * 100).toFixed(1)}% on pace.{" "}
                  {alt.home_assumed
                    ? <><strong style={{ color: "var(--ember)" }}>Measured from sea level</strong> — nobody has told the
                        planner where you live, so this is the worst case. Set your home elevation in settings →
                        athlete and the penalty is measured from there instead.</>
                    : <>Measured from your {u.elev(alt.home_ft)} {u.elevUnit} home elevation
                        {alt.acclimation_days > 0
                          ? <>, with {alt.acclimation_days} day{alt.acclimation_days === 1 ? "" : "s"} of acclimation credited ({acclimSource}).</>
                          : <>, with no acclimation credited ({acclimSource}) — this is the fly-in-and-run case.</>}</>}
                  {alt.pct !== 100 && <> The altitude slider is at {alt.pct}%, so this is {alt.pct > 100 ? "more" : "less"} than
                    the published curve asks for.</>}
                </>
              )}
            </p>
            </div>
            <div>
            <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--mist)" }}>
                Altitude calibration{" "}
                <span className="numerals" style={{ color: cal.altitude.status === "calibrated" ? "var(--lamp)" : "var(--mist-mute)" }}>
                  {cal.altitude.status === "calibrated"
                    ? `${cal.altitude.suggested_altitude_pct}%`
                    : "uncalibrated"}
                </span>
              </span>
              <span className="eyebrow numerals" style={{ fontSize: 9, color: cal.altitude.n < cal.altitude.min_n ? "var(--lamp)" : undefined }}>
                n{cal.altitude.n} of {cal.altitude.min_n}
                {cal.altitude.threshold_ft != null && <> · above {u.elev(cal.altitude.threshold_ft)} {u.elevUnit}</>}
              </span>
            </div>
            <p style={{ fontSize: 11.5, color: "var(--mist-dim)", lineHeight: 1.6, margin: "6px 0 0", maxWidth: "72ch" }}>
              {/* The label is written in calibration.ts so the same sentence
                  is available to anything else that reports this. Its one state
                  that names a command is reworded behind the accounts gate. */}
              {!hints && cal.altitude.status === "no-elevations"
                ? "uncalibrated — no per-activity elevations yet. Resync from the top bar; if none arrive, check Strava in Settings → Connections."
                : cal.altitude.label}
              {cal.altitude.status === "calibrated" && (
                <>
                  {" "}The baseline is a pacing fit over your runs <em>below</em> that line only, so each high run is
                  predicted out of sample. It cannot separate thin air from the rockier, colder ground that usually
                  comes with it, so read {cal.altitude.suggested_altitude_pct}% as an upper bound — and set it
                  yourself if you agree; nothing here moves the slider for you.
                  {cal.altitude.suggestion_clamped && <> (The raw ratio landed outside the slider's range and has been clamped.)</>}
                </>
              )}
              {cal.altitude.status === "no-home" && (
                <> Until then the projection measures the penalty from sea level, which is the worst case for it.</>
              )}
              {cal.altitude.status === "uncalibrated" && cal.altitude.home_ft != null && (
                <> A run counts once its distance-weighted mean elevation is {u.elev(HIGH_ALTITUDE_MARGIN_FT)} {u.elevUnit} above
                  your {u.elev(cal.altitude.home_ft)} {u.elevUnit} home — the projection keeps using the published curve at{" "}
                  {settings.altitude}% meanwhile.</>
              )}
            </p>
            {cal.altitude.runs.length > 0 && (
              // Horizontal scroll INSIDE this block, not a page-wide overflow:
              // 74+56+72+100px of fixed columns + 4×8px gaps is 334px before
              // the title column even gets a character, which blows past a
              // 320px phone's content width on its own. The "longest efforts"
              // table below this one already learned that lesson (its own
              // overflowX: auto wrapper) — this block just never got it
              // (round 4 finding 7).
              <div style={{ marginTop: 8, overflowX: "auto" }}>
                <div style={{ minWidth: 400 }}>
                  {[...cal.altitude.runs].slice(0, 6).map((r, i) => (
                    <div key={`${r.date}-${r.title}-${i}`} style={{ display: "grid", gridTemplateColumns: "74px 56px 72px 1fr 100px", gap: 8, alignItems: "baseline", padding: "3px 0", borderBottom: "1px dotted var(--edge)" }}>
                      <span className="numerals" style={{ fontSize: 10.5, color: "var(--mist-mute)" }}>{r.date}</span>
                      <span className="numerals" style={{ fontSize: 11.5, color: "var(--mist)" }}>{u.dist(r.distance_mi, 1)} {u.distUnit}</span>
                      <span className="numerals" style={{ fontSize: 10.5, color: "var(--mist-mute)" }}>{u.elev(r.mean_ele_ft)} {u.elevUnit}</span>
                      <span style={{ fontSize: 11.5, color: "var(--mist-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.title}</span>
                      <span className="numerals" style={{ fontSize: 11.5, textAlign: "right", color: r.err_pct > 0 ? "var(--ember)" : "var(--creek)" }}>
                        {r.err_pct >= 0 ? "+" : ""}{r.err_pct.toFixed(1)}% <span style={{ color: "var(--mist-mute)" }}>/ +{r.modeled_pct.toFixed(1)}%</span>
                      </span>
                    </div>
                  ))}
                </div>
                <span className="eyebrow" style={{ fontSize: 8.5, color: "var(--mist-mute)", display: "block", marginTop: 4 }}>
                  observed vs modeled, per run
                </span>
              </div>
            )}
            </div>
          </Disclose>
        )}

        {/* ---- inputs still current? ---- */}
        <Disclose tone={inputs.tone}
          verdict={<>{inputs.tone === "ok" ? "The inputs are current: " : "Check the inputs: "}{inputs.labels.join(", ")}.</>}
          more="all inputs">
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {cal.flags.map((f) => (
              <div key={f.id} style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
                <span style={{ width: 5, height: 5, flex: "0 0 auto", background: SEV[f.severity], transform: "rotate(45deg)", marginTop: 5 }} />
                <div>
                  <span style={{ fontSize: 12, color: f.severity === "ok" ? "var(--mist-dim)" : "var(--mist)" }}>{f.label}</span>
                  {f.detail && (
                    <span style={{ fontSize: 11, color: "var(--mist-mute)", display: "block", lineHeight: 1.5, maxWidth: "72ch" }}>{f.detail}</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </Disclose>
      </div>
    </section>
  );
}
