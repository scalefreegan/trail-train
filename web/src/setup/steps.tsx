import { codeChip, codeBlock, olStyle, linkLamp } from "./styles";

/* The connection steps, written once: the connections drawer on the training
   tab shows them, and so do the today view's "not connected" notices. */

export function OuraSetupSteps() {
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
