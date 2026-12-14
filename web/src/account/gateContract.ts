/* ------------------------------------------------------------------ */
/*  What the page knows about the accounts gate (docs/PRD-accounts.md):*/
/*  the shapes of its browser endpoints, the sign-in address, and the  */
/*  query a provider connect comes back with. Pure, so it is tested once  */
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

/** GET /__gate/connections. `available: false` when the owner has not set up
    that provider's app, so there is nothing to connect to. */
export type Connections = Record<Service, { connected: boolean; available: boolean }>;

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

/** The connect flow redirects to `/?connected=<svc>` or
    `/?connect_error=<svc>&reason=<code>`, both with the service's card as the
    hash; null for any other query. */
export function parseConnectResult(search: string): ConnectResult | null {
  const params = new URLSearchParams(search);
  const done = params.get("connected");
  if (isService(done)) return { ok: true, service: done };
  const failed = params.get("connect_error");
  return isService(failed) ? { ok: false, service: failed, reason: params.get("reason") } : null;
}

/** The query without the connect flow's own parameters. */
export function withoutConnectResult(search: string): string {
  const params = new URLSearchParams(search);
  for (const key of ["connected", "connect_error", "reason"]) params.delete(key);
  const rest = params.toString();
  return rest ? `?${rest}` : "";
}

/** One sentence per reason code. Anything else gets the plain "try again":
    the query is anyone's to write, so none of it is put on screen. */
const WHY: Record<string, (name: string) => string> = {
  denied: () => "access was declined.",
  provider_error: (name) => `${name} reported an error. Try again in a moment.`,
  expired: () => "the sign-in took too long, or had already been used. Try again.",
  exchange_failed: (name) => `${name} would not complete the sign-in. Try again.`,
  scope: () => "a permission it needs was left unticked. Try again and allow everything it asks for.",
  no_refresh_token: (name) => `${name} did not grant lasting access. Remove Trail Train from your ${name} account's connected apps, then connect again.`,
  not_configured: (name) => `this Trail Train has no ${name} app set up. Ask its owner.`,
  save_failed: () => "the sign-in worked but could not be saved. Try again, and tell the owner if it repeats.",
};

/** What is known of the link a failed reconnect leaves behind: none; one the
    gate still has on file; or one the card shows syncing fine (so it is known
    to work, not only to be there). */
export type LinkBefore = "none" | "on file" | "working";

/** The sentence the service's card shows for a finished connect. A failure
    with a link from before was a reconnect that did not take: the link is
    said to still work only when that is known, since a lapsed grant is on
    file all the same. */
export function connectMessage(r: ConnectResult, before: LinkBefore = "none"): string {
  const name = SERVICE_NAME[r.service];
  if (r.ok) return `${name} is connected. Resync from the top bar to pull your data.`;
  const why = r.reason && Object.hasOwn(WHY, r.reason) ? WHY[r.reason](name) : "something went wrong. Try again.";
  if (before === "working") return `${name} was not reconnected: ${why} Your existing link still works.`;
  if (before === "on file") return `${name} was not reconnected: ${why} The link from before is still on file.`;
  return `${name} was not connected: ${why}`;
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
