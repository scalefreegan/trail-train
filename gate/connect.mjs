// Connecting Strava, Oura and Google Calendar from the browser
// (docs/PRD-accounts.md, "Connecting Strava, Oura and Google Calendar from the
// browser").
//
// Before the gate, each connection was a CLI command with a throwaway
// localhost:5174 callback server, which only works for someone sitting at the Mac.
// Here the same OAuth dance runs through the gate:
//
//   GET /__gate/connect/<svc>           302 to the provider's consent page
//   GET /__gate/connect/<svc>/callback  the provider sends the browser back here
//                                       with a code; it is exchanged server-side
//                                       and the tokens land in the person's
//                                       secrets home, then 303 to settings
//   GET /__gate/connections             which of the three hold a refresh token
//
// The files written are exactly the ones the sync scripts already read, in
// the same shape, so `node scripts/sync-*.mjs` with TRAIL_SECRETS_HOME set
// just works:
//
//   strava  <home>/.config/strava-mcp/config.json  { clientId, clientSecret, accessToken, refreshToken, expiresAt }
//   oura    <home>/.config/oura/config.json        { clientId, clientSecret, accessToken, refreshToken, expiresAt, scope }
//   google  <home>/.config/google/tokens.json      { accessToken, refreshToken, expiresAt, scope }
//           <home>/.config/google/config.json      { clientId, clientSecret } (not the owner)
//
// <home> is the person's TRAIL_SECRETS_HOME, or, for the owner, the machine's
// own home directory: the owner's backend has no TRAIL_SECRETS_HOME, so an
// owner connect rewrites the real ~/.config files. Those are MERGED into, never
// replaced, since they also carry the app credentials and whatever strava-mcp
// keeps there. Anyone else's file is written fresh: there is nothing in it
// worth keeping, and reading it first would follow whatever it points at.
//
// App credentials (client id + secret) are the owner's, read from the owner's
// machine-level files on every use, so editing one needs no restart. Every
// refresh path in scripts/ needs the id and secret next to the refresh token
// (strava-auth.mjs ensureToken, sync-oura.mjs loadConfig, google-keys.mjs
// readCredentials), so a non-owner's files get a copy.
//
// `state` is 32 random bytes, kept in memory against the session that
// started the flow and that service, for ten minutes, and used once: any
// callback consumes it, whatever the outcome. A code arriving with no
// matching state is never exchanged, which is what stops someone else's
// Strava from being planted in a person's account (login CSRF's twin).
// Google also gets PKCE. A gate restart mid-flow loses the state, and the
// person just presses Connect again.
//
// One callback URI per provider. The owner registers one redirect URI with
// Google and Oura, but opens the app on two origins (localhost at the Mac,
// the tailnet name elsewhere), and a session cookie belongs to one origin
// only. So every connect sends the provider back to one canonical origin
// (config.mjs, connectOriginFor), and a callback that lands on an origin
// other than the one Connect was pressed on is first bounced back there —
// code, state and all, consuming nothing — where the session that started
// the flow is, and every check above runs exactly as for a same-origin flow.
// The token exchange names the canonical redirect_uri, as the authorize step
// did. The bounce goes only to the origin recorded with that state, which
// was one of gate.json's origins when Connect was pressed and still has to be.

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { safeEqual } from './google.mjs'
import { writePrivateJson } from './store.mjs'

export const CONNECT_TTL_MS = 10 * 60_000
const EXCHANGE_TIMEOUT_MS = 15_000

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
const epochS = (ms) => Math.floor(ms / 1000)
/** A whole number of seconds from the provider, or the fallback. */
const seconds = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : fallback)
/** Scopes as the provider spells them (Strava: commas, everyone else: spaces). */
const scopeList = (s) => String(s).split(/[\s,]+/).filter(Boolean)

/**
 * The three providers, as data. `granted` is asked only when the provider
 * says what the person actually ticked (Strava on the callback URL, the others
 * in the token response): consent pages let people untick scopes, and a
 * connection that cannot read activities or events would only fail later, in
 * a sync, with a 403 nobody connects back to this click.
 */
export const PROVIDERS = {
  strava: {
    name: 'Strava',
    authorizeUrl: 'https://www.strava.com/oauth/authorize',
    tokenUrl: 'https://www.strava.com/oauth/token',
    // What strava-mcp asks for. read_all, so runs set to "only you" sync too.
    scope: 'read,activity:read_all',
    // Strava skips its consent page for an app the athlete already approved;
    // a Connect button should always show what it is granting.
    authorizeExtra: { approval_prompt: 'force' },
    // localhost and 127.0.0.1 are always allowed callback domains, whatever
    // the app's registered one (config.mjs, connectOriginFor).
    loopbackCallbacks: true,
    tokenFile: (home) => path.join(home, '.config', 'strava-mcp', 'config.json'),
    credsFile: (home) => path.join(home, '.config', 'strava-mcp', 'config.json'),
    credsDisplay: '~/.config/strava-mcp/config.json',
    grantedScope: (query) => query.get('scope'),
    granted: (scopes) => scopes.includes('activity:read') || scopes.includes('activity:read_all'),
    record: (tok, now) => ({
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      // Strava sends the expiry itself; expires_in is the fallback.
      expiresAt: seconds(tok.expires_at, epochS(now) + seconds(tok.expires_in, 6 * 3600)),
    }),
  },
  oura: {
    name: 'Oura',
    authorizeUrl: 'https://cloud.ouraring.com/oauth/authorize',
    tokenUrl: 'https://api.ouraring.com/oauth/token',
    // scripts/sync-oura.mjs SCOPES.
    scope: 'daily heartrate tag personal',
    tokenFile: (home) => path.join(home, '.config', 'oura', 'config.json'),
    credsFile: (home) => path.join(home, '.config', 'oura', 'config.json'),
    credsDisplay: '~/.config/oura/config.json',
    grantedScope: (_query, tok) => tok.scope,
    // Sleep, readiness and activity all come under "daily"; the rest are extras.
    granted: (scopes) => scopes.includes('daily'),
    record: (tok, now) => ({
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: epochS(now) + seconds(tok.expires_in, 86400),
      scope: tok.scope,
    }),
  },
  google: {
    name: 'Google Calendar',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    // scripts/sync-google-cal.mjs SCOPES, and nothing more.
    scope: 'https://www.googleapis.com/auth/calendar.readonly',
    // offline + consent: Google only hands out a refresh token when asked for
    // one, and only on a consent screen the person actually saw.
    authorizeExtra: { access_type: 'offline', prompt: 'consent' },
    pkce: true,
    tokenFile: (home) => path.join(home, '.config', 'google', 'tokens.json'),
    credsFile: (home) => path.join(home, '.config', 'google', 'config.json'),
    credsDisplay: '~/.config/google/config.json',
    // scripts/google-keys.mjs's fallback when that file has no credentials.
    credsEnv: ['GOOGLE_CAL_API_CLIENT_ID', 'GOOGLE_CAL_API_CLIENT_SECRET'],
    grantedScope: (_query, tok) => tok.scope,
    granted: (scopes) => scopes.includes('https://www.googleapis.com/auth/calendar.readonly'),
    record: (tok, now) => ({
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: epochS(now) + seconds(tok.expires_in, 3600),
      scope: tok.scope,
    }),
  },
}

/** Why a callback did not connect: the `reason` the settings page is sent with. */
export const REASONS = ['denied', 'provider_error', 'expired', 'exchange_failed', 'scope', 'no_refresh_token', 'not_configured', 'save_failed']

/** Where the browser goes after a callback. The query sits before the hash
 *  because the settings route (web/src/settings/route.ts) reads the hash as
 *  `#/settings/<tab>/<card>` and nothing else; the hash opens the right card. */
export function settingsLocation(svc, reason) {
  const q = reason
    ? `connect_error=${encodeURIComponent(svc)}&reason=${encodeURIComponent(reason)}`
    : `connected=${encodeURIComponent(svc)}`
  return `/?${q}#/settings/connections/${svc}`
}

async function readJsonObject(file) {
  let text
  try { text = await fs.readFile(file, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') return { missing: true }
    return { bad: `could not be read (${e.code ?? e.message})` }
  }
  let v
  try { v = JSON.parse(text) } catch { return { bad: 'is not readable JSON' } }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { bad: 'is not a JSON object' }
  return { value: v }
}

const filled = (s) => typeof s === 'string' && s.trim() !== ''

/** Drop undefined fields, so a merge never erases a key the provider simply
 *  did not mention this time (Oura's scope, say). */
const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))

/**
 * @param {{
 *   ownerHome?: string,
 *   env?: NodeJS.ProcessEnv,
 *   fetch?: typeof globalThis.fetch,
 *   clock?: () => number,
 *   log?: (m: string) => void,
 * }} [opts]
 */
export function createConnector({
  ownerHome = os.homedir(),
  env = process.env,
  fetch = globalThis.fetch,
  clock = Date.now,
  log = (m) => console.error(m),
} = {}) {
  /** @type {Map<string, {svc: string, state: string, verifier: string|null, redirectUri: string, returnOrigin: string, expiresAt: number}>} */
  const pending = new Map()
  const pendingKey = (token, svc) => `${sha256(token)}:${svc}`

  /**
   * The owner's app credentials for one provider, or what is wrong with them.
   * @returns {Promise<{ok: true, clientId: string, clientSecret: string} | {ok: false, file: string, problem: string, env?: string[]}>}
   */
  async function appCredentials(svc) {
    const p = PROVIDERS[svc]
    const r = await readJsonObject(p.credsFile(ownerHome))
    if (r.value && filled(r.value.clientId) && filled(r.value.clientSecret)) {
      return { ok: true, clientId: r.value.clientId.trim(), clientSecret: r.value.clientSecret.trim() }
    }
    if (p.credsEnv) {
      const [id, secret] = p.credsEnv.map((k) => env[k])
      if (filled(id) && filled(secret)) return { ok: true, clientId: id.trim(), clientSecret: secret.trim() }
    }
    const problem = r.missing ? 'does not exist' : r.bad ?? 'has no clientId and clientSecret'
    return { ok: false, file: p.credsDisplay, problem, env: p.credsEnv }
  }

  /** Where a person's tokens live: the machine's home for the owner, their
   *  own TRAIL_SECRETS_HOME for everyone else. */
  const secretsHome = (who) => (who.owner ? ownerHome : who.secrets)

  /**
   * GET /__gate/connect/<svc>: remember a fresh state against this session,
   * then send the browser to the provider. Returns either a redirect target
   * or the credentials problem for the error page.
   *
   * `origin` is where the provider sends the browser back (the canonical
   * one, see the top); `returnOrigin` the one Connect was pressed on, where
   * the callback is finished. The same unless the person is elsewhere.
   * @param {{svc: string, token: string, origin: string, returnOrigin?: string}} p
   */
  async function start({ svc, token, origin, returnOrigin = origin }) {
    const p = PROVIDERS[svc]
    const creds = await appCredentials(svc)
    if (!creds.ok) return { unavailable: creds }

    const now = clock()
    for (const [k, v] of pending) if (v.expiresAt <= now) pending.delete(k)

    const state = crypto.randomBytes(32).toString('base64url')
    const verifier = p.pkce ? crypto.randomBytes(32).toString('base64url') : null
    // The configured origin chosen for this provider (the caller's), so it
    // is the URI the owner registered with it.
    const redirectUri = `${origin}/__gate/connect/${svc}/callback`
    // One flow per session per service: pressing Connect again replaces it.
    pending.set(pendingKey(token, svc), { svc, state, verifier, redirectUri, returnOrigin, expiresAt: now + CONNECT_TTL_MS })

    const url = new URL(p.authorizeUrl)
    url.searchParams.set('client_id', creds.clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', p.scope)
    url.searchParams.set('state', state)
    for (const [k, v] of Object.entries(p.authorizeExtra ?? {})) url.searchParams.set(k, v)
    if (verifier) {
      url.searchParams.set('code_challenge', crypto.createHash('sha256').update(verifier).digest('base64url'))
      url.searchParams.set('code_challenge_method', 'S256')
    }
    return { location: url.toString() }
  }

  /**
   * GET /__gate/connect/<svc>/callback. Always answers with where to send the
   * browser: the settings page, with `connected` or `connect_error` + reason.
   * @param {{svc: string, token: string, query: URLSearchParams,
   *   who: {key: string, owner: boolean, secrets?: string}}} p
   */
  async function callback({ svc, token, query, who }) {
    const fail = (reason, why) => {
      if (why) log(`[gate] ${svc} connect for ${who.key} failed: ${why}`)
      return { location: settingsLocation(svc, reason), reason }
    }

    // Single use: whatever happens next, this state is spent.
    const key = pendingKey(token, svc)
    const flow = pending.get(key)
    pending.delete(key)

    // The provider's own refusal ("Cancel" on the consent page) writes
    // nothing, so it is reported before the state is even looked at.
    const error = query.get('error')
    if (error) return fail(error === 'access_denied' ? 'denied' : 'provider_error', error === 'access_denied' ? null : `the provider said ${JSON.stringify(error.slice(0, 80))}`)

    if (!flow || flow.expiresAt <= clock()) return fail('expired', flow ? 'it took longer than ten minutes' : null)
    if (!safeEqual(query.get('state') ?? '', flow.state)) return fail('expired', 'state did not match the one this session was given')
    const code = query.get('code')
    if (!code) return fail('provider_error', 'no code on the callback')

    const creds = await appCredentials(svc)
    if (!creds.ok) return fail('not_configured', `${creds.file} ${creds.problem}`)

    const p = PROVIDERS[svc]
    let tok
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: flow.redirectUri,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
      })
      if (flow.verifier) body.set('code_verifier', flow.verifier)
      const r = await fetch(p.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      })
      const text = await r.text()
      // The error body is the provider's explanation ("invalid_grant"), worth
      // a log line; a success body holds the tokens and is never logged.
      if (!r.ok) return fail('exchange_failed', `token endpoint answered ${r.status} ${text.slice(0, 200)}`)
      try { tok = JSON.parse(text) } catch { return fail('exchange_failed', 'token endpoint answered something that is not JSON') }
    } catch (e) {
      return fail('exchange_failed', `token endpoint unreachable (${e.name === 'TimeoutError' ? 'timed out' : e.message})`)
    }
    if (!tok || !filled(tok.access_token)) return fail('exchange_failed', 'no access token in the answer')
    // Without one the connection dies with the access token, in hours.
    if (!filled(tok.refresh_token)) return fail('no_refresh_token', 'no refresh token in the answer')
    const said = p.grantedScope(query, tok)
    if (typeof said === 'string' && !p.granted(scopeList(said))) return fail('scope', `granted only "${said.slice(0, 200)}"`)

    try {
      await save(svc, who, p.record(tok, clock()), creds)
    } catch (e) {
      return fail('save_failed', e.message)
    }
    log(`[gate] ${svc} connected for ${who.key}`)
    return { location: settingsLocation(svc), connected: true }
  }

  /** Write one connection's files into the person's secrets home. */
  async function save(svc, who, tokens, creds) {
    const p = PROVIDERS[svc]
    const home = secretsHome(who)
    const tokenFile = p.tokenFile(home)
    if (who.owner) {
      await mergeInto(tokenFile, defined(tokens))
      return
    }
    const appCreds = { clientId: creds.clientId, clientSecret: creds.clientSecret }
    const files = p.credsFile(home) === tokenFile
      ? [[tokenFile, { ...appCreds, ...defined(tokens) }]]
      // Google's credentials file first: a token file with no credentials
      // beside it cannot refresh, while credentials alone are harmless.
      : [[p.credsFile(home), appCreds], [tokenFile, defined(tokens)]]
    for (const [file, data] of files) {
      await insideSecrets(home, file)
      await writePrivateJson(file, data)
    }
  }

  /**
   * The owner's file, merged: every field already there survives unless this
   * connect replaces it. A symlinked file (dotfiles kept elsewhere) is written
   * where it points, so the link survives too. An unreadable file is left
   * alone — overwriting it would drop whatever it held.
   */
  async function mergeInto(file, patch) {
    let target = file
    try { target = await fs.realpath(file) } catch (e) { if (e.code !== 'ENOENT') throw e }
    const r = await readJsonObject(target)
    if (r.bad) throw new Error(`${target} ${r.bad} — fix or remove it, then connect again`)
    await writePrivateJson(target, { ...(r.value ?? {}), ...patch })
  }

  /**
   * A non-owner's file must land inside their own secrets home. The final
   * name is replaced by the atomic rename (a symlink there is overwritten,
   * not followed), but a symlinked DIRECTORY on the way would carry the write
   * somewhere else — into the owner's ~/.config, say.
   */
  async function insideSecrets(home, file) {
    const dir = path.dirname(file)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const [realHome, realDir] = await Promise.all([fs.realpath(home), fs.realpath(dir)])
    if (realDir !== realHome && !realDir.startsWith(realHome + path.sep)) {
      throw new Error(`${dir} leads outside ${home} — refusing to write there`)
    }
  }

  /**
   * GET /__gate/connections: per provider, whether this person holds a
   * refresh token (connected) and whether the owner has set the provider up
   * (available). Booleans only; nothing from the files leaves the gate.
   */
  async function status(who) {
    const home = secretsHome(who)
    const out = {}
    for (const svc of Object.keys(PROVIDERS)) {
      const r = await readJsonObject(PROVIDERS[svc].tokenFile(home))
      out[svc] = { connected: filled(r.value?.refreshToken), available: (await appCredentials(svc)).ok }
    }
    return out
  }

  /**
   * Where the flow a callback carries `state` for was started — the origin
   * to finish it on — or null when no live flow for `svc` has that state.
   * Looks only; the callback there is what uses the flow up.
   * @param {{svc: string, state: string|null}} p
   */
  function returnOriginFor({ svc, state }) {
    if (typeof state !== 'string' || !state) return null
    const now = clock()
    for (const f of pending.values()) {
      if (f.svc === svc && f.expiresAt > now && safeEqual(state, f.state)) return f.returnOrigin
    }
    return null
  }

  return {
    start,
    callback,
    returnOriginFor,
    status,
    appCredentials,
    /** Test-only view of the flows in progress. */
    _pending: pending,
  }
}
