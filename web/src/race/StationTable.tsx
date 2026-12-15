import { useId, useState } from "react";
import { useTerminalHints } from "../account/useGate";
import { useUnits, relativeAgo } from "../data";
import { useCrewBase } from "./useRaceData";
import { useRacePlan } from "./useRacePlan";
import { gmapsDirectionsUrl } from "./links";
import { CrewExportButton } from "../crew/ExportButton";
import { fmtCarry } from "./nutrition";
import { courseHasCutoffs, cutoffSourceLabel } from "./cutoffSource";
import type { VisibleColumns } from "./features";
import {
  fmtElapsed, restraintWindowMi, raceDistanceMi, RESTRAINT_FATIGUE_PAYOFF,
  type StationProjection,
} from "./pacing";
import { ALTITUDE_THRESHOLD_FT } from "./altitude";
import { fmtDrive, fmtMargin, marginColor } from "./planBits";
import { asSentence, preloadWords } from "./fuelBatches";

/* ------------------------------------------------------------------ */
/*  The aid stations, one line each.                                   */
/*                                                                    */
/*  A row answers the race-day questions — where, when, how long,      */
/*  what to leave with, how close the cutoff is — and nothing else.    */
/*  Everything the old ten-column table printed is still here, one     */
/*  click down: open a station for its notes, the best / worst / goal  */
/*  arrivals, split pace, the full fuel breakdown, the stop override   */
/*  and the crew drive. "Open all" does every station at once.         */
/* ------------------------------------------------------------------ */

export type PlanDoc = "crew" | "card" | "fuel" | "drops";

function FlagChip({ label, color }: { label: string; color: string }) {
  return (
    <span className="eyebrow" style={{ fontSize: 8, color, border: `1px solid ${color}`, padding: "1px 4px", whiteSpace: "nowrap" }}>
      {label}
    </span>
  );
}

/* A station row carries the flags this RACE has, not the ones its chart
   row happens to set: an aid chart copied from a crewed edition can leave
   `crew: true` on a year that forbids crew, and a CREW chip nobody may use
   is worse than no chip. H₂O and NO AID are unconditional — they describe
   the station itself, not an optional feature. */
function stationFlags(s: StationProjection["station"], cols: VisibleColumns) {
  const flags: { label: string; color: string }[] = [];
  if (cols.crew && (s.crew || s.crew_only)) flags.push({ label: "CREW", color: "var(--pine)" });
  if (cols.drop_bag && s.drop_bag) flags.push({ label: "DROP", color: "var(--lamp)" });
  if (cols.pacers && s.pacers) flags.push({ label: "PACER", color: "var(--creek)" });
  if (s.water_only) flags.push({ label: "H₂O", color: "var(--mist-mute)" });
  if (s.crew_only) flags.push({ label: "NO AID", color: "var(--mist-mute)" });
  return flags;
}

export function StationTable({ actualByStation, showFuel, onOpenDoc }: {
  /** an archived race's real arrivals, by station name (empty before the race) */
  actualByStation: Map<string, { h: number; source: string }>;
  /** false on a tune-up with no nutrition.json of its own */
  showFuel: boolean;
  onOpenDoc: (doc: PlanDoc) => void;
}) {
  const hints = useTerminalHints() === true;
  const u = useUnits();
  const { crewBase } = useCrewBase();
  const { course, fit, proj, fuelPlan, settings, set, paceGrade, paceGradeError, nutritionError, nutritionSource,
    physiologyError, panels, columns, raceConfig, race, sun, acclimation } = useRacePlan();
  const [openRows, setOpenRows] = useState<Set<string>>(() => new Set());
  const [showRange, setShowRange] = useState(true);
  const [howOpen, setHowOpen] = useState(false);
  const baseId = useId();
  if (!course || !proj) return null;

  const { fatigue, calibration, restraint, altitude, aidStopMin, crewStopMin, stopOverrides } = settings;
  const hasActual = actualByStation.size > 0;
  const gridClass = "station-grid" + (hasActual ? " has-actual" : "") + (showFuel ? "" : " no-fuel");
  const names = proj.stations.map((sp) => sp.station.name);
  const allOpen = names.every((n) => openRows.has(n));
  const toggleRow = (name: string) => setOpenRows((prev) => {
    const next = new Set(prev);
    if (!next.delete(name)) next.add(name);
    return next;
  });

  const alt = proj.altitude ?? null;
  const showAltitude = alt != null && alt.max_seg_ele_ft > ALTITUDE_THRESHOLD_FT;
  const acclimSource =
    acclimation.source === "calendar" ? `from calendar (${acclimation.event ?? "travel event"})`
    : acclimation.source === "override" ? "your override"
    : "default — the night before";
  // the hold-back window is a fraction of THIS race (tt-yib.9), so the copy
  // that names its distance has to be computed, not typed
  const restraintWin = restraintWindowMi(raceDistanceMi(course));
  // "cutoffs from …" names the document they came from — shared with the
  // crew sheet's own footer (CrewSheet.tsx) via cutoffSource.ts, so the two
  // views can never disagree about whether there is a cutoff to attribute
  const hasCutoffs = courseHasCutoffs(course);
  const cutoffSource = cutoffSourceLabel(course, { editionYear: raceConfig.edition_year });
  const overrideCount = Object.keys(stopOverrides).length;
  const totalMi = proj.stations[proj.stations.length - 1].station.total_mi;
  const head = { fontSize: 8.5 } as const;
  // Problems with the plan's inputs are never folded away with the rest of
  // the provenance — they are why a number on this page may be wrong.
  const problems = [
    paceGradeError, nutritionError, physiologyError,
    !nutritionError && nutritionSource === "default" && showFuel
      ? hints
        ? `using default fueling constants — races/${raceConfig.slug}/nutrition.json missing`
        : "using default fueling constants — this race has no fuel plan of its own yet"
      : null,
  ].filter((p): p is string => !!p);

  return (
    <div className="panel race-table" style={{ marginTop: 14 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "6px 12px", padding: "10px 18px", borderBottom: "1px solid var(--edge)" }}>
        <span style={{ fontSize: 12.5, color: "var(--mist-mute)" }}>Open a station for its notes, split, fuel and stop.</span>
        <span style={{ display: "inline-flex", flexWrap: "wrap", gap: 8 }}>
          <button type="button" className="chip" onClick={() => setShowRange((v) => !v)}
            style={{ fontSize: 9, minHeight: 30, padding: "0 10px" }}>
            {showRange ? "hide range" : "show range"}
          </button>
          <button type="button" className="chip" onClick={() => setOpenRows(allOpen ? new Set() : new Set(names))}
            style={{ fontSize: 9, minHeight: 30, padding: "0 10px" }}>
            {allOpen ? "close all" : "open all"}
          </button>
        </span>
      </div>

      <div className={gridClass} style={{ paddingTop: 9, paddingBottom: 9, borderLeft: "2px solid transparent", borderBottom: "1px solid var(--edge-bright)" }}>
        <span className="eyebrow" style={head}>station</span>
        <span className="eyebrow" style={{ ...head, textAlign: "right" }}>{u.distUnit}</span>
        <span className="eyebrow" style={head}
          title="expected arrival, with the best-case to worst-case range beside it">
          eta{showRange ? " · range" : ""}
        </span>
        {hasActual && (
          <span className="eyebrow" style={{ ...head, textAlign: "right", color: "var(--mist)" }}
            title="when you actually reached this station — the linked Strava track's first pass within 150 m, or the official split where one was entered">
            actual
          </span>
        )}
        <span className="eyebrow col-stop" style={{ ...head, textAlign: "right" }}>stop</span>
        {showFuel && (
          <span className="eyebrow col-carry" style={head}
            title="fluid and carbohydrate carried out of the previous refill for this split — open the station for the full breakdown">
            fuel to here
          </span>
        )}
        <span className="eyebrow col-margin" style={{ ...head, textAlign: "right" }}>cutoff margin</span>
      </div>

      {proj.stations.map((sp, i) => {
        const s = sp.station;
        const open = openRows.has(s.name);
        const moreId = `${baseId}-s${i}`;
        const last = i === proj.stations.length - 1;
        const missedWorst = sp.cutoff_margin_worst_h != null && sp.cutoff_margin_worst_h < 0;
        const actual = actualByStation.get(s.name);
        // vs the EXPECTED arrival — the one number in the band that claims
        // to be the answer rather than an edge
        const delta = actual ? actual.h - sp.eta_h.avg : null;
        const f = fuelPlan?.segments.find((seg) => seg.toIdx === i);
        const custom = stopOverrides[s.name] != null;
        const drive = columns.crew && crewBase?.base ? crewBase.drives[s.name] : undefined;
        const flags = stationFlags(s, columns);
        return (
          <div
            key={s.name}
            className="station-row"
            style={{
              borderTop: i > 0 ? "1px solid var(--edge)" : "none",
              borderLeft: missedWorst ? "2px solid var(--ember)" : "2px solid transparent",
            }}
          >
            <div className={gridClass}>
              <button type="button" className="station-name" aria-expanded={open} aria-controls={open ? moreId : undefined}
                onClick={() => toggleRow(s.name)}>
                <span aria-hidden className="station-mark">{open ? "−" : "+"}</span>
                <span className="station-title">{s.name}</span>
                {flags.map((fl) => <FlagChip key={fl.label} label={fl.label} color={fl.color} />)}
              </button>
              <span className="numerals col-km" style={{ fontSize: 12.5, color: "var(--mist-dim)", textAlign: "right" }}>{u.dist(s.total_mi)}</span>
              <span className="numerals" style={{ fontSize: 13, minWidth: 0 }}>
                <span style={{ fontWeight: 700 }}>{race.clock(sp.eta_h.avg)}</span>
                {showRange && i > 0 && (
                  <span className="eta-range">{race.clock(sp.eta_h.best)}–{race.clock(sp.eta_h.worst)}</span>
                )}
              </span>
              {hasActual && (
                <span className="numerals" style={{ fontSize: 12, textAlign: "right", whiteSpace: "nowrap" }}
                  title={actual
                    ? `reached at ${fmtElapsed(actual.h)} elapsed (${actual.source}) · expected ${fmtElapsed(sp.eta_h.avg)}`
                    : "the linked track never came within 150 m of this station"}>
                  {actual ? (
                    <>
                      <span style={{ display: "block", fontWeight: 600 }}>{race.clock(actual.h)}</span>
                      {delta != null && (
                        <span style={{ display: "block", fontSize: 9.5, color: delta <= 0 ? "var(--pine)" : "var(--ember)" }}>
                          {delta >= 0 ? "+" : "−"}{fmtElapsed(Math.abs(delta))}
                        </span>
                      )}
                    </>
                  ) : (
                    <span style={{ color: "var(--mist-mute)" }}>—</span>
                  )}
                </span>
              )}
              <span className="numerals col-stop" style={{ fontSize: 12, textAlign: "right", color: custom ? "var(--lamp)" : "var(--mist-dim)" }}
                title={custom ? "custom stop — open the station to change or clear it" : undefined}>
                {last ? "—" : `${sp.stop_min} min`}
              </span>
              {showFuel && (
                <span className="numerals col-carry" style={{ fontSize: 12, whiteSpace: "nowrap", color: f?.extra_fill && i > 0 ? "var(--ember)" : "var(--mist-dim)" }}
                title={f?.extra_fill && i > 0 ? "a heavy leg: one more flask than usual — open the station for the fill" : undefined}>
                  {f && i > 0 ? `${(f.fluid_ml / 1000).toFixed(1)}L · ${f.carb_g}g` : "—"}
                </span>
              )}
              <span className="numerals col-margin" style={{ fontSize: 12, textAlign: "right", whiteSpace: "nowrap", color: marginColor(sp.cutoff_margin_h) }}>
                {sp.cutoff_margin_h != null ? fmtMargin(sp.cutoff_margin_h) : "—"}
              </span>
            </div>

            {open && (
              <div id={moreId} className="station-more">
                {s.notes
                  ? <p className="station-note">{s.notes}</p>
                  : <p className="station-note" style={{ color: "var(--mist-mute)" }}>No notes for this station.</p>}
                <dl className="station-facts">
                  {i > 0 && (
                    <div>
                      <dt>arrival</dt>
                      <dd className="numerals">
                        <span style={{ color: "var(--pine)" }}>best {race.clock(sp.eta_h.best)}</span>
                        {" · "}expected {race.clock(sp.eta_h.avg)}{" · "}
                        <span style={{ color: "var(--ember)" }}>worst {race.clock(sp.eta_h.worst)}</span>
                        {sp.goal_eta_h != null && <span style={{ color: "var(--creek)" }}> · goal {race.clock(sp.goal_eta_h)}</span>}
                        {actual && <> · actual {race.clock(actual.h)} ({actual.source})</>}
                      </dd>
                    </div>
                  )}
                  {sp.seg_mi > 0.01 && (
                    <div>
                      <dt>split into here</dt>
                      <dd className="numerals">
                        {u.dist(sp.seg_mi)} {u.distUnit}
                        {sp.seg_gain_ft > 0 && <> · +{u.elev(sp.seg_gain_ft)} {u.elevUnit}</>}
                        {" · "}pace {u.paceFmt(sp.seg_pace_s_per_mi, 1)}{u.paceUnit}
                        {" "}({u.paceFmt(sp.seg_pace_best_s_per_mi, 1)}–{u.paceFmt(sp.seg_pace_worst_s_per_mi, 1)})
                        {sp.goal_pace_s_per_mi != null && (
                          <span style={{ color: "var(--creek)" }}> · goal pace {u.paceFmt(sp.goal_pace_s_per_mi, 1)}</span>
                        )}
                      </dd>
                    </div>
                  )}
                  {s.cutoff_h != null && (
                    <div>
                      <dt>cutoff</dt>
                      <dd className="numerals">
                        {race.clock(s.cutoff_h)}
                        {sp.cutoff_margin_h != null && (
                          <span style={{ color: marginColor(sp.cutoff_margin_h) }}> · {fmtMargin(sp.cutoff_margin_h)} expected</span>
                        )}
                        {sp.cutoff_margin_worst_h != null && (
                          <span style={{ color: marginColor(sp.cutoff_margin_worst_h) }}> · {fmtMargin(sp.cutoff_margin_worst_h)} worst case</span>
                        )}
                      </dd>
                    </div>
                  )}
                  {!last && (
                    <div>
                      <dt>stop here</dt>
                      <dd>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <input
                            type="number" min={0} max={120} step={1}
                            value={sp.stop_min}
                            aria-label={`Stop at ${s.name}, minutes`}
                            onChange={(e) => set.stopOverride(s.name, e.target.value === "" ? null : Math.min(120, Math.max(0, Number(e.target.value) || 0)))}
                            className="numerals"
                            style={{
                              width: 56, textAlign: "right", fontSize: 12.5, padding: "5px 7px",
                              background: "var(--night-deep)",
                              border: `1px solid ${custom ? "var(--lamp)" : "var(--edge-bright)"}`,
                              color: custom ? "var(--lamp)" : "var(--mist)",
                            }}
                          />
                          min
                        </label>
                        <span style={{ display: "block", fontSize: 11.5, color: "var(--mist-mute)", marginTop: 3 }}>
                          {custom
                            ? "Your own number. Clear the field to go back to the default."
                            : "The default, stretched for fatigue. Type a number to set your own."}
                        </span>
                      </dd>
                    </div>
                  )}
                  {showFuel && i > 0 && (
                    <div className="wide">
                      <dt>fuel for this split</dt>
                      <dd>
                        {f ? (
                          <>
                            {f.from} → {f.to}{f.via.length ? ` (through ${f.via.join(", ")}, no resupply)` : ""}, a {fmtCarry(f.carryH)} carry.
                            {" "}{f.carb_g} g carbohydrate (about {f.liquid_carb_g} g from the drink): {f.gels} gel, {f.bloks} blok pack, {f.salt_tabs} tab.
                            {" "}{(f.fluid_ml / 1000).toFixed(1)} L fluid{f.water_note ? ` (${f.water_note})` : ""}
                            {f.heat ? ", heat-adjusted" : ""}.{f.night ? " An overnight leg." : ""}
                            {" "}Fill <span className="numerals">{f.fill}</span> (M = mix, W = plain water).
                            {f.preloads.map((p) => ` ${preloadWords(p)}`).join("")}
                            {f.ration && <span style={{ color: "var(--ember)" }}> Ration: demand exceeds the flasks plus the pre-load.</span>}
                            {asSentence(f.supplement) && <> {asSentence(f.supplement)}</>}
                          </>
                        ) : (
                          <span style={{ color: "var(--mist-mute)" }}>
                            No resupply here; this station is covered by the carry from the previous refill.
                          </span>
                        )}
                      </dd>
                    </div>
                  )}
                  {drive && crewBase?.base && (
                    <div>
                      <dt>crew drive</dt>
                      <dd className="numerals">
                        {s.lat != null && s.lon != null ? (
                          <a
                            href={gmapsDirectionsUrl(crewBase.base.address, s.lat, s.lon)}
                            target="_blank" rel="noopener noreferrer"
                            title={`google maps directions from ${crewBase.base.address} (OSRM estimate)`}
                            style={{ color: "var(--creek)", textDecoration: "none", borderBottom: "1px dotted var(--creek)" }}
                          >
                            ⌂ {fmtDrive(drive.min)} · {u.dist(drive.mi, 0)} {u.distUnit} ↗
                          </a>
                        ) : (
                          <span style={{ color: "var(--creek)" }}>⌂ {fmtDrive(drive.min)} · {u.dist(drive.mi, 0)} {u.distUnit}</span>
                        )}
                      </dd>
                    </div>
                  )}
                </dl>
              </div>
            )}
          </div>
        );
      })}

      {/* whole race, in one line */}
      <div style={{ padding: "12px 18px", borderTop: "1px solid var(--edge-bright)", display: "flex", alignItems: "baseline", gap: "6px 14px", flexWrap: "wrap", fontSize: 13, color: "var(--mist-dim)" }}>
        <span>
          Whole race: <span className="numerals" style={{ color: "var(--mist)" }}>{fmtElapsed(proj.stopped_h)}</span> stopped
          ({Math.round((proj.stopped_h / proj.finish_h.avg) * 100)}% of the expected time),
          moving at <span className="numerals" style={{ color: "var(--mist)" }}>{u.paceFmt(((proj.finish_h.avg - proj.stopped_h) * 3600) / totalMi, 1)}{u.paceUnit}</span>
          {proj.goal_h != null && (
            <> (<span className="numerals" style={{ color: "var(--creek)" }}>{u.paceFmt(((proj.goal_h - proj.stopped_h) * 3600) / totalMi, 1)}</span> for the goal)</>
          )}.
        </span>
        {showFuel && fuelPlan && (
          <span title={`whole-race consumables (no-crew plan): Maurten gels, Clif Blok packets, Tailwind High Carb scoops (1 per MIX flask; W flasks are plain water, no scoop), salt tabs${panels.drop_bag_card ? " — split across drop bags via ⎙ drop bags 3×5" : ""}`}>
            Fuel: about <span className="numerals" style={{ color: "var(--mist)" }}>{(fuelPlan.total_carb_g / 1000).toFixed(1)} kg</span> carbohydrate,
            {" "}{fuelPlan.total_gels} gels, {fuelPlan.total_bloks} bloks, {fuelPlan.total_hcf_scoops} mix scoops, {fuelPlan.total_tabs} tabs.
          </span>
        )}
      </div>

      {problems.length > 0 && (
        <div role="alert" style={{ padding: "10px 18px", borderTop: "1px solid var(--edge)", fontSize: 12.5, lineHeight: 1.5, color: "var(--ember)" }}>
          ⚠ {problems.join(" · ")}
        </div>
      )}

      {/* where the numbers came from, and the printable documents */}
      <div style={{ padding: "12px 18px", borderTop: "1px solid var(--edge)", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 20, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 420px", minWidth: 0, display: "flex", flexDirection: "column", gap: 8, fontSize: 12.5, lineHeight: 1.55, color: "var(--mist-dim)" }}>
          <span>
            {hasCutoffs ? <>Cutoffs from {cutoffSource}. </> : "No cutoffs on this course. "}
            Start {race.clock(0)}.{" "}
            {sun
              ? `Sunset ${sun.sunset}, sunrise ${sun.sunrise}.`
              : "Sun unknown: run the course build after setting the date."}
          </span>
          {/* a crew-base.json with no `base` is normal — the folder has
              emergency numbers but no race-week lodging (tt-yib.9) */}
          {columns.crew && crewBase?.base && (
            <span style={{ color: "var(--creek)" }}>
              ⌂ {crewBase.base.address}
              {crewBase.base.drive_to_start_min != null && (
                <>
                  {" · "}
                  {course.map_track?.length ? (
                    <a
                      href={gmapsDirectionsUrl(crewBase.base.address, course.map_track[0][0], course.map_track[0][1])}
                      target="_blank" rel="noopener noreferrer"
                      title="google maps directions to the start"
                      style={{ color: "var(--creek)", textDecoration: "none", borderBottom: "1px dotted var(--creek)", whiteSpace: "nowrap" }}
                    >
                      drive to start {fmtDrive(crewBase.base.drive_to_start_min)} ↗
                    </a>
                  ) : (
                    <span style={{ whiteSpace: "nowrap" }}>drive to start {fmtDrive(crewBase.base.drive_to_start_min)}</span>
                  )}
                </>
              )}
            </span>
          )}
          {fit && (
            <span>
              <button type="button" className="today-link" aria-expanded={howOpen} aria-controls={howOpen ? `${baseId}-how` : undefined}
                onClick={() => setHowOpen((v) => !v)}>
                {howOpen ? "Hide how this was computed" : "How this was computed"}
              </button>
            </span>
          )}
          {fit && howOpen && (
            <div id={`${baseId}-how`} style={{ display: "flex", flexDirection: "column", gap: 6, maxWidth: "76ch" }}>
              <span>
                <strong style={{ color: "var(--mist)" }}>Pace.</strong> Fitted to {fit.basis} (effective n {fit.effN}), with a
                ±{u.paceFmt(fit.residStd, 1)}{u.paceUnit} band for best and worst case.
              </span>
              <span>
                <strong style={{ color: "var(--mist)" }}>Climbing.</strong> Grade cost from {proj.grade_basis ?? "—"}
                {paceGrade?.fitted_at && ` (fitted ${relativeAgo(new Date(paceGrade.fitted_at).getTime())}${paceGrade.runs_pending_time ? `, ${paceGrade.runs_pending_time} runs awaiting time streams` : ""})`}.
                {" "}Technical terrain: {course.aid_stations.filter((st) => (st.tech_pct ?? 0) > 0).map((st) => `${st.name} +${st.tech_pct}%`).join(", ") || "none"}.
              </span>
              <span>
                <strong style={{ color: "var(--mist)" }}>Your tuning.</strong> Race-day margin +{calibration}% on every pace.
                Hold-back +{restraint}% through {u.distUnit} {u.dist(restraintWin.fullMi, 0)}, fading by {u.dist(restraintWin.endMi, 0)};
                held-back distance ages ×{(1 - RESTRAINT_FATIGUE_PAYOFF * restraint / 100).toFixed(2)} on the fatigue clock.
                Fatigue ×{(1 + fatigue / 100).toFixed(2)} per 10 {u.distUnit}, compounding.
                Stops {aidStopMin}{(columns.crew || columns.drop_bag) && `/${crewStopMin}`} min on fresh legs.
              </span>
              {showAltitude && alt && (
                <span>
                  <strong style={{ color: "var(--mist)" }}>Altitude.</strong> At {altitude}%:{" "}
                  {alt.max_penalty > 0
                    ? <>up to +{(alt.max_penalty * 100).toFixed(1)}% on pace over the high segments, {fmtElapsed(alt.added_h)} added,
                        measured from {alt.home_assumed ? "sea level (set your home elevation in settings)" : `your ${u.elev(alt.home_ft)} ${u.elevUnit} home`}.</>
                    : <>switched off.</>}
                  {" "}Acclimation {acclimation.days} day{acclimation.days === 1 ? "" : "s"}, {acclimSource}
                  {acclimation.arrivalDate && <> (arrive {acclimation.arrivalDate})</>}.
                </span>
              )}
            </div>
          )}
        </div>
        {/* flexWrap + maxWidth: this cluster is 4-5 print/export buttons with
            nowrap labels; without wrapping they overflowed the panel on a
            phone and stretched the table's scroll container with them. */}
        <span style={{ display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: 10, maxWidth: "100%" }}>
          {overrideCount > 0 && (
            <button className="chip" style={{ fontSize: 8 }} onClick={set.clearStopOverrides}>
              reset {overrideCount} custom stop{overrideCount > 1 ? "s" : ""}
            </button>
          )}
          <button className="chip" style={{ borderColor: "var(--lamp)", color: "var(--lamp)", whiteSpace: "nowrap" }}
            onClick={() => onOpenDoc("card")}>
            ⎙ runner card 3×5
          </button>
          {/* Gated the same as the carry column above (showFuel): a tune-up
              with no nutrition.json has nothing but DEFAULT_NUTRITION behind
              this button, the impersonal defaults that must not reach the
              athlete. */}
          {showFuel && (
            <button className="chip" style={{ borderColor: "var(--lamp)", color: "var(--lamp)", whiteSpace: "nowrap" }}
              onClick={() => onOpenDoc("fuel")}>
              ⎙ fuel card 3×5
            </button>
          )}
          {panels.drop_bag_card && (
            <button className="chip" style={{ borderColor: "var(--lamp)", color: "var(--lamp)", whiteSpace: "nowrap" }}
              onClick={() => onOpenDoc("drops")}>
              ⎙ drop bags 3×5
            </button>
          )}
          {panels.crew_sheet && (
            <button className="chip" style={{ borderColor: "var(--lamp)", color: "var(--lamp)", whiteSpace: "nowrap" }}
              onClick={() => onOpenDoc("crew")}>
              ⎙ crew sheet pdf
            </button>
          )}
          {panels.crew_sheet && <CrewExportButton />}
        </span>
      </div>
    </div>
  );
}
