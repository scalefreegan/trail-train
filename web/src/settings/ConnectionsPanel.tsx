import { useEffect, useState } from "react";
import { relativeAgo, useAgentReadout, useGoogleCal, useOura, useRefresh, useStrava } from "../data";
import { localDay, recoveryStanding } from "../today/standing";
import { CoachSetupSteps, GoogleSetupSteps, OuraSetupSteps, StravaSetupSteps } from "../setup/steps";
import { codeChip } from "../setup/styles";
import { connectionStatus, type ConnectionState, type ConnectionStatus } from "./connectionStatus";
import type { ConnectionKey, SettingsTab } from "./route";

/* ------------------------------------------------------------------ */
/*  Settings → Connections: one card per source, saying whether it is  */
/*  working, when it last synced, what it holds, and — when it is not  */
/*  working — what to do. Replaces the setup drawer that sat at the    */
/*  foot of the training tab. Read-only: the top bar's resync is what  */
/*  pulls from all of them.                                            */
/* ------------------------------------------------------------------ */

const STATE_LABEL: Record<ConnectionState, string> = {
  loading: "checking…",
  missing: "not set up",
  failed: "sync failed",
  stale: "needs you",
  ok: "connected",
};

const STATE_COLOR: Record<ConnectionState, string> = {
  loading: "var(--mist-mute)",
  missing: "var(--mist-dim)",
  failed: "var(--ember)",
  stale: "var(--lamp)",
  ok: "var(--pine)",
};

const fmtWhen = (d: Date) =>
  d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).toLowerCase();
const fmtDay = (iso: string) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });

type Card = {
  key: ConnectionKey;
  title: string;
  role: string;
  status: ConnectionStatus;
  holds: React.ReactNode | null;
  /** what to do when it is stale or failed — the full steps sit below it */
  fix: React.ReactNode;
  steps: () => React.ReactNode;
};

export function ConnectionsPanel({ focus, onSelectTab }: {
  focus: ConnectionKey | null;
  onSelectTab: (tab: SettingsTab) => void;
}) {
  const strava = useStrava();
  const oura = useOura();
  const cal = useGoogleCal();
  const agent = useAgentReadout();
  const { status: steps } = useRefresh();
  // re-read each minute so "14h ago" and the stale cut-over move on their own
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);

  const recovery = recoveryStanding(oura.days, oura.connected, localDay(now));
  const latestRun = strava.activities.reduce<string | null>((m, a) => (m == null || a.date > m ? a.date : m), null);
  const calIds = cal.data?.calendar_ids ?? (cal.data ? [cal.data.calendar_id] : []);

  const cards: Card[] = [
    {
      key: "strava",
      title: "Strava",
      role: "Your runs and other activities: the run log, training load and pace history.",
      status: connectionStatus({
        loading: strava.loading, present: strava.fetchedAt != null, syncedAt: strava.fetchedAt,
        failed: steps.strava === "error" || steps.streams === "error", now,
      }),
      holds: strava.fetchedAt ? (
        <>
          {strava.activities.length} runs
          {strava.crossSynced && <> · {strava.cross.length} other activities</>}
          {latestRun && <> · latest run {fmtDay(latestRun.slice(0, 10))}</>}
        </>
      ) : null,
      fix: <>Resync from the top bar. If it fails again, redo the setup below.</>,
      steps: () => <StravaSetupSteps />,
    },
    {
      key: "oura",
      title: "Oura ring",
      role: "Sleep, readiness, HRV and resting heart rate: the coach's recovery read.",
      status: connectionStatus({
        loading: oura.loading, present: oura.connected, syncedAt: oura.fetchedAt,
        failed: steps.oura === "error", recovery, now,
      }),
      holds: oura.connected ? (
        <>
          {oura.days.length} nights
          {recovery.state !== "disconnected" && recovery.lastDay && <> · latest recorded night {fmtDay(recovery.lastDay)}</>}
        </>
      ) : null,
      fix: recovery.state === "stale" ? (
        <>Open the Oura app on your phone and let the ring sync, then resync from the top bar.</>
      ) : (
        <>Resync from the top bar. If it fails again, sign in again with <code style={codeChip}>npm run auth:oura</code>.</>
      ),
      steps: () => <OuraSetupSteps />,
    },
    {
      key: "google",
      title: "Google Calendar",
      role: "Your schedule: travel, races and work blocks the coach plans around.",
      status: connectionStatus({
        loading: !cal.data && !cal.missing, present: !!cal.data,
        syncedAt: cal.data ? new Date(cal.data.fetched_at) : null,
        failed: steps.gcal === "error", now,
      }),
      holds: cal.data ? (
        <>
          {cal.data.summary.upcoming_events} upcoming events from {calIds.length} {calIds.length === 1 ? "calendar" : "calendars"} ·{" "}
          <button type="button" className="today-link" onClick={() => onSelectTab("calendar")}>choose calendars</button>
        </>
      ) : null,
      fix: (
        <>
          Sign in again with <code style={codeChip}>npm run auth:google</code> (from <code style={codeChip}>web/</code>; your browser opens),
          then resync. If the sign-in keeps expiring within a week, the consent screen is still in "Testing": see step 2 below.
        </>
      ),
      steps: () => <GoogleSetupSteps />,
    },
    {
      key: "coach",
      title: "Claude coach",
      role: "Reads everything above and writes the readout, today's call and the chat replies.",
      status: connectionStatus({
        loading: !agent.data && !agent.missing, present: !!agent.data,
        syncedAt: agent.data ? new Date(agent.data.generated_at) : null,
        failed: steps.coach === "error", now,
      }),
      holds: agent.data ? <>readout by {agent.data.model}</> : null,
      fix: <>Resync from the top bar: the coach runs last in every resync.</>,
      steps: () => <CoachSetupSteps />,
    },
  ];

  const working = cards.filter((c) => c.status.state === "ok").length;
  const needs = cards.filter((c) => c.status.state === "stale" || c.status.state === "failed").length;

  return (
    <div className="settings-section">
      <p className="settings-lede">
        Where the coach's data comes from. Tokens stay on this machine, and the <b>resync</b> button in the
        top bar pulls from every source here.
      </p>
      <p className="eyebrow" role="status" style={{ color: needs ? "var(--lamp)" : "var(--mist-dim)", marginBottom: 16 }}>
        {working} of {cards.length} connected{needs > 0 && ` · ${needs} need${needs === 1 ? "s" : ""} you`}
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {cards.map((c) => <ConnectionCard key={c.key} card={c} focused={focus === c.key} />)}
      </div>
    </div>
  );
}

function ConnectionCard({ card, focused }: { card: Card; focused: boolean }) {
  const { key, title, role, status, holds, fix, steps } = card;
  const { state, syncedAt, problem } = status;
  // steps start open where there is something to set up, or when a link
  // ("set up ↓", "reconnect") brought the athlete to this card
  const [open, setOpen] = useState(focused || state === "missing");
  // adjusted during render, not in an effect: the state settles once the
  // snapshot answers (open for a missing one), and a link can focus a card
  // that is already on screen
  const [seen, setSeen] = useState({ state, focused });
  if (seen.state !== state || seen.focused !== focused) {
    setSeen({ state, focused });
    if ((state === "missing" && seen.state !== state) || (focused && !seen.focused)) setOpen(true);
  }
  // and again once the cards above have loaded and reached their height
  const settled = state !== "loading";
  useEffect(() => {
    if (focused) document.getElementById(`connection-${key}`)?.scrollIntoView({ block: "start" });
  }, [focused, key, settled]);

  const headId = `connection-${key}-title`;
  const stepsId = `connection-${key}-steps`;
  const color = STATE_COLOR[state];
  return (
    <section id={`connection-${key}`} className="today-card settings-conn" aria-labelledby={headId}
      style={{ borderColor: state === "failed" ? "var(--ember)" : state === "stale" ? "var(--lamp-deep)" : undefined }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
        <h3 id={headId} className="display" style={{ fontSize: 18, fontWeight: 600, margin: 0 }}>{title}</h3>
        <span className="eyebrow" style={{ fontSize: 9, display: "inline-flex", alignItems: "center", gap: 6, color }}>
          <span aria-hidden style={{ width: 6, height: 6, borderRadius: "50%", background: color, display: "inline-block" }} />
          {STATE_LABEL[state]}
        </span>
      </div>
      <p className="settings-hint" style={{ marginTop: 6 }}>{role}</p>
      {state !== "loading" && state !== "missing" && (
        <dl className="settings-facts">
          <dt>last synced</dt>
          <dd>{syncedAt ? <>{fmtWhen(syncedAt)} · {relativeAgo(syncedAt.getTime())}</> : "unknown"}</dd>
          {holds && <><dt>holds</dt><dd>{holds}</dd></>}
        </dl>
      )}
      {problem && (
        <p style={{ marginTop: 10, fontSize: 13, lineHeight: 1.55, color: state === "missing" ? "var(--mist-dim)" : color }}>
          {problem}{state === "stale" || state === "failed" ? <> <span style={{ color: "var(--mist)" }}>{fix}</span></> : null}
        </p>
      )}
      {state !== "loading" && (
        <>
          <button type="button" className="today-btn" style={{ marginTop: 12 }}
            aria-expanded={open} aria-controls={open ? stepsId : undefined}
            onClick={() => setOpen((v) => !v)}>
            {open ? "Hide setup steps" : "Show setup steps"}
          </button>
          {open && (
            <div id={stepsId} className="today-steps">
              <p>Commands run in a terminal, from the project's web folder. Then resync from the top bar.</p>
              {steps()}
            </div>
          )}
        </>
      )}
    </section>
  );
}
