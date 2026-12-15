import { codeChip, codeBlock, olStyle, linkLamp } from "./styles";
import { ConnectService } from "../account/ConnectButton";
import { useGated } from "../account/useGate";

/* The connection steps, written once: settings → Connections shows them all,
   and the today view's "not connected" notices show the ring's and the
   calendar's. Behind the accounts gate each is a Connect button instead:
   nobody reaching the app over the tailnet can run a command on its machine. */

export function StravaSetupSteps() {
  const gated = useGated();
  if (gated == null) return null;
  if (gated) return <ConnectService service="strava" />;
  return <StravaCommands />;
}

export function StravaCommands() {
  return (
    <ol style={olStyle}>
      <li>
        Set up the strava-mcp client (one time): <a href="https://github.com/r-huijts/strava-mcp" target="_blank" rel="noopener noreferrer" style={linkLamp}>r-huijts/strava-mcp ↗</a>
      </li>
      <li>Confirm credentials saved at <code style={codeChip}>~/.config/strava-mcp/config.json</code>.</li>
      <li>Pull data from <code style={codeChip}>web/</code>:<pre style={codeBlock}>npm run sync:strava</pre></li>
    </ol>
  );
}

export function CoachSetupSteps() {
  return (
    <ol style={olStyle}>
      <li>
        Make sure the Claude Code CLI is installed and logged in:
        <pre style={codeBlock}>claude --version</pre>
        <span style={{ fontSize: 12, color: "var(--mist-mute)" }}>
          Uses your existing Claude Code subscription via headless <code style={codeChip}>claude -p</code> — no API key needed.
        </span>
      </li>
      <li>
        From <code style={codeChip}>web/</code> run:
        <pre style={codeBlock}>npm run coach</pre>
        <span style={{ fontSize: 12, color: "var(--mist-mute)" }}>
          Computes deterministic facts → spawns <code style={codeChip}>claude -p</code> with Read access → writes <code style={codeChip}>web/public/coach.json</code>. The dashboard auto-loads it.
        </span>
      </li>
      <li>Or chain it after a sync:<pre style={codeBlock}>npm run sync:all && npm run coach</pre></li>
    </ol>
  );
}

export function OuraSetupSteps() {
  const gated = useGated();
  if (gated == null) return null;
  if (gated) return <ConnectService service="oura" />;
  return <OuraCommands />;
}

export function OuraCommands() {
  return (
    <ol style={olStyle}>
      <li>
        Register an app:{" "}
        <a href="https://cloud.ouraring.com/oauth/applications" target="_blank" rel="noopener noreferrer" style={linkLamp}>cloud.ouraring.com/oauth/applications ↗</a>
        <div style={{ marginTop: 6, color: "var(--mist-mute)", fontSize: 12 }}>
          redirect URI: <code style={codeChip}>http://localhost:5174/oura-callback</code><br />
          scopes: <code style={codeChip}>daily heartrate tag personal</code>
        </div>
      </li>
      <li>
        Save credentials to <code style={codeChip}>~/.config/oura/config.json</code>:
        <pre style={codeBlock}>{`{
  "clientId": "...",
  "clientSecret": "...",
  "redirectUri": "http://localhost:5174/oura-callback"
}`}</pre>
      </li>
      <li>Authorize once (opens browser):<pre style={codeBlock}>npm run auth:oura</pre></li>
      <li>Pull data anytime:<pre style={codeBlock}>npm run sync:oura</pre></li>
    </ol>
  );
}

export function GoogleSetupSteps() {
  const gated = useGated();
  if (gated == null) return null;
  if (gated) return <ConnectService service="google" />;
  return <GoogleCommands />;
}

export function GoogleCommands() {
  return (
    <ol style={olStyle}>
      <li>
        Enable the Calendar API for your GCP project:{" "}
        <a href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com" target="_blank" rel="noopener noreferrer" style={linkLamp}>calendar-json.googleapis.com ↗</a>
      </li>
      <li>
        Configure the OAuth consent screen (External), then <b>publish it</b> so its status reads "In production". Left in "Testing", Google expires the sign-in every 7 days. Publishing needs a home page and a privacy policy link on the Branding page; this project's repository and its <code style={codeChip}>PRIVACY.md</code> will do. Leave the logo empty, or Google asks for verification.
      </li>
      <li>
        Create an OAuth 2.0 Client ID (Web application):
        <div style={{ marginTop: 6, color: "var(--mist-mute)", fontSize: 12 }}>
          redirect URI: <code style={codeChip}>http://localhost:5174/google-callback</code><br />
          scopes: <code style={codeChip}>calendar.readonly</code>
        </div>
      </li>
      <li>
        Save the client credentials to <code style={codeChip}>~/.config/google/config.json</code>:
        <pre style={codeBlock}>{`{ "clientId": "...", "clientSecret": "...",
  "redirectUri": "http://localhost:5174/google-callback" }`}</pre>
        <div style={{ marginTop: 6, color: "var(--mist-mute)", fontSize: 12 }}>
          (or export <code style={codeChip}>GOOGLE_CAL_API_CLIENT_ID</code> / <code style={codeChip}>GOOGLE_CAL_API_CLIENT_SECRET</code> as env vars)
        </div>
      </li>
      <li>Authorize once (opens browser, writes tokens to <code style={codeChip}>~/.config/google/tokens.json</code>):<pre style={codeBlock}>npm run auth:google</pre></li>
      <li>Pull events anytime:<pre style={codeBlock}>npm run sync:google</pre></li>
    </ol>
  );
}
