# PRD: accounts — Google sign-in, one athlete per account

Status: in progress on branch `accounts` (2026-12-13).

## Why

trail-train is a single-athlete tool: one checkout, one set of JSON files, one
set of machine-level OAuth tokens. Aaron wants another runner to be able to use
it too, with their own data, without giving them the run of his.

Decisions (Aaron, 2026-12-13):

- **One person per account.** No families, no shared accounts, no roles beyond
  "owner" and "everyone else".
- **Reached over the tailnet.** The app keeps running on Aaron's Mac. Other
  people reach it through Tailscale machine sharing + `tailscale serve`
  (https). Nothing is exposed to the public internet.
- **Invite-only.** Only emails on an allowlist can create an account. Anyone
  else who signs in with Google sees "ask Aaron for access".
- **Paid AI runs are shared, with a daily cap.** Everyone's coach, intake and
  plan runs spend Aaron's Claude account via `claude -p`; non-owners get a
  small daily allowance. The owner is uncapped.

## Shape: a gate in front of one app process per person

```
browser ──https──> tailscale serve ──> gate (:38100) ──> owner's vite (:38110, root = the checkout)
                                                    └──> user B's vite (:381xx, root = ~/.trail-train/users/<id>/root)
```

- The **gate** (`gate/`, new) owns port 38100. It handles Google sign-in,
  sessions, the user registry, and reverse-proxies every other request
  (HTTP + WebSocket, for Vite HMR) to the signed-in person's own backend.
- Each **backend** is the existing, unchanged-in-spirit Vite dev server,
  started by the gate with its own `TRAIL_PROJECT_ROOT`. The app already
  routes every read and write through that one root (built for the
  Playwright suite, see `scripts/lib.mjs` `projectRoot()` and
  `web/tests/launch.mjs`), so per-person data needs no storage rewrite.
- The **owner's backend** uses the checkout as its root and the machine-level
  token stores, exactly as today. Nothing of Aaron's moves.
- Running without the gate (`cd web && npm run dev`) stays exactly as today.

Why not one process with per-request roots: `PROJECT_ROOT` is a module
constant in `web/vite.config.ts`, scripts are imported and cached at request
time, and locks are keyed per server. One process per person keeps every
existing guarantee and costs a few hundred MB of RAM per active person.

## Contracts between the pieces

### Backend environment (set by the gate; all optional, unset = today's behavior)

| Variable | Meaning |
|---|---|
| `TRAIL_PROJECT_ROOT` | existing: the person's data root |
| `TRAIL_PORT` | new: the port vite listens on (default 38100, strictPort kept) |
| `TRAIL_SECRETS_HOME` | new: directory that replaces `os.homedir()` for the third-party token stores: `<it>/.config/strava-mcp/config.json`, `<it>/.config/oura/config.json`, `<it>/.config/google/{config,tokens}.json`. Unset = `os.homedir()` |
| `TRAIL_AGENT_DAILY_CAP` | new: max `claude` spawns per local calendar day for this root. Unset or empty = unlimited |
| `TRAIL_GATED` | new: `1` when running behind the gate (UI shows "Connect" buttons and the account menu instead of CLI instructions) |
| `TRAIL_ALLOWED_ORIGINS` | existing: the gate passes its proxied origin so the backend's `crossSiteBlocked` accepts it |
| `TRAIL_ROOT_QUOTA_MB` | new: what a friend's root may hold, in MB (default 1024); routes that add files answer 507 past it. Ignored for the owner |

### Daily cap on paid runs

- One shared helper in `scripts/agent-run.mjs` (e.g. `claimAgentRun(root)`)
  is called before **every** `claude` spawn: `runClaudeJson` in
  `agent-run.mjs` and the chat endpoint's own spawn in `web/vite.config.ts`.
  Retries count as runs.
- Counter file: `<root>/.trail/agent-usage.json` `{ "date": "YYYY-MM-DD", "count": n }`
  (local date). Claims must be safe across processes (the vite process and
  the script child processes it spawns both claim), e.g. an exclusive
  lockfile around read-modify-write.
- Over the cap: the run is refused before spawning, with a message the
  existing failure classification surfaces like a usage limit:
  "Today's AI allowance is used up — it resets at midnight."
  `TRAIL_FAKE_AGENT` runs still count (so the cap is testable without spend).

### Gate data home: `TRAIL_GATE_HOME` (default `~/.trail-train`, mode 700)

```
gate.json          config, edited by hand (see below)
users.json         registry: google sub -> { id, email, createdAt }
sessions.json      sha256(session token) -> { sub, expiresAt }
users/<id>/root/   the person's TRAIL_PROJECT_ROOT
users/<id>/secrets/ the person's TRAIL_SECRETS_HOME (mode 700)
logs/<id>.log      backend stdout/stderr
```

`gate.json`:

```json
{
  "googleClientId": "….apps.googleusercontent.com",
  "owner": "owner@gmail.com",
  "origins": ["http://localhost:38100", "https://<mac>.<tailnet>.ts.net"],
  "connectOrigin": "https://<mac>.<tailnet>.ts.net",
  "defaultDailyAgentRuns": 10,
  "users": [{ "email": "friend@gmail.com", "dailyAgentRuns": 10 }]
}
```

- `owner` is always allowed and maps to the checkout root. Allowlist checks
  are by verified email, on every request (so removing someone from
  `users` locks them out at once); the account itself is keyed by Google's
  `sub`, so one Google identity = one account.
- With no `gate.json`, the gate refuses to start and says what to create.
- `connectOrigin` (optional): the origin whose `/__gate/connect/<svc>/callback`
  the providers send people back to, i.e. the one redirect URI to register
  with each. One of `origins`, and an https, non-loopback one: a localhost,
  127.x, `[::1]` or plain-http value is a config error naming `connectOrigin`
  (or `connectOrigin.<svc>`), like any other invalid gate.json,
  because every Connect is sent there and a friend's would land on their own
  machine. Either a string (every provider) or
  `{ "google": …, "oura": …, "strava": … }`. Unset, it is the first https
  origin in `origins` (the tailnet one), except that Strava, which always
  accepts a localhost callback, keeps a Connect pressed on localhost there;
  with no https origin at all, it is the origin in use. A Connect pressed on
  another origin (the owner at the Mac, on localhost) is sent back there
  from the callback before anything is checked or exchanged, because the
  session cookie belongs to that origin; the browser doing the Connect must
  be able to open `connectOrigin`.

### Sign-in

- `GET /__gate/login` serves a small static page with Google's GIS button
  (`https://accounts.google.com/gsi/client`, popup mode), the same pattern as
  `schoolhouse-arcade/web/src/arcade/SignIn.tsx`. The **nonce is
  server-issued**: the page response sets a short-lived httpOnly
  `tt_nonce_<first 8 characters of the nonce>` cookie (Path=/__gate,
  SameSite=Strict, Max-Age 30 minutes) and passes the same value to
  `google.accounts.id.initialize`. Each page has a cookie of its own, and no
  response rewrites another page's: a page load clears only nonces that can
  no longer sign in and the oldest past the newest eight, a sign-in clears
  only the one it spent. So every sign-in page open in a browser can sign in,
  including tabs that all load at the same moment when a session ends.
- `POST /__gate/google { credential }` verifies the ID token with `jose`
  (`createRemoteJWKSet("https://www.googleapis.com/oauth2/v3/certs")`,
  issuer `https://accounts.google.com` or `accounts.google.com`,
  audience = `googleClientId`, `email_verified === true`,
  `nonce` one of the `tt_nonce_*` cookies', issued by this gate and spent once), checks the allowlist, creates the account
  and its root on first sign-in, and starts a session.
- Session: 32 random bytes, cookie `tt_session` (HttpOnly, SameSite=Lax,
  Path=/, Secure when the request came in over an https origin), stored as
  its SHA-256 with a 30-day sliding expiry. `POST /__gate/logout` ends it.
- `GET /__gate/me` → `{ email, owner, dailyAgentRuns }` (401 when signed out).
- Sign-in attempts are throttled per client.
- No client secret is involved in sign-in. The Google client needs its
  origins under "Authorized JavaScript origins".

### Gate request handling

- Host must be one of the configured origins' hosts (DNS rebinding);
  state-changing requests must carry an allowed `Origin` (or be
  `Sec-Fetch-Site: same-origin`).
- Signed out: page navigations redirect to `/__gate/login?next=…`; anything
  else gets `401 {"code":"signed_out"}`.
- Signed in: proxy to the person's backend, starting it on demand (the owner's
  starts with the gate). While it boots, navigations get a "starting your
  app…" page that refreshes. Crashed backends restart with backoff. The gate
  stops its children when it exits.
- Forwarded requests: `tt_session` / `tt_nonce_*` (every `tt_` cookie) stripped from `Cookie`,
  `Host` rewritten to the backend's loopback address. Backends listen on
  loopback only.

### New person's root (built on first sign-in)

Same recipe as `web/tests/launch.mjs`, minus the fixtures: real
`config/` (with the committed `*.example.json` files), empty `races/`,
`web/public/` with `favicon.svg` and `icons.svg`, and symlinks
`scripts -> <checkout>/scripts`, `web/src -> <checkout>/web/src`. There is
no setup wizard: the person lands on Today, which points them at Settings →
Connections → Strava, then a resync.

### Connecting Strava, Oura and Google Calendar from the browser (phase 2)

Today each connection is a CLI command with a throwaway localhost callback
server. A remote person can't run those, so the gate gets
`/__gate/connect/{strava,oura,google}` (start) and `/…/callback` routes that
write tokens into the person's `TRAIL_SECRETS_HOME` in exactly the shapes the
sync scripts already read. App credentials (client id/secret) come from the
owner's existing config files. Settings → Connections (and Today's
connection notices) show "Connect" buttons when `TRAIL_GATED=1`.

## Owner to-dos (not code)

- Google Cloud (`trail-train` project): add the JavaScript origins
  (`http://localhost:38100`, `https://<mac>.<tailnet>.ts.net`) to the Web
  client; for Calendar, add the new redirect URI and the friend as a test user
  (the consent screen is in testing mode with a sensitive scope).
- Strava: new API apps have athlete capacity 1 ("Single Player Mode"); raise
  it to 10 in the API settings dashboard and submit the app for review —
  extra athletes cannot authenticate until it is reviewed.
- Tailscale: `tailscale serve --bg https / http://localhost:38100`, then share
  the machine with the friend.
- Write `~/.trail-train/gate.json`.

## Phases

1. **Seams** (backend env vars above, cap) and **gate core** (sign-in,
   sessions, registry, roots, supervisor, proxy) — in parallel.
2. Browser connect flows, account menu / sign-out in the app, Mac launcher
   starts the gate, README / PRIVACY updates.
3. Review loop and interactive testing, as for v2.
