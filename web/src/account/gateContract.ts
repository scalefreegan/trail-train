/* ------------------------------------------------------------------ */
/*  What the page knows about the accounts gate (docs/PRD-accounts.md):*/
/*  the shapes of its browser endpoints, the sign-in address, and the  */
/*  hash a provider connect comes back to. Pure, so it is tested once  */
/*  (scripts/gate-contract.test.mjs).                                  */
/* ------------------------------------------------------------------ */

export const SERVICES = ["strava", "oura", "google"] as const;
export type Service = (typeof SERVICES)[number];

export const SERVICE_NAME: Record<Service, string> = {
  strava: "Strava",
  oura: "Oura",
  google: "Google Calendar",
};

/** GET /__gate/me */
export type Me = { email: string; owner: boolean; dailyAgentRuns: number | null };

/** GET /__gate/connections */
export type Connections = Record<Service, { connected: boolean }>;

export const connectUrl = (svc: Service) => `/__gate/connect/${svc}`;

/** The sign-in page, told to come back to where the athlete was. */
export function loginUrl(at: { pathname: string; search: string; hash: string }): string {
  return `/__gate/login?next=${encodeURIComponent(at.pathname + at.search + at.hash)}`;
}

/** The gate's answer to anything once the session has gone. */
export const isSignedOut = (status: number, body: unknown): boolean =>
  status === 401 && (body as { code?: unknown } | null)?.code === "signed_out";

export type ConnectResult =
  | { ok: true; service: Service }
  | { ok: false; service: Service; reason: string | null };

const isService = (s: string | null): s is Service =>
  !!s && (SERVICES as readonly string[]).includes(s);

/** `…?connected=<svc>` or `…?connect_error=<svc>&reason=<code>` on the hash
    the connect flow redirects to; null for any other hash. */
export function parseConnectResult(hash: string): ConnectResult | null {
  const q = hash.indexOf("?");
  if (q < 0) return null;
  const params = new URLSearchParams(hash.slice(q + 1));
  const done = params.get("connected");
  if (isService(done)) return { ok: true, service: done };
  const failed = params.get("connect_error");
  if (!isService(failed)) return null;
  // shown on screen, and anyone can write a link: only something code-shaped
  const reason = params.get("reason");
  return { ok: false, service: failed, reason: reason && /^[\w.-]{1,64}$/.test(reason) ? reason : null };
}

/** The sentence the Connections tab shows for a finished connect. */
export function connectMessage(r: ConnectResult): string {
  const name = SERVICE_NAME[r.service];
  if (r.ok) return `${name} is connected. Resync from the top bar to pull your data.`;
  if (r.reason === "access_denied") return `${name} was not connected: access was declined.`;
  return `${name} was not connected. Try again.${r.reason ? ` (${r.reason.replace(/_/g, " ")})` : ""}`;
}

/** "owner", or what a day allows. */
export function allowanceLabel(me: Me): string {
  if (me.owner) return "owner";
  if (me.dailyAgentRuns == null) return "no daily AI limit";
  return `${me.dailyAgentRuns} AI ${me.dailyAgentRuns === 1 ? "run" : "runs"} a day`;
}

/** scripts/agent-run.mjs ALLOWANCE_USED_UP, restated for the browser (the
    test holds the two together). */
export const ALLOWANCE_USED_UP = "Today's AI allowance is used up — it resets at midnight.";
