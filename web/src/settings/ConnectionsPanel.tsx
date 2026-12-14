import { useEffect, useState } from "react";
import { relativeAgo, useAgentReadout, useGoogleCal, useOura, useRefresh, useStrava } from "../data";
import { localDay, recoveryStanding } from "../today/standing";
import { CoachSetupSteps, GoogleCommands, OuraCommands, StravaCommands } from "../setup/steps";
import { ConnectService } from "../account/ConnectButton";
import { codeChip } from "../setup/styles";
import {
  connectMessage, parseConnectResult, SERVICES, withoutConnectResult, type ConnectResult, type LinkBefore, type Service,
} from "../account/gateContract";
import { useConnections, useGated, useTerminalHints } from "../account/useGate";
import { connectionStatus, type ConnectionState, type ConnectionStatus } from "./connectionStatus";
import type { ConnectionKey, SettingsTab } from "./route";

/* ------------------------------------------------------------------ */
/*  Settings → Connections: one card per source, saying whether it is  */
/*  working, when it last synced, what it holds, and — when it is not  */
/*  working — what to do. Replaces the setup drawer that sat at the    */
/*  foot of the training tab. Read-only: the top bar's resync is what  */
/*  pulls from all of them. Behind the accounts gate the terminal      */
/*  steps give way to Connect buttons (account/ConnectButton.tsx).     */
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
  /** replaces the state's own label (behind the gate) */
  label?: string;
};

const isService = (key: ConnectionKey): key is Service => (SERVICES as readonly string[]).includes(key);

export function ConnectionsPanel({ focus, onSelectTab }: {
  focus: ConnectionKey | null;
  onSelectTab: (tab: SettingsTab) => void;
}) {
  const strava = useStrava();
  const oura = useOura();
  const cal = useGoogleCal();
  const agent = useAgentReadout();
  const { status: steps, allowanceNote } = useRefresh();
  const gated = useGated() === true;
  const hints = useTerminalHints() === true;
  const connections = useConnections(gated);
  // how a connect that has just come back went; read once, then taken off the
  // address so a reload or a copied link does not say it again
  const [result] = useState(() => parseConnectResult(window.location.search));
  useEffect(() => {
    const { pathname, search, hash } = window.location;
    if (parseConnectResult(search)) history.replaceState(null, "", pathname + withoutConnectResult(search) + hash);
  }, []);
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
      fix: <>Resync from the top bar. If it fails again, {hints ? "redo the setup below" : "reconnect below"}.</>,
      steps: () => <StravaCommands />,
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
        <>
          Resync from the top bar. If it fails again,{" "}
          {hints ? <>sign in again with <code style={codeChip}>npm run auth:oura</code>.</> : "reconnect below."}
        </>
      ),
      steps: () => <OuraCommands />,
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
      fix: !hints ? <>Reconnect below, then resync from the top bar.</> : (
        <>
          Sign in again with <code style={codeChip}>npm run auth:google</code> (from <code style={codeChip}>web/</code>; your browser opens),
          then resync. If the sign-in keeps expiring within a week, the consent screen is still in "Testing": see step 2 below.
        </>
      ),
      steps: () => <GoogleCommands />,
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

  // behind the gate the gate knows whether an account is linked, which the
  // snapshots cannot: linked and not synced yet, or synced once and unlinked
  if (gated) {
    for (const c of cards) {
      if (c.key === "coach") {
        if (c.status.state === "missing") c.label = "no readout";
        if (c.status.state === "missing" && !hints) c.status = { ...c.status, problem: "No readout yet. Resync from the top bar to get one." };
        if (c.status.state === "failed" && allowanceNote) {
          c.status = { ...c.status, problem: allowanceNote };
          c.fix = null;
        }
        continue;
      }
      const answer = connections.data?.[c.key];
      // no app to connect to: the card says so where the button would be,
      // and nothing above it may send the athlete to that button
      if (answer?.available === false) {
        if (c.status.state === "missing") {
          c.label = "not available";
          c.status = { ...c.status, problem: null };
        } else if (c.status.state !== "loading") {
          // a snapshot from before the app's credentials went: not "connected",
          // since nothing can refresh it until they are back
          c.label = "not available";
          c.status = { ...c.status, state: "stale", problem: "What you see is from the last sync; it cannot be refreshed until this is set up again." };
        }
        c.fix = null;
        continue;
      }
      const linked = answer?.connected;
      if (linked && c.status.state === "missing") {
        c.label = "not synced yet";
        c.status = { ...c.status, problem: "Linked, with nothing pulled yet. Resync from the top bar." };
      }
      // only on the gate's say-so: no answer is not "unlinked"
      if (linked === false && c.status.state !== "missing" && c.status.state !== "loading") {
        c.label = "not linked";
        c.status = { ...c.status, state: "stale", problem: "What you see is from the last sync. Connect again to keep it current." };
        c.fix = null;
      }
    }
  }

  const working = cards.filter((c) => c.status.state === "ok").length;
  const needs = cards.filter((c) => c.status.state === "stale" || c.status.state === "failed").length;

  return (
    <div className="settings-section">
      <p className="settings-lede">
        Where the coach's data comes from. Tokens stay on {hints ? "this machine" : "the computer that runs Trail Train"}, and
        the <b>resync</b> button in the top bar pulls from every source here.
      </p>
      <p className="eyebrow" role="status" style={{ color: needs ? "var(--lamp)" : "var(--mist-dim)", marginBottom: 16 }}>
        {working} of {cards.length} connected{needs > 0 && ` · ${needs} need${needs === 1 ? "s" : ""} you`}
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {/* a failed connect waits for the gate's answer: a link that still
            holds makes it a reconnect that did not take, not a lost one */}
        {cards.map((c) => <ConnectionCard key={c.key} card={c} focused={focus === c.key} gated={gated} hints={hints}
            result={gated && result?.service === c.key && (result.ok || connections.data || connections.failed) ? result : null}
            before={!isService(c.key) || connections.data?.[c.key]?.connected !== true ? "none"
              : c.status.state === "ok" ? "working" : "on file"} />)}
      </div>
    </div>
  );
}

function ConnectionCard({ card, focused, gated, hints, result, before }: {
  card: Card; focused: boolean; gated: boolean; hints: boolean; result: ConnectResult | null;
  /** the link the gate still has for this service, if any, and whether it is known to work */
  before: LinkBefore;
}) {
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
          {card.label ?? STATE_LABEL[state]}
        </span>
      </div>
      <p className="settings-hint" style={{ marginTop: 6 }}>{role}</p>
      {result && (
        <p role="alert" style={{ marginTop: 10, fontSize: 13, lineHeight: 1.55, color: result.ok ? "var(--pine)" : "var(--ember)" }}>
          {connectMessage(result, before)}
        </p>
      )}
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
      {/* behind the gate the button is the setup; the commands below it are
          for the owner, whose machine they run on */}
      {gated && isService(key) && <ConnectService service={key} />}
      {hints && state !== "loading" && (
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
