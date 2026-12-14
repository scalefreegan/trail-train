import { useEffect, useState } from "react";
import {
  useAgentReadout, useBlockConfig, useGoogleCal, useOura, useRefresh, useStrava, useUnits,
  daysUntil, isPast, fmtDuration, type CoachFacts,
} from "../data";
import {
  briefAgeDays, connectionNotices, leadSentences, loadStanding, localDay, readBrief,
  recoveryStanding, upcomingDays, type BriefDay, type ConnectionNotice, type Tone,
} from "./standing";
import { GoogleSetupSteps, OuraSetupSteps, GoogleCommands, OuraCommands } from "../setup/steps";
import { useConnections, useGated, useTerminalHints } from "../account/useGate";
import { ConnectService } from "../account/ConnectButton";
import { SERVICE_NAME } from "../account/gateContract";
import { codeBlock, olStyle } from "../setup/styles";

/* ------------------------------------------------------------------ */
/*  Today — the app's opening screen.                                  */
/*                                                                    */
/*  One call from the coach, the next seven days at one line each,     */
/*  three readings in words, and a notice for each connection that     */
/*  needs the athlete, with its steps in place. Everything else the app knows is one click down: the      */
/*  reasoning behind the call, the trends behind the readings, the     */
/*  six-week plan, the log. Nothing here is computed that the other    */
/*  views do not also show — this view only decides what to leave out. */
/* ------------------------------------------------------------------ */

const TONE_COLOR: Record<Tone, string> = {
  good: "var(--pine)", watch: "var(--lamp)", warn: "var(--ember)", mute: "var(--mist-dim)",
};

const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-10" → "Thu 10", read as a calendar day (no timezone shift). */
function dayLabel(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${WEEKDAY[new Date(y, m - 1, d).getDay()]} ${d}`;
}
/** "2026-09-25" → "Sep 25". */
function shortDate(iso: string): string {
  const [, m, d] = iso.split("-").map(Number);
  return `${MONTH[m - 1]} ${d}`;
}

export type TodayViewProps = {
  facts: CoachFacts;
  /** whether the race tab exists right now (no race, no race plan to link to) */
  hasRaceView: boolean;
  onTrends: () => void;
  /** open the coach rail; `ask` also puts the cursor in its input */
  onCoach: (ask: boolean) => void;
  onView: (view: "training" | "race") => void;
};

export function TodayView({ facts, hasRaceView, onTrends, onCoach, onView }: TodayViewProps) {
  const u = useUnits();
  const { data: agent, missing: agentMissing } = useAgentReadout();
  const oura = useOura();
  const cal = useGoogleCal();
  const strava = useStrava();
  const { currentWeek, activities } = strava;
  const gated = useGated() === true;
  const connections = useConnections(gated);
  // No Strava snapshot at all (a new person): whether it is linked at the gate
  // and only waits for a resync, or not linked (or ungated: not set up) yet.
  // Behind the gate, not said until the gate has answered.
  const stravaMissing = !strava.loading && strava.fetchedAt == null && strava.error === "HTTP 404";
  const noRuns: "unlinked" | "linked" | null = !stravaMissing ? null
    : !gated ? "unlinked"
    : connections.data?.strava.connected === true ? "linked"
    : connections.data || connections.failed ? "unlinked" : null;
  const { race, viewing, totalWeeks } = useBlockConfig();
  const [whyOpen, setWhyOpen] = useState(false);
  const [openDay, setOpenDay] = useState<string | null>(null);
  // "Now" is state, not a render-time Date: re-read each minute and when the
  // tab comes back to the front, but only replaced when the calendar DAY
  // changes — so a tab left open overnight rolls its "Today" row, its week
  // and its "written yesterday" notice without re-rendering every minute.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = () => setNow((prev) => {
      const next = new Date();
      return localDay(next) === localDay(prev) ? prev : next;
    });
    const id = setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", tick); };
  }, []);
  const today = localDay(now);

  const brief = readBrief(agent?.brief);
  const age = briefAgeDays(brief?.for_date ?? null, agent?.generated_at, now);
  const days = upcomingDays(brief, today);
  const totalMi = days.reduce((s, d) => s + (d.dist_mi ?? 0), 0);
  const totalFt = days.reduce((s, d) => s + (d.elev_ft ?? 0), 0);

  const load = loadStanding(facts.acr_dist, facts.acr_elev, facts.d28_dist_mi);
  const recovery = recoveryStanding(oura.days, oura.connected, today);
  const notices = connectionNotices({
    calendarConnected: cal.connected, calendarFetchedAt: cal.data?.fetched_at ?? null, recovery, now,
    // "never connected" is only said once the answer is in: both snapshots
    // read as absent for a moment while they load
  }).filter((n) => n.mode !== "connect" || (n.kind === "calendar" ? cal.missing : !oura.loading));

  const dateLine = `${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][now.getDay()]}, ${MONTH[now.getMonth()]} ${now.getDate()}`;
  // a block week only means something for a race being trained for, and
  // only until it has been run
  const racePast = race ? isPast(race.date) : false;
  const weekLine = race && !viewing && !racePast ? ` · block week ${currentWeek} of ${totalWeeks}` : "";

  const amount = (d: BriefDay) => {
    const parts: string[] = [];
    if (d.dist_mi != null) parts.push(`${u.dist(d.dist_mi, d.dist_mi < 10 ? 1 : 0)} ${u.distUnit}`);
    if (d.elev_ft != null) parts.push(`${u.elev(d.elev_ft)} ${u.elevUnit}`);
    return parts.join(" · ");
  };

  return (
    <div className="today">
      <section className="today-lede" aria-labelledby="today-headline">
        <div className="eyebrow">{dateLine}{weekLine} · coach</div>
        {brief ? (
          <>
            <h1 id="today-headline" className="today-headline">{brief.headline}</h1>
            <p className="today-summary">{brief.summary}</p>
          </>
        ) : agent ? (
          <>
            <h1 id="today-headline" className="today-headline">Where you stand</h1>
            <p className="today-summary">{leadSentences(agent.summary ?? "")}</p>
            <p style={{ fontSize: 13, color: "var(--mist-mute)" }}>
              This readout was written before the short brief existed. Resync to get today's call and the week ahead.
            </p>
          </>
        ) : (
          <>
            <h1 id="today-headline" className="today-headline">{agentMissing ? "No coach readout yet" : "Loading the coach…"}</h1>
            {agentMissing && (noRuns === "unlinked" ? (
              // a resync with no Strava fails at its first step: connecting is step one
              <p className="today-summary">
                Connect Strava first, so the coach has your runs to read:{" "}
                <a href="#/settings/connections/strava">Settings → Connections → Strava</a>. Then resync.
              </p>
            ) : noRuns === "linked" ? (
              <p className="today-summary">Strava is linked, with nothing pulled in yet. Resync to bring your runs in, and the coach will write today's call.</p>
            ) : (
              <p className="today-summary">Resync to have the coach read your training and write today's call.</p>
            ))}
          </>
        )}
        {brief && age != null && age > 0 && (
          <p role="status" style={{ fontSize: 13, color: "var(--lamp)" }}>
            Written {age === 1 ? "yesterday" : `${age} days ago`}, so "today" above may mean that day. Resync for a fresh call.
          </p>
        )}
        {agent && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
            {brief && brief.reasons.length > 0 && (
              <button
                type="button" className="today-btn"
                aria-expanded={whyOpen} aria-controls={whyOpen ? "today-why" : undefined}
                onClick={() => setWhyOpen((o) => !o)}
              >
                {whyOpen ? "Hide the reasoning" : "Show the reasoning"}
              </button>
            )}
            <button type="button" className="today-btn" onClick={() => onCoach(true)}>Ask the coach</button>
          </div>
        )}
        {brief && whyOpen && (
          <div id="today-why" className="today-card" style={{ maxWidth: 680, display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="eyebrow">Why the coach says this</div>
            {brief.reasons.map((r, i) => (
              <p key={i} style={{ fontSize: 15, lineHeight: 1.5 }}>
                <strong>{r.title}.</strong> <span style={{ color: "var(--mist-dim)" }}>{r.detail}</span>
              </p>
            ))}
            <button type="button" className="today-link" style={{ alignSelf: "flex-start" }} onClick={() => onCoach(false)}>
              Read the full readout
            </button>
          </div>
        )}
        {/* The ways down, beside the coach's own buttons and as prominent:
            they are this view's tabs in all but name. */}
        <nav className="today-nav" aria-label="Go deeper">
          <span className="eyebrow">Go deeper</span>
          <button type="button" className="today-btn nav" onClick={onTrends}>Trends</button>
          <button type="button" className="today-btn nav" onClick={() => onView("training")}>Plan and run log</button>
          {hasRaceView && <button type="button" className="today-btn nav" onClick={() => onView("race")}>Race plan</button>}
        </nav>
      </section>

      <div className="today-cols">
        <section className="today-week" aria-labelledby="today-week-h">
          <div style={{ display: "flex", alignItems: "baseline", gap: 16, paddingBottom: 10 }}>
            <h2 id="today-week-h" className="eyebrow" style={{ margin: 0 }}>The week ahead</h2>
            {days.length > 0 && totalMi > 0 && (
              <span className="today-amt">
                {u.dist(totalMi, 0)} {u.distUnit}{totalFt > 0 ? ` · ${u.elev(totalFt)} ${u.elevUnit}` : ""}
              </span>
            )}
          </div>
          {days.length > 0 ? days.map((d) => {
            const isToday = d.date === today;
            const open = openDay === d.date;
            const rest = d.dist_mi == null && d.elev_ft == null;
            return (
              <div key={d.date} className="today-row">
                <span className="today-day" style={d.key ? { color: "var(--lamp)" } : undefined}>
                  {isToday ? "Today" : dayLabel(d.date)}
                </span>
                <span style={{ color: rest ? "var(--mist-dim)" : "var(--mist)", fontWeight: d.key ? 600 : 400 }}>
                  {d.title}
                  {d.key && (
                    <span className="eyebrow" style={{ marginLeft: 10, padding: "2px 6px", border: "1px solid var(--lamp-deep)", color: "var(--lamp)", letterSpacing: "0.12em" }}>
                      key
                    </span>
                  )}
                </span>
                {!rest && <span className="today-amt" style={d.key ? { color: "var(--mist)" } : undefined}>{amount(d)}</span>}
                {d.detail && (
                  <div style={{ flexBasis: "100%", paddingLeft: 80, display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start" }}>
                    <button
                      type="button" className="today-link"
                      aria-expanded={open} aria-controls={open ? `today-detail-${d.date}` : undefined}
                      onClick={() => setOpenDay(open ? null : d.date)}
                    >
                      {open ? "Hide details" : "Session details"}
                    </button>
                    {open && (
                      <p id={`today-detail-${d.date}`} style={{ fontSize: 14, lineHeight: 1.55, color: "var(--mist-dim)" }}>{d.detail}</p>
                    )}
                  </div>
                )}
              </div>
            );
          }) : (
            <p className="today-row" style={{ color: "var(--mist-dim)" }}>
              {brief ? "The coach's week has run out. Resync for the next seven days."
                : "No day-by-day week yet. The six-week plan has the coach's current thinking."}
            </p>
          )}
          <div style={{ paddingTop: 14 }}>
            <button type="button" className="today-link" onClick={() => onView("training")}>See the six-week plan</button>
          </div>
        </section>

        <section className="today-side" aria-labelledby="today-stand-h">
          <div style={{ display: "flex", alignItems: "baseline", gap: 16 }}>
            <h2 id="today-stand-h" className="eyebrow" style={{ margin: 0 }}>Where you stand</h2>
            <button type="button" className="today-link" style={{ marginLeft: "auto" }} onClick={onTrends}>See trends</button>
          </div>
          <div className="today-card">
            <div className="eyebrow">Last 7 days</div>
            <div className="today-big">
              {u.dist(facts.d7_dist_mi, 0)} {u.distUnit}
              <span style={{ fontSize: 17, color: "var(--mist-dim)" }}> · {u.elev(facts.d7_elev_ft)} {u.elevUnit}</span>
            </div>
            <div style={{ fontSize: 13, color: "var(--mist-dim)" }}>
              {activities.length === 0 ? "No runs synced yet" : `${facts.sessions_d7} run${facts.sessions_d7 === 1 ? "" : "s"}`}
            </div>
          </div>
          <div className="today-card">
            <div className="eyebrow">Training load</div>
            <div className="today-big" style={{ color: TONE_COLOR[load.tone] }}>{load.label}</div>
            <div style={{ fontSize: 13, color: "var(--mist-dim)" }}>{load.detail}</div>
          </div>
          <div className="today-card">
            <div className="eyebrow">Recovery</div>
            {recovery.state === "fresh" ? (
              <>
                <div className="today-big">
                  {recovery.readiness != null ? recovery.readiness : "—"}
                  <span style={{ fontSize: 17, color: "var(--mist-dim)" }}> readiness</span>
                </div>
                <div style={{ fontSize: 13, color: "var(--mist-dim)" }}>
                  {[recovery.hrv != null ? `HRV ${Math.round(recovery.hrv)} ms` : null,
                    recovery.sleepS != null ? `slept ${fmtDuration(recovery.sleepS)}` : null]
                    .filter(Boolean).join(" · ") || "Recorded"}
                  {recovery.daysAgo > 0 && ` · night of ${shortDate(recovery.lastDay)}`}
                </div>
              </>
            ) : (
              <>
                <div className="today-big" style={{ color: "var(--mist-dim)" }}>
                  {recovery.state === "disconnected" ? "Not connected" : "No data"}
                </div>
                <div style={{ fontSize: 13, color: "var(--mist-dim)" }}>
                  {recovery.state === "disconnected" ? "No ring is connected"
                    : recovery.lastDay ? `Ring last recorded a night on ${shortDate(recovery.lastDay)}`
                    : "The ring has recorded no nights"}
                </div>
              </>
            )}
          </div>
          {notices.map((n) => <ConnectNotice key={n.kind} notice={n} />)}
        </section>
      </div>

      {race && (
        <div className="today-foot">
          <div style={{ flex: "1 1 300px", minWidth: 0 }}>
            <div className="eyebrow">
              {viewing ? "Race on screen · not the training target" : racePast ? "Race day has passed" : "Next race"}
            </div>
            <div style={{ fontFamily: "var(--font-display)", fontWeight: 600, fontSize: 22 }}>{race.name}</div>
            <div style={{ fontSize: 13, color: "var(--mist-dim)" }}>
              {race.date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: race.timeZone })}
              {!racePast && ` · ${countdown(daysUntil(race.date))}`}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One connection that needs the athlete, with what to do about it shown HERE
 * rather than on another tab: a warning when a connection has gone quiet
 * (sign in again), an info when it was never made (first-time setup). Both
 * end the same way — the commands run in a terminal (behind the accounts gate,
 * a Connect button), then a resync.
 */
function ConnectNotice({ notice }: { notice: ConnectionNotice }) {
  const [open, setOpen] = useState(false);
  const { refresh, syncing } = useRefresh();
  const warn = notice.level === "warn";
  const calendar = notice.kind === "calendar";
  const what = calendar ? "calendar" : "ring";
  const gated = useGated() === true;
  const hints = useTerminalHints() === true;
  const connections = useConnections(gated);
  const service = calendar ? "google" : "oura";
  const unavailable = connections.data?.[service]?.available === false;
  // linked at the gate with nothing pulled in yet: it is not "not connected",
  // as the Connections card says ("not synced yet"), and a resync is the step
  const pending = gated && notice.mode === "connect" && connections.data?.[service]?.connected === true;
  // behind the gate, offer the steps only once it is known there is something to connect
  const offered = !unavailable && !pending && (!gated || connections.data != null || connections.failed);
  const id = `connect-${notice.kind}`;
  const resync = (
    <button type="button" className="today-btn" disabled={syncing} onClick={refresh} style={{ marginTop: 6 }}>
      {syncing ? "Syncing…" : "Resync now"}
    </button>
  );
  const Full = calendar ? GoogleSetupSteps : OuraSetupSteps;
  const Commands = calendar ? GoogleCommands : OuraCommands;
  return (
    <div
      className="today-card" role="group" aria-label={`${what} connection`}
      style={{ borderColor: warn ? "var(--lamp-deep)" : "var(--edge-bright)" }}
    >
      <div className="eyebrow" style={{ color: warn ? "var(--lamp)" : "var(--mist-dim)" }}>
        {unavailable && !warn ? "Not available" : warn ? "Needs you" : pending ? "Not synced yet" : "Optional · set up"}
      </div>
      <p style={{ marginTop: 6, fontSize: 15, lineHeight: 1.5 }}>
        {pending
          ? `${SERVICE_NAME[service]} is linked, with nothing pulled in yet. Resync to bring it in.`
          : notice.text}
      </p>
      {pending && resync}
      {/* nothing to connect to: say so here, as the Connections card does */}
      {unavailable && <ConnectService service={service} />}
      {offered && (
        <button
          type="button" className="today-btn" style={{ marginTop: 12 }}
          aria-expanded={open} aria-controls={open ? id : undefined}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "Hide the steps" : `Show how to ${notice.mode} the ${what}`}
        </button>
      )}
      {offered && open && (
        <div id={id} className="today-steps">
          {gated ? (
            <>
              {notice.mode === "reconnect" && !calendar && <p>Open the Oura app on your phone and let the ring sync. Still nothing? Reconnect.</p>}
              <Full />
              {hints && (
                <details>
                  <summary>Or from a terminal, in the project's web folder</summary>
                  <Commands />
                </details>
              )}
              <p>Then pull the data in:</p>
              {resync}
            </>
          ) : notice.mode === "connect" ? (
            <>
              <p>One-time setup. Commands run in a terminal, from the project's web folder.</p>
              <Full />
              <p>Then pull the data in:</p>
              {resync}
            </>
          ) : calendar ? (
            <>
              <ol style={olStyle}>
                <li>
                  In a terminal, from the project's web folder, sign in again (your browser opens):
                  <pre style={codeBlock}>npm run auth:google</pre>
                </li>
                <li>Then pull the calendar in:<br />{resync}</li>
              </ol>
              <p>
                If the sign-in expires again within a week, the Google consent screen is still in "Testing".
                Publish it (step 2 of the full setup) and sign in once more.
              </p>
              <details>
                <summary>Full setup steps</summary>
                <Full />
              </details>
            </>
          ) : (
            <>
              <ol style={olStyle}>
                <li>Open the Oura app on your phone and let the ring sync.</li>
                <li>Then pull the readings in:<br />{resync}</li>
                <li>
                  Still nothing? Sign in again from a terminal, in the project's web folder, then resync:
                  <pre style={codeBlock}>npm run auth:oura</pre>
                </li>
              </ol>
              <details>
                <summary>Full setup steps</summary>
                <Full />
              </details>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function countdown(days: number): string {
  if (days <= 1) return days === 0 ? "today" : "tomorrow";
  if (days < 21) return `${days} days away`;
  return `about ${Math.round(days / 7)} weeks away`;
}
