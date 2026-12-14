import { useBlockConfig, useActiveRace } from "../data";
import { useTerminalHints } from "../account/useGate";
import { RacePlanContext, useRacePlanInstance } from "./useRacePlan";
import { useRaceStateBeacon } from "./raceState";
import type { RaceView } from "../data";
import type { RaceConfig } from "./types";

/* The one shared race-plan instance for a subtree. Any view that renders
   more than one plan consumer (the race view: RacePlanner + ModelCheck)
   MUST wrap them in this — as independent hook copies they each own their
   settings state, and a goal typed into one keeps rendering stale in the
   other until remount. Component-only file so react-refresh stays happy. */
export function RacePlanProvider({ children }: { children: React.ReactNode }) {
  const { race, loading } = useBlockConfig();
  const { activeRace, viewing } = useActiveRace();
  // The folder ON SCREEN, which in view mode is an archived or draft race
  // being browsed: its course, cutoffs and fuel plan are exactly what the
  // athlete opened it to read. Whether it is the TRAINING target is a
  // different question, answered by the banner above this view.
  const raceConfig = activeRace?.active || viewing ? activeRace?.race ?? null : null;
  // The race gate lives HERE rather than in every consumer: below this line
  // the race is resolved, so the planner, the cards and the fuel plan can
  // read race.short and race.clock() without a null check apiece. The view
  // chips are already hidden in generic mode (App.tsx), so this only shows
  // during the first fetch or if someone deep-links the view.
  if (!race || !raceConfig) return <NoRace loading={loading} />;
  return <RacePlanScope race={race} raceConfig={raceConfig}>{children}</RacePlanScope>;
}

/* Split out because useRacePlanInstance is a hook: it cannot sit after the
   conditional return above. */
function RacePlanScope({ race, raceConfig, children }: {
  race: RaceView; raceConfig: RaceConfig; children: React.ReactNode;
}) {
  const plan = useRacePlanInstance(race, raceConfig);
  // Publish the plan's summary for the coach rail, which sits outside this
  // provider (App.tsx) and so cannot read the context itself — see
  // race/raceState.ts. Mounted HERE, once, rather than in each consumer.
  useRaceStateBeacon(plan);
  return <RacePlanContext.Provider value={plan}>{children}</RacePlanContext.Provider>;
}

function NoRace({ loading }: { loading: boolean }) {
  const hints = useTerminalHints() === true;
  return (
    <section>
      <div className="panel" style={{ padding: "26px 24px" }}>
        <div className="eyebrow" style={{ marginBottom: 8 }}>{loading ? "loading" : "no race"}</div>
        <div style={{ fontSize: 13, color: "var(--mist-dim)", lineHeight: 1.6, maxWidth: 560 }}>
          {loading
            ? "Reading the active race…"
            : hints
              ? "No race is active, so there is nothing to project. Point config/active-race.json at a race folder to bring the planner, crew sheet and fuel plan back."
              : "No race is active, so there is nothing to project. Pick one from the race menu to bring the planner, crew sheet and fuel plan back."}
        </div>
      </div>
    </section>
  );
}
