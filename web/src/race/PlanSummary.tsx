import { useRacePlan } from "./useRacePlan";
import { fmtElapsed, raceClockHM } from "./pacing";
import { GOAL_TONE, goalStanding, nightSummary, tightestCutoffs } from "./planFacts";
import { TONE, fmtMargin, fmtSpan, marginColor } from "./planBits";

/* ------------------------------------------------------------------ */
/*  The plan's answer first: when you finish, then the three things    */
/*  worth knowing before reading a single station row — how the goal   */
/*  compares, which cutoff is tight, how long the night is.            */
/* ------------------------------------------------------------------ */

export function PlanSummary() {
  const { proj, race, sun, features } = useRacePlan();
  if (!proj) return null;

  const goal = goalStanding(proj.finish_h, proj.goal_h);
  const cutoffs = tightestCutoffs(proj.stations.map((sp) => ({
    name: sp.station.name, marginH: sp.cutoff_margin_h, marginWorstH: sp.cutoff_margin_worst_h,
  })));
  const night = features.night && sun
    ? nightSummary(
        raceClockHM(race.date, race.timeZone), sun.sunset, sun.sunrise, proj.finish_h.avg,
        proj.stations.map((sp) => ({ name: sp.station.name, etaH: sp.eta_h.avg })),
      )
    : null;

  const goalNote =
    goal.kind === "faster-than-best" ? `${fmtSpan(goal.byH)} faster than the model's best case`
    : goal.kind === "on-expected" ? "right on the expected finish"
    : goal.kind === "ahead-of-expected" ? `inside the range, ${fmtSpan(goal.byH)} ahead of expected`
    : goal.kind === "behind-expected" ? `inside the range, ${fmtSpan(goal.byH)} behind expected`
    : goal.kind === "slower-than-worst" ? `${fmtSpan(goal.byH)} slower than the model's worst case`
    : "no reachable goal set — change it under adjust";

  return (
    <>
      <div className="plan-lede">
        <h3 className="plan-headline">Expected finish {race.clock(proj.finish_h.avg)}</h3>
        <p className="plan-sub">
          {fmtElapsed(proj.finish_h.avg)} on course, {fmtElapsed(proj.stopped_h)} of it stopped.
          {" "}Range {race.clock(proj.finish_h.best)} to {race.clock(proj.finish_h.worst)}.
        </p>
      </div>
      <div className="plan-cards">
        <div className="plan-card">
          <div className="eyebrow" style={{ fontSize: 9 }}>your goal</div>
          <div className="plan-card-big">
            {proj.goal_h != null ? fmtElapsed(proj.goal_h) : "—"}
            {proj.goal_h != null && <small className="numerals">{race.clock(proj.goal_h)}</small>}
          </div>
          <div className="plan-card-note" style={{ color: goal.kind === "none" ? undefined : TONE[GOAL_TONE[goal.kind]] }}>
            {goalNote}
          </div>
        </div>
        {cutoffs && (
          <div className="plan-card">
            <div className="eyebrow" style={{ fontSize: 9 }}>tightest cutoff</div>
            <div className="plan-card-big" style={{ color: marginColor(cutoffs.tightest.marginH) }}>
              {fmtMargin(cutoffs.tightest.marginH)}
              <small>{cutoffs.tightest.name}</small>
            </div>
            <div className="plan-card-note">
              {cutoffs.missedWorst.length > 0
                ? <span style={{ color: "var(--ember)" }}>a worst-case day misses {cutoffs.missedWorst.join(", ")}</span>
                : cutoffs.next
                  ? `${cutoffs.next.name} is next at ${fmtMargin(cutoffs.next.marginH)}`
                  : "the only cutoff on this course"}
            </div>
          </div>
        )}
        {night && sun && (
          <div className="plan-card">
            <div className="eyebrow" style={{ fontSize: 9 }}>night</div>
            <div className="plan-card-big">
              {fmtElapsed(night.darkH)}
              <small className="numerals">{sun.sunset} to {sun.sunrise}</small>
            </div>
            <div className="plan-card-note">
              {/* named only while the list stays short: a race with two
                  nights reaches stations in the dark that are not neighbours,
                  so "first to last" would claim the daylight ones between */}
              {night.stations.length === 0 ? "no station is reached in the dark"
                : night.stations.length <= 3 ? `reached in the dark: ${night.stations.join(", ")}`
                : `${night.stations.length} stations are reached in the dark`}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
