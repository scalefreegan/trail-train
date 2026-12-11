import { useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { useUnits, useMeasuredWidth, useRefresh } from "../data";
import { SectionTag, Contours } from "../atoms";
import { useCrewBase, useRaceResult } from "./useRaceData";
import { useRacePlan } from "./useRacePlan";
import { PlanSummary } from "./PlanSummary";
import { PlanTuning } from "./PlanTuning";
import { StationTable, type PlanDoc } from "./StationTable";
import { marginColor } from "./planBits";
import { CrewSheet } from "./CrewSheet";
import { RunnerCard } from "./RunnerCard";
import { FuelCard } from "./FuelCard";
import { DropBagCard } from "./DropBagCard";
import { useRunCourseAgain } from "./runCourseAgain";
import { isTuneUp } from "./features";
import {
  projectRace, nightIntervals,
  fmtElapsed, raceClockHM,
} from "./pacing";
import type { Course } from "./types";

/** m:ss from seconds — rounds to whole seconds FIRST (independent
    floor/round renders "9:60"). */
const fmtPaceS = (s: number) => {
  const t = Math.max(0, Math.round(s));
  return `${Math.floor(t / 60)}:${String(t - Math.floor(t / 60) * 60).padStart(2, "0")}`;
};

/* ------------------------------------------------------------------ */
/*  Race planner — the course as it will actually unfold: real GPX     */
/*  profile, aid stations, night, cutoffs, and arrival windows         */
/*  projected from the athlete's own pacing fit.                       */
/* ------------------------------------------------------------------ */

/* ---- profile chart ---- */

const H = 320;
const PAD = { top: 56, right: 16, bottom: 26, left: 46 };
/* below this measured chart width, a dozen-plus aid-station name labels packed
   onto the x axis start overlapping each other illegibly (a phone's ~360px
   chart vs. desktop's 800px+) — the station table beneath the chart
   already prints every name, so the chart itself drops to dots-only. */
const STATION_LABEL_MIN_WIDTH = 480;
/* pace trace strip below the profile — same x-axis, own y-scale
   (faster at the top, Strava-style; slower dips down) */
const PACE_TOP = H + 6;
const PACE_H = 56;
const TOTAL_H = PACE_TOP + PACE_H + 22;

function ProfileChart({ course, proj, night }: {
  course: Course;
  proj: ReturnType<typeof projectRace> | null;
  /** features.night — a race that finishes in daylight gets no bands */
  night: boolean;
}) {
  const u = useUnits();
  const { race, sun } = useRacePlan();
  const { ref: measureRef, width } = useMeasuredWidth();
  const [hoverMi, setHoverMi] = useState<number | null>(null);

  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = H - PAD.top - PAD.bottom;

  const profile = useMemo(() => {
    const p = course.profile;
    const step = Math.max(1, Math.ceil(p.length / 1200));
    return p.filter((_, i) => i % step === 0 || i === p.length - 1);
  }, [course.profile]);

  const [minEle, maxEle] = useMemo(() => {
    let lo = Infinity, hi = -Infinity;
    for (const p of profile) { if (p.ele_ft < lo) lo = p.ele_ft; if (p.ele_ft > hi) hi = p.ele_ft; }
    const span = hi - lo || 1;
    return [lo - span * 0.06, hi + span * 0.1];
  }, [profile]);

  const maxMi = course.distance_mi;
  const xAt = useMemo(
    () => (mi: number) => PAD.left + (mi / maxMi) * plotW,
    [maxMi, plotW],
  );
  const yAt = useMemo(
    () => (ele: number) => PAD.top + (1 - (ele - minEle) / (maxEle - minEle)) * plotH,
    [minEle, maxEle, plotH],
  );

  // Near-O(1) nearest-point lookup: the profile is a near-uniform distance
  // grid, so index math jumps straight to the estimated bucket, then the two
  // while-loops walk to the true nearest neighbor — correcting for grid drift
  // and the off-grid final point the decimation always keeps (p[length-1]).
  const eleAt = useMemo(() => {
    const first = profile[0]?.mi ?? 0;
    const step = profile.length > 1 ? (profile[profile.length - 1].mi - first) / (profile.length - 1) : 1;
    return (mi: number) => {
      let i = Math.round((mi - first) / step);
      i = Math.max(0, Math.min(profile.length - 1, i));
      while (i > 0 && Math.abs(profile[i - 1].mi - mi) < Math.abs(profile[i].mi - mi)) i--;
      while (i < profile.length - 1 && Math.abs(profile[i + 1].mi - mi) < Math.abs(profile[i].mi - mi)) i++;
      return profile[i];
    };
  }, [profile]);

  // night bands, mapped from elapsed hours onto the mile axis via the projection.
  // nightIntervals is null-safe on sunset/sunrise (a draft's course built
  // before its date was known has neither) — []'d out here too, before the
  // mileAtElapsed mapping, since sun-unknown just means no bands to draw.
  const nights = useMemo(() => {
    if (!proj || !night || !sun) return [];
    // sunset/sunrise are race-local wall clocks, so the start has to be one too
    const horizon = Math.max(38, proj.finish_h.worst);
    return nightIntervals(raceClockHM(race.date, race.timeZone), sun.sunset, sun.sunrise, horizon)
      .map(([s, e]) => [proj.mileAtElapsed(s), proj.mileAtElapsed(e)] as [number, number])
      .filter(([a, b]) => b - a > 0.2);
  }, [proj, night, sun, race.date, race.timeZone]);

  const aidWithMi = useMemo(
    () => course.aid_stations
      .map((s, i) => ({ s, i, mi: s.gpx_mi })) // gpx_mi = measured axis space, same as maxMi
      .filter(({ mi }) => mi <= maxMi + 0.5),
    [course.aid_stations, maxMi],
  );

  /* pace trace: per-split projected pace as a step line, x in gpx miles so
     the steps land exactly on the plotted aid-station markers */
  const paceSegs = useMemo(() => {
    if (!proj) return [];
    const perUnit = u.paceUnit === "/km" ? 1 / 1.609344 : 1; // display units
    return course.aid_stations
      .map((s, i) => ({
        x0: i === 0 ? 0 : course.aid_stations[i - 1].gpx_mi,
        x1: s.gpx_mi,
        pace: proj.stations[i].seg_pace_s_per_mi * perUnit,
        goal: proj.stations[i].goal_pace_s_per_mi != null ? proj.stations[i].goal_pace_s_per_mi! * perUnit : null,
      }))
      .filter((g) => g.x1 > g.x0 + 0.05 && g.pace > 0);
  }, [proj, course.aid_stations, u.paceUnit]);

  /* The whole static scene is memoized: mousemove only re-renders the
     crosshair layer + tooltip, never the decimated path scene or aid markers. */
  const scene = useMemo(() => {
    if (width <= 0) return null;
    const linePath = profile.map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(p.mi).toFixed(1)} ${yAt(p.ele_ft).toFixed(1)}`).join(" ");
    const areaPath = `${linePath} L ${xAt(maxMi).toFixed(1)} ${(PAD.top + plotH).toFixed(1)} L ${PAD.left} ${(PAD.top + plotH).toFixed(1)} Z`;
    return (
      <>
        {/* night bands */}
        {nights.map(([a, b], i) => (
          <g key={i}>
            <rect x={xAt(a)} y={PAD.top - 18} width={Math.max(0, xAt(b) - xAt(a))} height={plotH + 18} fill="var(--creek)" opacity={0.07} />
            <text x={(xAt(a) + xAt(b)) / 2} y={PAD.top - 6} textAnchor="middle" fill="var(--creek)" opacity={0.75}
              style={{ font: "8.5px var(--font-mono)", letterSpacing: "0.18em" }}>
              ☾ NIGHT
            </text>
          </g>
        ))}

        {/* elevation gridlines */}
        {[6000, 7000, 8000].filter((e) => e > minEle && e < maxEle).map((e) => (
          <g key={e}>
            <line x1={PAD.left} x2={width - PAD.right} y1={yAt(e)} y2={yAt(e)} stroke="var(--edge)" strokeWidth="1" strokeDasharray="2 5" />
            <text x={4} y={yAt(e) + 3} fill="var(--mist-mute)" style={{ font: "9px var(--font-mono)" }}>
              {u.elev(e)}
            </text>
          </g>
        ))}

        {/* profile */}
        <path d={areaPath} fill="url(#courseFill)" />
        <motion.path
          d={linePath} fill="none" stroke="var(--lamp)" strokeWidth="1.4" strokeLinejoin="round"
          initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 1.8, ease: [0.2, 0.8, 0.2, 1] }}
        />

        {/* aid stations */}
        {aidWithMi.map(({ s, i, mi }, idx) => {
          const p = eleAt(mi);
          const proj_i = proj?.stations[i] ?? null;
          const labelY = PAD.top + 6 + (idx % 3) * 11;
          return (
            <g key={s.name}>
              <line x1={xAt(p.mi)} x2={xAt(p.mi)} y1={labelY + 3} y2={yAt(p.ele_ft)} stroke="var(--edge-bright)" strokeWidth="1" strokeDasharray="1 3" />
              <circle cx={xAt(p.mi)} cy={yAt(p.ele_ft)} r="2.6"
                fill="var(--night)" strokeWidth="1.4"
                stroke={s.crew || s.crew_only ? "var(--pine)" : s.water_only ? "var(--creek)" : "var(--mist-dim)"}>
                {/* a phone-width chart hides the printed name below (not
                    enough x-resolution for a dozen names in ~320px without
                    overlapping) — the station table underneath has every
                    name already. The <title> is a hover tooltip only, so
                    it helps a narrow desktop window, not a touch screen. */}
                {width < STATION_LABEL_MIN_WIDTH && <title>{s.name}</title>}
              </circle>
              {width >= STATION_LABEL_MIN_WIDTH && (
                <text x={xAt(p.mi) + 4} y={labelY} fill="var(--mist-dim)" style={{ font: "8.5px var(--font-mono)", letterSpacing: "0.06em" }}>
                  {s.name.toLowerCase()}
                </text>
              )}
              {/* cutoff tick on the baseline */}
              {s.cutoff_h != null && (
                <rect
                  x={xAt(p.mi) - 3} y={PAD.top + plotH + 6} width={6} height={6}
                  transform={`rotate(45 ${xAt(p.mi)} ${PAD.top + plotH + 9})`}
                  fill={marginColor(proj_i?.cutoff_margin_h ?? null)}
                >
                  <title>
                    {s.name} cutoff {race.clock(s.cutoff_h)} ({fmtElapsed(s.cutoff_h)})
                    {proj_i?.cutoff_margin_h != null ? ` · margin ${fmtElapsed(Math.abs(proj_i.cutoff_margin_h))} ${proj_i.cutoff_margin_h >= 0 ? "ahead" : "SHORT"}` : ""}
                  </title>
                </rect>
              )}
            </g>
          );
        })}

        {/* pace strip — continuous grade-adjusted pace plus split averages
            (and goal) on the same mile axis */}
        {paceSegs.length > 0 && proj && (() => {
          const perUnit = u.paceUnit === "/km" ? 1 / 1.609344 : 1;
          // continuous point pace over the decimated profile, smoothed over
          // ~0.4 mi so the strip reads as terrain response, not GPS noise
          const raw = profile.map((p) => proj.paceAtMile(p.mi) * perUnit);
          const cont = raw.map((_, i) => {
            let s = 0, n = 0;
            for (let j = Math.max(0, i - 4); j <= Math.min(raw.length - 1, i + 4); j++) { s += raw[j]; n++; }
            return s / n;
          });
          // display range: clamp the slow end at the 95th percentile — the
          // savage pitches flat-line at the bottom instead of stretching the
          // whole axis (their true cost still shows in tooltip + splits)
          const sorted = [...cont].sort((a, b) => a - b);
          const p95 = sorted[Math.floor(sorted.length * 0.95)];
          const segVals = paceSegs.flatMap((g) => (g.goal != null ? [g.pace, g.goal] : [g.pace]));
          const lo = Math.min(sorted[0], ...segVals);
          const hi = Math.max(p95, ...segVals);
          const span = Math.max(hi - lo, 30);
          const [pLo, pHi] = [lo - span * 0.1, hi + span * 0.1];
          // faster (smaller) at the top
          const yPace = (p: number) => PACE_TOP + ((Math.min(p, pHi) - pLo) / (pHi - pLo)) * PACE_H;
          const contPath = profile
            .map((p, i) => `${i === 0 ? "M" : "L"} ${xAt(p.mi).toFixed(1)} ${yPace(cont[i]).toFixed(1)}`)
            .join(" ");
          const stepPath = (key: "pace" | "goal") =>
            paceSegs
              .filter((g) => g[key] != null)
              .map((g, i) => `${i === 0 ? "M" : "L"} ${xAt(g.x0).toFixed(1)} ${yPace(g[key]!).toFixed(1)} L ${xAt(g.x1).toFixed(1)} ${yPace(g[key]!).toFixed(1)}`)
              .join(" ");
          // ~3 gridlines, stepped to a round pace interval
          const NICE_STEPS = [60, 120, 300, 600, 1200];
          const stepS = NICE_STEPS.find((s) => span / s <= 3.2) ?? 1200;
          const ticks: number[] = [];
          for (let t = Math.ceil(pLo / stepS) * stepS; t <= pHi; t += stepS) ticks.push(t);
          const fmtPace = fmtPaceS;
          const hasGoal = paceSegs.some((g) => g.goal != null);
          return (
            <g>
              <text x={PAD.left} y={PACE_TOP - 2} fill="var(--mist-mute)" style={{ font: "8.5px var(--font-mono)", letterSpacing: "0.14em" }}>
                PACE {u.paceUnit.toUpperCase()}
                <tspan fill="var(--lamp)"> ── POINT</tspan>
                <tspan fill="var(--mist-dim)"> ─ SPLIT AVG</tspan>
                {hasGoal && <tspan fill="var(--creek)"> ┄ GOAL</tspan>}
              </text>
              {ticks.map((t) => (
                <g key={t}>
                  <line x1={PAD.left} x2={width - PAD.right} y1={yPace(t)} y2={yPace(t)} stroke="var(--edge)" strokeWidth="1" strokeDasharray="2 5" />
                  <text x={4} y={yPace(t) + 3} fill="var(--mist-mute)" style={{ font: "8.5px var(--font-mono)" }}>
                    {fmtPace(t)}
                  </text>
                </g>
              ))}
              {hasGoal && (
                <path d={stepPath("goal")} fill="none" stroke="var(--creek)" strokeWidth="1.2" strokeDasharray="3 4" strokeLinejoin="round" opacity={0.85} />
              )}
              <path d={stepPath("pace")} fill="none" stroke="var(--mist-dim)" strokeWidth="1.1" strokeLinejoin="round" opacity={0.9} />
              <path d={contPath} fill="none" stroke="var(--lamp)" strokeWidth="1.3" strokeLinejoin="round" opacity={0.95} />
            </g>
          );
        })()}

        {/* mile axis */}
        {Array.from({ length: Math.floor(maxMi / 10) + 1 }, (_, i) => i * 10).map((mi) => (
          <text key={mi} x={xAt(mi)} y={TOTAL_H - 6} textAnchor="middle" fill="var(--mist-mute)" style={{ font: "9px var(--font-mono)" }}>
            {u.dist(mi, 0)}
          </text>
        ))}
      </>
    );
  }, [width, profile, xAt, yAt, maxMi, plotH, minEle, maxEle, nights, aidWithMi, eleAt, proj, u, race, paceSegs]);

  // rAF-coalesced hover: at most one state update per frame, snapped to the
  // profile grid so identical points bail out entirely
  const rafRef = useRef(0);
  const pendingMi = useRef<number | null>(null);
  const onMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const mi = ((x - PAD.left) / Math.max(1, plotW)) * maxMi;
    pendingMi.current = eleAt(Math.max(0, Math.min(maxMi, mi))).mi;
    if (!rafRef.current) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        setHoverMi((prev) => (prev === pendingMi.current ? prev : pendingMi.current));
      });
    }
  };
  const onLeave = () => {
    pendingMi.current = null;
    setHoverMi(null);
  };

  const hover = hoverMi != null ? (() => {
    const p = eleAt(hoverMi);
    const next = aidWithMi.find(({ mi }) => mi > p.mi);
    return { p, next };
  })() : null;
  const tipOnLeft = hover != null && width > 0 && xAt(hover.p.mi) > width * 0.6;

  return (
    <div ref={measureRef} style={{ position: "relative" }} onMouseMove={onMove} onMouseLeave={onLeave}>
      {width > 0 && (
        // translateZ isolates the path scene in its own paint layer, so the
        // moving tooltip never forces it to re-rasterize
        <svg width={width} height={TOTAL_H} style={{ display: "block", transform: "translateZ(0)" }}>
          <defs>
            <linearGradient id="courseFill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="var(--lamp)" stopOpacity="0.2" />
              <stop offset="100%" stopColor="var(--lamp)" stopOpacity="0.01" />
            </linearGradient>
          </defs>
          {scene}
        </svg>
      )}

      {/* hover crosshair — composited divs OUTSIDE the svg, so mousemove
          never forces a repaint of the decimated path scene */}
      {hover && (
        <>
          <div style={{
            position: "absolute", left: 0, top: PAD.top - 18, width: 1, height: plotH + 18,
            background: "var(--mist-mute)", opacity: 0.5, pointerEvents: "none",
            transform: `translateX(${xAt(hover.p.mi)}px)`, willChange: "transform",
          }} />
          <div style={{
            position: "absolute", left: -3, top: -3, width: 6, height: 6, borderRadius: "50%",
            background: "var(--lamp)", pointerEvents: "none",
            transform: `translate(${xAt(hover.p.mi)}px, ${yAt(hover.p.ele_ft)}px)`, willChange: "transform",
          }} />
        </>
      )}

      {/* hover tooltip — fixed width, transform-positioned: composite-only moves */}
      {hover && proj && (
        <div style={{
          position: "absolute", top: 46, left: 0, width: 210,
          transform: `translateX(${tipOnLeft
            ? Math.max(0, xAt(hover.p.mi) - 210 - 12)
            : Math.min(Math.max(0, xAt(hover.p.mi) + 12), Math.max(0, width - 210))}px)`,
          willChange: "transform",
          background: "var(--night-deep)", border: "1px solid var(--edge-bright)", padding: "10px 12px",
          pointerEvents: "none", zIndex: 5,
        }}>
          <div className="numerals" style={{ fontSize: 12, fontWeight: 600 }}>
            {u.dist(hover.p.mi)} {u.distUnit} · {u.elev(hover.p.ele_ft)} {u.elevUnit}
          </div>
          <div className="numerals" style={{ fontSize: 10, color: "var(--mist-mute)", marginTop: 3 }}>
            grade {hover.p.grade_pct > 0 ? "+" : ""}{hover.p.grade_pct.toFixed(1)}%
            {hover.next ? ` · next aid ${hover.next.s.name.toLowerCase()} in ${u.dist(Math.max(0, hover.next.mi - hover.p.mi))} ${u.distUnit}` : ""}
          </div>
          <div className="numerals" style={{ fontSize: 10, marginTop: 5, display: "grid", gridTemplateColumns: "auto auto", gap: "2px 10px" }}>
            <span style={{ color: "var(--pine)" }}>best</span><span>{race.clock(proj.elapsedAtMile(hover.p.mi, "best"))}</span>
            <span style={{ color: "var(--lamp)" }}>avg</span><span>{race.clock(proj.elapsedAtMile(hover.p.mi, "avg"))}</span>
            <span style={{ color: "var(--ember)" }}>worst</span><span>{race.clock(proj.elapsedAtMile(hover.p.mi, "worst"))}</span>
            {(() => {
              const seg = paceSegs.find((g) => hover.p.mi >= g.x0 && hover.p.mi <= g.x1);
              const perUnit = u.paceUnit === "/km" ? 1 / 1.609344 : 1;
              const point = proj.paceAtMile(hover.p.mi) * perUnit;
              const fmt = fmtPaceS;
              return (
                <>
                  <span style={{ color: "var(--mist-dim)" }}>pace here</span>
                  <span>{point > 0 ? `${fmt(point)}${u.paceUnit}` : "—"}</span>
                  {seg && (
                    <>
                      <span style={{ color: "var(--mist-dim)" }}>split avg</span>
                      <span>
                        {fmt(seg.pace)}{u.paceUnit}
                        {seg.goal != null && <span style={{ color: "var(--creek)" }}> · goal {fmt(seg.goal)}</span>}
                      </span>
                    </>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      )}
    </div>
  );
}

/* ---- the view ---- */

export function RacePlanner() {
  const u = useUnits();
  const { race } = useRacePlan();
  const { crewBase } = useCrewBase();
  // projection + fuel wiring is shared with the nutrition view — see
  // useRacePlan.ts. Both views must agree to the minute, so there is exactly
  // one projectRace/planFuel call and one set of persisted sliders.
  const { course, missing, error, fit, proj, nutrition, fuelPlan, nutritionSource, features, panels,
    raceConfig } = useRacePlan();
  const { reload } = useRefresh();
  // D8: "no course data" used to just tell the athlete to run a shell
  // command — the empty state now offers the same free, deterministic
  // build the switcher's "Run course again…" row and the fuel view's own
  // empty state (NutritionPlan.tsx) call.
  //
  // Round 3 sweep, second pass: the slug is passed unconditionally now, not
  // `missing ? raceConfig.slug : null` — `run` can still only ever be
  // triggered from the button inside the `missing` empty state below, so
  // this changes nothing about when a build can start. What it enables is
  // runCourseAgain.ts's resultStore-recovery effect: that effect keys off
  // `slug` actually being there, and once a build succeeds, `missing` (and
  // with it, the OLD `slug` this hook used to be handed) flips false — this
  // is a genuinely different course now, not "still building," so a null
  // slug here would have permanently locked the hook out of ever reading
  // its own just-written store entry back on the fresh mount App.tsx's
  // `key={`race-${key}`}` produces for it.
  const courseBuild = useRunCourseAgain(raceConfig.slug, reload);
  // An archived race has a result: what actually happened, station by station
  // (PRD §10). Only then does the table grow an "actual" column — a race that
  // has not been run has nothing to put in it.
  const { result } = useRaceResult(raceConfig?.status === "archived" ? raceConfig.slug : null);
  const actualByStation = useMemo(() => {
    const m = new Map<string, { h: number; source: string }>();
    for (const sp of result?.splits ?? []) {
      if (sp.elapsed_h != null) m.set(sp.station, { h: sp.elapsed_h, source: sp.source });
    }
    return m;
  }, [result]);

  /* The reduced planner (PRD-v2 §3). A tune-up's crew sheet, drop-bag card
     and caffeine schedule are already gone — features.ts defaults them off
     for kind "b" — and the fuel PLAN is the last piece that would otherwise
     be furniture: the quick form writes no nutrition.json, so every gram in
     the fuel column would come from the impersonal defaults (nutrition.ts's
     DEFAULT_NUTRITION), for a race short enough that the honest answer is
     "carry what you like". The column goes with it, rather than standing
     there empty. Write a nutrition.json into the folder and the column —
     and the fuel view's own chip, which App.tsx gates on the same two facts
     — comes straight back. An A race is untouched: defaults with a warning
     beat no fuel plan on a hundred. */
  const tuneUp = isTuneUp(raceConfig);
  const showFuel = !tuneUp || nutritionSource !== "default";

  // one printable document at a time — the print-isolation body classes
  // (crew-printing / card-printing) must never coexist
  const [openDoc, setOpenDoc] = useState<null | PlanDoc>(null);
  if (missing || !course) {
    return (
      <section>
        <SectionTag>{tuneUp ? "tune-up planner" : "race planner"}</SectionTag>
        <div className="panel notch" style={{ padding: "28px 26px" }}>
          <span className="eyebrow" style={{ color: missing || error ? "var(--ember)" : "var(--mist-mute)" }}>
            {missing ? "no course data yet" : error ? error : "loading course…"}
          </span>
          {missing && (
            <div style={{ marginTop: 12 }}>
              <button
                className="chip"
                onClick={courseBuild.run}
                disabled={courseBuild.busy}
                style={{ fontSize: 10, minHeight: 36, padding: "0 14px" }}
              >
                {courseBuild.busy ? "building…" : "run course build"}
              </button>
              <div style={{ fontSize: 11, color: "var(--mist-mute)", marginTop: 8, lineHeight: 1.5 }}>
                Parses the stored GPX into a course profile — free, no agent turn.
              </div>
              {courseBuild.error && (
                <div style={{ fontSize: 11, color: "var(--ember)", marginTop: 6 }}>{courseBuild.error}</div>
              )}
              {/* Round 3 sweep extension (render-only edit, per the fixer who
                  owns the rest of this file): mainly useful for a course.gpx
                  that STILL doesn't build (courseBuild.error, above) — the
                  reason survives a plain tab-away-and-back (which unmounts
                  this component just as completely as the reload-remount
                  below does) via runCourseAgain.ts's `resultStore`, since
                  that path never calls onDone()/reload() and `missing` stays
                  true the whole time regardless. A course that DID build
                  with `warnings` behaves differently: `missing` (and the
                  `slug` this hook is handed) flips to `false` for good the
                  moment it succeeds — correctly, a course now exists — so
                  this particular block never renders again for that case.
                  See the note near the persisted mismatch banner below for
                  where that one actually shows. */}
              {courseBuild.warnings.length > 0 && (
                <div style={{ fontSize: 11, color: "var(--lamp)", marginTop: 6 }}>⚠ {courseBuild.warnings.join(" · ")}</div>
              )}
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section>
      <SectionTag>
        {tuneUp ? "tune-up planner" : "race planner"} — {race.short} · {u.dist(course.distance_mi, 0)} {u.distUnit} · {u.elev(course.gain_ft)} {u.elevUnit}↑
        {tuneUp && raceConfig.parent_slug ? ` · inside ${raceConfig.parent_slug}` : ""}
      </SectionTag>

      {/* Round 3 sweep extension (render-only edit, per the fixer who owns
          the rest of this file) — the other half of the note above: a
          course that just built successfully but with `warnings` (the
          hook's own resultStore-recovered outcome, since a reload-triggered
          remount wiped the render that would otherwise have shown this)
          gets its say here, in the view that now actually renders instead
          of the empty state. Distinct from the persisted banner below —
          `warnings` can carry things that never touch race.json's
          `unresolved` (an unhonored user waypoint override, for one) — so
          this is not simply the same fact twice. */}
      {courseBuild.warnings.length > 0 && (
        <div className="panel notch" style={{
          padding: "10px 16px", marginBottom: 10, borderColor: "var(--lamp)",
          color: "var(--lamp)", fontSize: 11.5, lineHeight: 1.5,
        }}>
          ⚠ the last course build had this to say: {courseBuild.warnings.join(" · ")}
        </div>
      )}

      {/* course.gpx measured far enough off race.json's declared distance/gain
          that scripts/build-course.mjs's courseMismatches flagged it and
          race-build.mjs persisted "course.gpx" onto race.json's own
          unresolved[] (the same signal the review screen shows) — surfaced
          here too because a station table with no crew/drop-bag columns to
          fill the panel makes a bad GPX easy to miss otherwise: the header
          above and every "seg" cell in the table below are the MEASURED gpx
          numbers. For an A race each row's own mile column is race.json's
          DECLARED chart mile (pacing.ts projectRace) — two spaces that
          normally nearly coincide but visibly don't here (round 4 finding 1).
          A tune-up's synthesized Finish takes the measured distance instead
          (build-course.mjs, round 5), so its one row agrees with the header
          and the banner says which figure it is contradicting.

          Round 5 confirm, finding 4: build-course.mjs only snaps total_mi to
          the measured distance for `kind === "b" && lastStationIdx === 0` —
          the quick form's own one-station shape. A hand-authored or
          pre-v2 B-kind folder with more than one aid station keeps the
          stale DECLARED mile on every row, same as an A race, so the
          reassuring copy below is gated on that same one-station case
          rather than on `tuneUp` alone. */}
      {raceConfig.unresolved?.includes("course.gpx") && (
        <div className="panel notch" style={{
          padding: "10px 16px", marginBottom: 10, borderColor: "var(--ember)",
          color: "var(--ember)", fontSize: 11.5, lineHeight: 1.5,
        }}>
          ⚠ course.gpx measures {u.dist(course.distance_mi, 1)} {u.distUnit} of the declared {u.dist(course.official_distance_mi, 1)} {u.distUnit}
          {" "}— far enough off to not be normal GPX drift. The chart above and the "seg" column below are read off
          this GPX; {tuneUp && course.aid_stations.length === 1
            ? "the finish row uses the measured distance, so only the declared figure above is in doubt"
            : "the station miles are still the declared chart miles, so a pace or climb number that looks wrong may just be the wrong file uploaded"}. Re-check the GPX before trusting either.
        </div>
      )}

      <PlanSummary />
      <PlanTuning />

      <div className="panel notch" style={{ overflow: "hidden" }}>
        <Contours seed={7} opacity={0.07} />

        <div style={{ position: "relative", padding: "4px 0 0" }}>
          <ProfileChart course={course} proj={proj} night={features.night} />
        </div>

        {!fit && (
          <div style={{ padding: "10px 20px", borderTop: "1px solid var(--edge)" }}>
            <span className="eyebrow" style={{ color: "var(--lamp)" }}>
              pacing model needs ≥8 runs ≥2{u.distUnit} in strava — arrival projections hidden until then
            </span>
          </div>
        )}
      </div>

      <StationTable actualByStation={actualByStation} showFuel={showFuel} onOpenDoc={setOpenDoc} />

      {openDoc === "crew" && panels.crew_sheet && proj && (
        <CrewSheet course={course} proj={proj} crewBase={crewBase} onClose={() => setOpenDoc(null)} />
      )}
      {openDoc === "card" && proj && (
        <RunnerCard course={course} proj={proj} crewBase={crewBase} onClose={() => setOpenDoc(null)} />
      )}
      {openDoc === "fuel" && fuelPlan && (
        <FuelCard plan={fuelPlan} cfg={nutrition} onClose={() => setOpenDoc(null)} />
      )}
      {openDoc === "drops" && panels.drop_bag_card && fuelPlan && (
        <DropBagCard plan={fuelPlan} cfg={nutrition} onClose={() => setOpenDoc(null)} />
      )}
    </section>
  );
}
