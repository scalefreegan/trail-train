import { useId, useState, type ReactNode } from "react";
import { useUnits } from "../data";
import { useRacePlan } from "./useRacePlan";
import { fmtElapsed, restraintWindowMi, raceDistanceMi } from "./pacing";
import { ALTITUDE_THRESHOLD_FT } from "./altitude";

/* ------------------------------------------------------------------ */
/*  What the plan is tuned for, as a sentence — and the controls       */
/*  behind "adjust". Eight always-on sliders with abbreviated names    */
/*  ("race-cal", "acclim") were the first thing on the page; most      */
/*  visits never touch them. Each control now says what it does in     */
/*  words instead of in a hover tooltip.                               */
/* ------------------------------------------------------------------ */

const numStyle = {
  width: 64, background: "var(--night-deep)", border: "1px solid var(--edge-bright)",
  color: "var(--mist)", fontSize: 13, padding: "6px 8px",
} as const;

/** A slider with its name, its value and a sentence on what it does. The
    sentence DESCRIBES the control (aria-describedby); only the name and the
    value label it. */
function Knob({ label, value, hint, min, max, step, current, onChange }: {
  label: string; value: string; hint: ReactNode;
  min: number; max: number; step: number; current: number; onChange: (n: number) => void;
}) {
  const hintId = useId();
  return (
    <div className="plan-knob">
      <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span>{label}<strong className="numerals">{value}</strong></span>
        <input type="range" min={min} max={max} step={step} value={current} aria-describedby={hintId}
          onChange={(e) => onChange(Number(e.target.value))} />
      </label>
      <span id={hintId} className="plan-knob-hint">{hint}</span>
    </div>
  );
}

export function PlanTuning() {
  const u = useUnits();
  const { course, proj, settings, set, columns, acclimation } = useRacePlan();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const stopsId = useId();
  if (!course) return null;

  const { fatigue, calibration, restraint, goalH, altitude, acclimationOverride, aidStopMin, crewStopMin } = settings;
  const alt = proj?.altitude ?? null;
  // the altitude controls appear only where the model would do something —
  // the COURSE's elevation decides, not the knob's value, so turning the
  // term down to 0 doesn't make the control that did it disappear
  const showAltitude = alt != null && alt.max_seg_ele_ft > ALTITUDE_THRESHOLD_FT;
  const crewStops = columns.crew || columns.drop_bag;
  const win = restraintWindowMi(raceDistanceMi(course));
  const acclimSource =
    acclimation.source === "calendar" ? `from your calendar (${acclimation.event ?? "travel event"})`
    : acclimation.source === "override" ? "your override"
    : "the default: arriving the night before";
  const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  const clampInt = (raw: string, min: number, max: number) => Math.min(max, Math.max(min, Number(raw) || 0));

  return (
    <>
      <div className="plan-tune">
        <span>
          Tuned for a +{calibration}% race-day margin, a +{restraint}% early hold-back
          {showAltitude && <>, altitude at {altitude}% with {days(acclimation.days)} of acclimation</>}
          , +{fatigue}% fatigue per 10 {u.distUnit} and {aidStopMin}{crewStops ? `/${crewStopMin}` : ""} min stops.
        </span>
        <button type="button" className="chip" aria-expanded={open} aria-controls={open ? panelId : undefined}
          onClick={() => setOpen((v) => !v)} style={{ fontSize: 10, minHeight: 32, padding: "0 12px" }}>
          {open ? "done" : "adjust"}
        </button>
      </div>
      {open && (
        <div id={panelId} className="plan-knobs" role="group" aria-label="Plan tuning">
          <Knob label="Race-day margin" value={`+${calibration.toFixed(1)}%`}
            min={0} max={12} step={0.5} current={calibration} onChange={set.calibration}
            hint="Training runs are stronger efforts than a pace you can hold all race, so every projected pace is slowed by this much." />
          <Knob label="Early hold-back" value={`+${restraint.toFixed(1)}%`}
            min={0} max={15} step={0.5} current={restraint} onChange={set.restraint}
            hint={`This much slower than model pace through ${u.distUnit} ${u.dist(win.fullMi, 0)}, tapering off by ${u.dist(win.endMi, 0)}. Held-back distance also ages the fatigue clock less, which flattens the late fade.`} />
          <Knob label={`Fatigue per 10 ${u.distUnit}`} value={`+${fatigue.toFixed(1)}%`}
            min={0} max={10} step={0.5} current={fatigue} onChange={set.fatigue}
            hint="How much pace fades with distance, compounding." />
          {showAltitude && alt && (
            <Knob label="Altitude penalty" value={`${altitude.toFixed(0)}%`}
              min={0} max={150} step={5} current={altitude} onChange={set.altitude}
              hint={`100% is the published curve: nothing below ${u.elev(ALTITUDE_THRESHOLD_FT)} ${u.elevUnit}, then a cost per ${u.system === "metric" ? "300 m" : "1,000 ft"} above your acclimated elevation. 0% switches it off. This course peaks at a ${u.elev(alt.max_seg_ele_ft)} ${u.elevUnit} segment; at ${altitude}% the model adds ${fmtElapsed(alt.added_h)}.`} />
          )}
          {/* Days at altitude before the gun — the other half of the term
              the slider above scales: 12,000 ft after four days and after
              one are different races, so the planner says where its number
              came from. */}
          {showAltitude && (
            <div className="plan-knob">
              <label style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                Days at altitude before the race
                <input
                  type="number" min={0} max={60} step={1} value={acclimation.days} className="numerals" style={numStyle}
                  onChange={(e) => {
                    const raw = e.target.value;
                    // an emptied field is "no override", not zero days
                    if (raw.trim() === "") { set.acclimationOverride(null); return; }
                    set.acclimationOverride(Math.floor(clampInt(raw, 0, 60)));
                  }}
                />
              </label>
              <span className="plan-knob-hint">
                Currently {days(acclimation.days)}, {acclimSource}
                {acclimation.arrivalDate ? `, arriving ${acclimation.arrivalDate}` : ""}. More days shrink the penalty:
                about half the available relief by day 3 and 90% by day 14, never all of it.
                {acclimationOverride != null && (
                  <>
                    {" "}
                    <button type="button" className="today-link" onClick={() => set.acclimationOverride(null)}>
                      {acclimation.derived
                        ? `Back to the derived ${days(acclimation.derived.days_at_altitude)} (${acclimation.derived.source})`
                        : "Clear the override"}
                    </button>
                  </>
                )}
              </span>
            </div>
          )}
          <div className="plan-knob" role="group" aria-labelledby={stopsId}>
            <span id={stopsId}>Stop length, minutes</span>
            <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
              {/* HTML min/max don't constrain TYPED values — clamp here so a
                  typed "-10" can't reach the model and break ETA monotonicity */}
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--mist-dim)" }}>
                aid station
                <input type="number" min={0} max={30} step={1} value={aidStopMin} className="numerals" style={numStyle}
                  onChange={(e) => set.aidStopMin(clampInt(e.target.value, 0, 30))} />
              </label>
              {/* the second number is the crew + drop-bag stop; with neither
                  on the course it would be a knob wired to nothing */}
              {crewStops && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--mist-dim)" }}>
                  crew or drop bag
                  <input type="number" min={0} max={45} step={1} value={crewStopMin} className="numerals" style={numStyle}
                    onChange={(e) => set.crewStopMin(clampInt(e.target.value, 0, 45))} />
                </label>
              )}
            </span>
            <span className="plan-knob-hint">
              Fresh-legs stop times; stops stretch late in the race with fatigue. Open a station below to set one stop by hand.
            </span>
          </div>
          <div className="plan-knob">
            <label style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              Goal, hours
              <input type="number" min={20} max={38} step={0.5} value={goalH} className="numerals" style={numStyle}
                onChange={(e) => set.goalH(Math.max(0, Number(e.target.value) || 0))} />
            </label>
            <span className="plan-knob-hint">Shown against the range above, and as a goal arrival at each station.</span>
          </div>
        </div>
      )}
    </>
  );
}
