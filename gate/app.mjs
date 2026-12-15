// The gate's request handling (docs/PRD-accounts.md, "Sign-in" and "Gate
// request handling"), separate from server.mjs so the tests can drive it with
// a local key set, a stub supervisor and an ephemeral port.
//
// Order of checks for every request, and why in this order:
//   1. Host must be one of gate.json's origins — before anything else reads
//      the request, so a DNS-rebinding page never even reaches the cookies.
//   2. A state-changing method must come from one of those origins (CSRF).
//   3. /__gate/* is the gate's own: sign-in, sign-out, "who am I", pages,
//      and connecting Strava / Oura / Google Calendar (connect.mjs).
//   4. Everything else needs a live session whose email is STILL on the
//      allowlist (checked on every request, so an edit to gate.json locks a
//      person out at once), and is proxied to that person's own backend.

import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { accessFor, connectOriginFor, normEmail, originForHost } from './config.mjs'
import { PROVIDERS, createConnector } from './connect.mjs'
import { SignInError, createNonces } from './google.mjs'
import {
  NONCE_COOKIE, SESSION_COOKIE, clientKey, createThrottle, isNavigation, nonceCookieName, originAllowed, originFormTarget, parseCookies,
  readBody, redirect, safeNext, seeOther, sendHtml, sendJson, sendText, serializeCookie,
} from './http-util.mjs'
import { LOGIN_CSP, PAGE_CSP, STARTING_CSP, alreadyLinkedPage, connectUnavailablePage, loginPage, notInvitedPage, startingPage } from './pages.mjs'
import { proxyHttp, proxyUpgrade, refuseUpgrade } from './proxy.mjs'
import { ensureRoot, personPaths } from './roots.mjs'
import { SESSION_TTL_MS } from './store.mjs'
import { backendSpec } from './supervisor.mjs'

const GATE_DIR = path.dirname(fileURLToPath(import.meta.url))
/** /__gate/connect/<svc> and /__gate/connect/<svc>/callback. */
const CONNECT_PATH = /^\/__gate\/connect\/([a-z]+)(\/callback)?$/
/** The owner's backend is one process however many sessions the owner has. */
export const OWNER_KEY = 'owner'
/** How long a backend may be "starting" before the owner's page says why. */
const SAY_WHY_AFTER_MS = 10_000
/** How many open sign-in pages in one browser can each still sign in. */
const MAX_LOGIN_PAGES = 8
/** backendWithin's answer when the wait for a backend's setup ran out. */
const STILL_SETTING_UP = Symbol('still setting up')

const STATIC = {
  '/__gate/login.js': { file: path.join(GATE_DIR, 'public', 'login.js'), type: 'text/javascript; charset=utf-8' },
  '/__gate/gate.css': { file: path.join(GATE_DIR, 'public', 'gate.css'), type: 'text/css; charset=utf-8' },
}

/**
 * @param {{
 *   config: {get: () => any},
 *   store: Awaited<ReturnType<typeof import('./store.mjs').openStore>>,
 *   verify: ReturnType<typeof import('./google.mjs').makeVerifier>,
 *   supervisor: ReturnType<typeof import('./supervisor.mjs').createSupervisor>,
 *   home: string,
 *   checkout: string,
 *   throttle?: ReturnType<typeof createThrottle>,
 *   loginPageThrottle?: ReturnType<typeof createThrottle>,
 *   bootWaitMs?: {navigation: number, other: number},
 *   log?: (m: string) => void,
 *   connector?: ReturnType<typeof createConnector>,
 *   nonces?: ReturnType<typeof createNonces>,
 *   crewShell?: Promise<string|null> | string | null,
 * }} deps
 *
 * `crewShell` is the crew export's prebuilt shell for invited people
 * (crew-shell.mjs) — or the build of it, which a friend's backend waits for
 * before it starts, so it never starts without one the gate could make.
 */
export function createGate({
  config, store, verify, supervisor, home, checkout,
  throttle = createThrottle(),
  // Loading the login page keeps nothing (its nonce is signed, not stored),
  // but it is free to anyone who can reach the gate, so each client gets a
  // generous handful a minute and no more.
  loginPageThrottle = createThrottle({ limit: 30, globalLimit: 600, windowMs: 60_000 }),
  bootWaitMs = { navigation: 1500, other: 15_000 },
  log = (m) => console.error(m),
  connector = createConnector({ log }),
  nonces = createNonces({ home }),
  crewShell = null,
}) {
  let crewShellPath = null
  let crewShellSettled = false
  const crewShellReady = Promise.resolve(crewShell).then((p) => { crewShellPath = p ?? null }, () => {}).finally(() => { crewShellSettled = true })
  const favicon = path.join(checkout, 'web', 'public', 'favicon.svg')
  const NONCE_TTL_S = Math.round(nonces.ttlMs / 1000)

  /** The cookie that carries a session, with the flags the PRD fixes. */
  const sessionCookie = (token, secure) =>
    serializeCookie(SESSION_COOKIE, token, { maxAgeS: SESSION_TTL_MS / 1000, sameSite: 'Lax', secure })
  const clearSession = (secure) => serializeCookie(SESSION_COOKIE, '', { maxAgeS: 0, sameSite: 'Lax', secure })
  // The nonce only travels to the gate's own sign-in POST, so it can be
  // Strict and scoped to /__gate.
  //
  // One browser can have several sign-in pages open at once — a session that
  // ends sends every open app tab there, all at the same moment — and each
  // must be able to sign in, not only the one loaded last. So each page's
  // nonce gets a cookie of its own (nonceCookieName), and no response ever
  // rewrites another page's: a page load sets its own and clears only dead
  // or surplus ones, a sign-in clears only the nonce it spent. Each nonce is
  // still signed, checked against the token and spent once (google.mjs).
  const nonceOpts = (maxAgeS, secure) => ({ path: '/__gate', maxAgeS, sameSite: 'Strict', secure })
  const setNonce = (nonce, secure) => serializeCookie(nonceCookieName(nonce), nonce, nonceOpts(NONCE_TTL_S, secure))
  const clearCookie = (name, secure) => serializeCookie(name, '', nonceOpts(0, secure))
  /** The request's nonce cookies, [name, value], each under the name of the
   *  nonce it holds (anything else is not one this gate set). */
  const nonceCookies = (req) => Object.entries(parseCookies(req.headers.cookie))
    .filter(([name, value]) => name.startsWith(`${NONCE_COOKIE}_`) && name === nonceCookieName(value))
  /**
   * What a sign-in page load clears besides setting its own: the cookies of
   * nonces that can no longer sign in, the oldest live ones past the newest
   * MAX_LOGIN_PAGES - 1, and the dot-separated `tt_nonce` list an earlier
   * gate kept. Pages loading at once all see the same cookies, so they clear
   * the same ones; for a moment a browser may hold a few more than the limit.
   */
  function staleNonceCookies(req, secure) {
    const keep = new Set(nonceCookies(req).filter(([, n]) => nonces.live(n))
      .sort(([, a], [, b]) => nonces.issuedAt(b) - nonces.issuedAt(a))
      .slice(0, MAX_LOGIN_PAGES - 1)
      .map(([name]) => name))
    // Only names the gate could have set go back out in a Set-Cookie.
    return Object.keys(parseCookies(req.headers.cookie))
      .filter((name) => /^tt_nonce(_[A-Za-z0-9_-]{1,64})?$/.test(name) && !keep.has(name))
      .map((name) => clearCookie(name, secure))
  }

  /**
   * The signed-in person behind a request, or null. Also enforces the
   * allowlist: a session whose email has been taken off gate.json is ended
   * here (all of that account's sessions, every device), and their backend
   * stopped.
   * @returns {Promise<null | {user: {id: string, email: string}, sub: string, access: any, token: string, slid: boolean}>}
   */
  async function identify(req, cfg) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
    if (!token) return null
    const s = await store.touchSession(token)
    if (!s) return null
    const user = store.userBySub(s.sub)
    // No account any more, or a second account on an address another
    // account holds (store.mjs, pinOf): the session counts for nothing.
    if (!user || !store.holdsEmail(s.sub)) {
      await store.endSession(token)
      return null
    }
    const access = accessFor(cfg, user.email)
    if (!access) {
      await revoke(s.sub, user)
      return null
    }
    return { user, sub: s.sub, access, token, slid: s.slid }
  }

  /** Which backend a person with `access` uses. */
  const keyFor = (access, user) => (access.owner ? OWNER_KEY : user.id)

  /** What a backend should be started with under `cfg`, or null when nobody
   *  on the list uses it any more. */
  function specFor(key, cfg) {
    if (key === OWNER_KEY) return backendSpec({ key, owner: true, config: cfg, dailyAgentRuns: null })
    const found = store.userById(key)
    const access = found && accessFor(cfg, found.user.email)
    if (!access || access.owner) return null
    return backendSpec({ key, owner: false, config: cfg, dailyAgentRuns: access.dailyAgentRuns, paths: personPaths(home, key), crewShell: crewShellPath })
  }

  // ---------- what each person has open ----------
  //
  // Checking the allowlist on every request is not enough on its own: a
  // WebSocket (Vite's HMR) or an SSE stream (the coach, a resync) opened
  // before an edit to gate.json would otherwise go on carrying that person's
  // traffic for as long as they keep the tab open. So every proxied
  // connection is remembered with whose it is and which backend it reaches,
  // and closed the moment that stops being true: taken off the list, signed
  // out, the session expired, or the backend it reaches stopped.

  /** @type {Set<{key: string, sub: string, token: string, close: () => void}>} */
  const open = new Set()

  /** Remember a proxied connection until `emitter` (its response or socket) closes. */
  function track(conn, emitter) {
    open.add(conn)
    emitter.once('close', () => open.delete(conn))
  }

  /** Close every remembered connection `which` picks; returns how many. */
  function closeWhere(which) {
    let n = 0
    for (const c of [...open]) {
      if (!which(c)) continue
      open.delete(c)
      c.close()
      n++
    }
    return n
  }

  /** May this connection's session still reach `key` under `cfg`? */
  function stillAllowed({ key, sub, token }, cfg) {
    if (!store.sessionAlive(token) || !store.holdsEmail(sub)) return false
    const user = store.userBySub(sub)
    const access = user && accessFor(cfg, user.email)
    return !!access && keyFor(access, user) === key
  }

  /** The record for a connection `who` is about to open to backend `key`,
   *  or null if gate.json or the session has moved on since `identify`. */
  function connectionFor(who, key) {
    const conn = { key, sub: who.sub, token: who.token }
    return stillAllowed(conn, config.get()) ? conn : null
  }

  /** Everything of a person who is no longer on the list: every session
   *  (every device), every open connection, their backend. */
  async function revoke(sub, user) {
    const closed = closeWhere((c) => c.sub === sub)
    const n = await store.endSessionsFor(sub)
    if (n || closed) log(`[gate] ${user.email} is no longer on the allowlist — ended ${n} session(s), closed ${closed} open connection(s)`)
    if (supervisor.get(user.id)) await stopBackend(user.id)
  }

  /** Stop a backend and close whatever was proxied to it. */
  async function stopBackend(key) {
    closeWhere((c) => c.key === key)
    await supervisor.stop(key)
  }

  const sameSpec = (a, b) => !!a && !!b && a.port === b.port &&
    JSON.stringify(Object.entries(a.env).sort()) === JSON.stringify(Object.entries(b.env).sort())

  /**
   * Bring what is running in line with a freshly reloaded gate.json: people
   * taken off it lose everything at once (not on their next request), open
   * connections that now belong to nobody or to another backend (the owner
   * changed) are closed, and any backend whose settings moved — a person's
   * daily allowance, the origins — is restarted with the new ones. A backend
   * whose settings did not change (usually the owner's) is left alone.
   */
  async function reconcile(cfg) {
    for (const { sub, user } of store.allUsers()) {
      if (!accessFor(cfg, user.email)) await revoke(sub, user)
    }
    closeWhere((c) => !stillAllowed(c, cfg))
    for (const key of supervisor.keys()) {
      const running = supervisor.get(key)
      if (!running) continue
      const fresh = specFor(key, cfg)
      if (!fresh) {
        log(`[gate] nobody on the list uses backend "${key}" any more — stopping it`)
        await stopBackend(key)
      } else if (!sameSpec(running.spec, fresh)) {
        log(`[gate] gate.json changed the settings of backend "${key}" — restarting it with them`)
        await stopBackend(key)
        // Asked again after the stop: a later edit may have landed while it
        // ran (the person taken off the list), and its reconcile is queued
        // behind this one — it must not find their backend started again.
        const now = specFor(key, config.get())
        if (now && !supervisor.get(key)) supervisor.ensure(now)
      }
    }
  }

  // One reconcile at a time, in the order the edits landed.
  let reconciling = Promise.resolve()
  config.onChange?.((_prev, next) => {
    reconciling = reconciling.then(() => reconcile(next)).catch((e) => log(`[gate] applying the new gate.json: ${e.stack ?? e.message}`))
  })

  /** Backends being set up right now, so concurrent first requests (the page
   *  and its assets, or sign-in's own kick-off) share one root check. */
  const settingUp = new Map()

  /**
   * The person's backend, started if it is not running yet. Null when, by the
   * time it would start, they are no longer on the list (or now use another
   * backend): a request identified under the old gate.json must not bring
   * back a backend the new one just stopped.
   */
  function backendFor(who) {
    const key = keyFor(who.access, who.user)
    const running = supervisor.get(key)
    if (running) return Promise.resolve(running)
    if (settingUp.has(key)) return settingUp.get(key)
    const p = (async () => {
      if (!who.access.owner) await Promise.all([ensureRoot({ home, id: who.user.id, checkout }), crewShellReady])
      const cfg = config.get()
      const now = accessFor(cfg, who.user.email)
      if (!now || keyFor(now, who.user) !== key) return null
      return supervisor.get(key) ?? supervisor.ensure(specFor(key, cfg))
    })().finally(() => settingUp.delete(key))
    settingUp.set(key, p)
    return p
  }

  /**
   * `backendFor`, waited on for at most `ms` while the crew shell is still
   * being built: a friend's backend waits for that build (seconds after a
   * gate start, three minutes at worst), and a request must not hang on it
   * with nothing to show — it gets the "starting" answer, and the setup goes
   * on without it. STILL_SETTING_UP when the wait ran out.
   */
  function backendWithin(who, ms) {
    const pending = backendFor(who)
    if (who.access.owner || crewShellSettled) return pending
    let timer
    const out = new Promise((resolve) => { timer = setTimeout(resolve, ms, STILL_SETTING_UP) })
    // (race also handles a later rejection of `pending`: a setup that fails
    // after this request gave up on it is the next request's to report)
    return Promise.race([pending, out]).finally(() => clearTimeout(timer))
  }

  /** The owner's backend, started with the gate rather than on first use. */
  function startOwner() {
    return supervisor.ensure(specFor(OWNER_KEY, config.get()))
  }

  function signedOut(req, res, extraHeaders = {}) {
    if (isNavigation(req)) {
      return redirect(res, `/__gate/login?next=${encodeURIComponent(safeNext(req.url))}`, extraHeaders)
    }
    sendJson(res, 401, { code: 'signed_out', error: 'Sign in to Trail Train.' }, extraHeaders)
  }

  /**
   * "Starting your app…". Once a backend has been trying for a while, the
   * owner's page also says why it is not up and where its log is — they are
   * the one who can do something about it, at their Mac. Anybody else is
   * only told it is taking longer: the reason names pids and paths of the
   * owner's machine.
   */
  function notStarted(req, res, b, who) {
    if (isNavigation(req)) {
      const waited = b?.notReadySince != null ? Date.now() - b.notReadySince : 0
      const slow = (b?.failures ?? 0) > 1 || waited >= SAY_WHY_AFTER_MS
      const problem = who?.access.owner && waited >= SAY_WHY_AFTER_MS ? { error: b.lastError ?? null, log: b.logFile ?? null } : null
      return sendHtml(res, 503, startingPage({ url: safeNext(req.url), slow, problem }), { 'content-security-policy': STARTING_CSP, 'retry-after': '2' })
    }
    sendJson(res, 503, { code: 'starting', error: 'Your Trail Train is starting. Try again in a moment.' }, { 'retry-after': '2' })
  }

  async function serveStatic(res, file, type) {
    let body
    try { body = await fs.readFile(file) } catch { return sendText(res, 404, 'not found') }
    res.writeHead(200, { 'content-type': type, 'content-length': body.length, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' })
    res.end(body)
  }

  // ---------- /__gate/* ----------

  async function gateRoute(req, res, cfg, secure, pathname) {
    const query = new URLSearchParams(req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '')
    const get = req.method === 'GET' || req.method === 'HEAD'

    if (get && STATIC[pathname]) return serveStatic(res, STATIC[pathname].file, STATIC[pathname].type)
    if (get && pathname === '/__gate/favicon.svg') return serveStatic(res, favicon, 'image/svg+xml')
    // For the Mac launcher (phase 2): answers without a session, says nothing.
    if (get && pathname === '/__gate/health') return sendText(res, 200, 'Trail Train gate: ok')

    if (get && pathname === '/__gate/login') {
      const next = safeNext(query.get('next') ?? '/')
      const who = await identify(req, cfg)
      if (who) return redirect(res, next, who.slid ? { 'set-cookie': sessionCookie(who.token, secure) } : {})
      const t = loginPageThrottle.take(clientKey(req))
      if (!t.ok) {
        return sendText(res, 429, 'Too many sign-in page loads from here. Wait a minute, then reload.', { 'retry-after': String(t.retryAfterS) })
      }
      const nonce = nonces.issue()
      return sendHtml(res, 200, loginPage({ clientId: cfg.googleClientId, nonce, next }), {
        'content-security-policy': LOGIN_CSP,
        // Google's popup has to be able to talk back to this window.
        'cross-origin-opener-policy': 'same-origin-allow-popups',
        // Its own last, so it stands whatever else is cleared.
        'set-cookie': [...staleNonceCookies(req, secure), setNonce(nonce, secure)],
      })
    }

    if (get && pathname === '/__gate/not-invited') {
      return sendHtml(res, 200, notInvitedPage(), { 'content-security-policy': PAGE_CSP })
    }

    if (get && pathname === '/__gate/already-linked') {
      return sendHtml(res, 200, alreadyLinkedPage(), { 'content-security-policy': PAGE_CSP })
    }

    if (req.method === 'POST' && pathname === '/__gate/google') return signIn(req, res, cfg, secure)

    if (req.method === 'POST' && pathname === '/__gate/logout') {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE]
      if (token) {
        await store.endSession(token)
        // A stream or HMR socket this session opened goes with it.
        closeWhere((c) => c.token === token)
      }
      // Only the HTTP cache goes: a page or API answer cached under this
      // person must not be served to whoever signs in next. Storage stays —
      // signing out and back in keeps the person's own browser data (the
      // coach chat's last messages, cached races); the app wipes it itself
      // when a DIFFERENT person signs in on this browser. "cookies" is left
      // out too: tt_session is cleared by name, and nothing else of the
      // gate's lives in a cookie.
      const headers = { 'set-cookie': clearSession(secure), 'clear-site-data': '"cache"' }
      if (req.headers['sec-fetch-mode'] === 'navigate') {
        res.writeHead(303, { location: '/__gate/login', 'cache-control': 'no-store', 'content-length': 0, ...headers })
        return res.end()
      }
      return sendJson(res, 200, { ok: true }, headers)
    }

    if (get && pathname === '/__gate/me') {
      const who = await identify(req, cfg)
      if (!who) return sendJson(res, 401, { code: 'signed_out', error: 'Sign in to Trail Train.' })
      return sendJson(res, 200, { email: who.access.email, owner: who.access.owner, dailyAgentRuns: who.access.dailyAgentRuns },
        who.slid ? { 'set-cookie': sessionCookie(who.token, secure) } : {})
    }

    if (get && pathname === '/__gate/connections') {
      const who = await identify(req, cfg)
      if (!who) return sendJson(res, 401, { code: 'signed_out', error: 'Sign in to Trail Train.' })
      return sendJson(res, 200, await connector.status(connectionOwner(who)), slidCookie(who, secure))
    }

    // GET only, not HEAD: starting a flow leaves state behind.
    const connect = req.method === 'GET' && pathname.match(CONNECT_PATH)
    if (connect && Object.hasOwn(PROVIDERS, connect[1])) {
      return connectRoute(req, res, cfg, secure, { svc: connect[1], isCallback: !!connect[2], query })
    }

    return sendJson(res, 404, { code: 'not_found', error: 'No such gate page.' })
  }

  const slidCookie = (who, secure) => (who.slid ? { 'set-cookie': sessionCookie(who.token, secure) } : {})

  /** Whose tokens a connect writes: the machine's own for the owner (the
   *  connector knows where that is), the person's secrets home otherwise. */
  const connectionOwner = (who) => who.access.owner
    ? { key: OWNER_KEY, owner: true }
    : { key: who.user.id, owner: false, secrets: personPaths(home, who.user.id).secrets }

  /** GET /__gate/connect/<svc>[/callback] — see connect.mjs. */
  async function connectRoute(req, res, cfg, secure, { svc, isCallback, query }) {
    // handleRequest has matched Host against gate.json, so this is the
    // configured origin the person is actually using.
    const here = originForHost(cfg, req.headers.host)
    if (isCallback) {
      // Back on the canonical origin from a Connect pressed on another one
      // (connect.mjs, "One callback URI per provider"): the session that
      // started it lives there, so that is where it is finished. Before any
      // session check — this origin may have none.
      const back = connector.returnOriginFor({ svc, state: query.get('state') })
      if (back && back !== here && cfg.origins.includes(back)) return seeOther(res, back + req.url)
    }
    const who = await identify(req, cfg)
    if (!who) return signedOut(req, res)
    const headers = slidCookie(who, secure)
    const person = connectionOwner(who)
    if (isCallback) {
      const r = await connector.callback({ svc, token: who.token, query, who: person })
      return seeOther(res, r.location, headers)
    }
    const origin = connectOriginFor(cfg, svc, here, { loopbackOk: !!PROVIDERS[svc].loopbackCallbacks })
    const r = await connector.start({ svc, token: who.token, origin, returnOrigin: here })
    if (r.unavailable) {
      return sendHtml(res, 503, connectUnavailablePage({ name: PROVIDERS[svc].name, svc, owner: person.owner, problem: r.unavailable }),
        { 'content-security-policy': PAGE_CSP, ...headers })
    }
    return redirect(res, r.location, headers)
  }

  /** POST /__gate/google { credential, next } — Google's ID token in, a session out. */
  async function signIn(req, res, cfg, secure) {
    const t = throttle.take(clientKey(req))
    if (!t.ok) {
      return sendJson(res, 429, { code: 'slow_down', error: 'Too many sign-in attempts. Wait a few minutes and try again.' }, { 'retry-after': String(t.retryAfterS) })
    }
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return sendJson(res, 415, { code: 'bad_request', error: 'Expected JSON.' })
    }
    let body
    try { body = JSON.parse(await readBody(req)) } catch (e) {
      if (e.status === 413) {
        return sendJson(res, 413, { code: 'bad_request', error: 'That sign-in request was too large.' }, e.close ? { connection: 'close' } : {})
      }
      return sendJson(res, 400, { code: 'bad_request', error: 'That sign-in request was malformed.' })
    }
    const cookies = parseCookies(req.headers.cookie)
    // Live or not: one that is no longer live is refused by `spend` below
    // with "already used, or timed out", which says more than "not started
    // from this page" would. Capped, so a stuffed Cookie header costs little.
    const held = nonceCookies(req).map(([, n]) => n).slice(0, 4 * MAX_LOGIN_PAGES)
    let identity
    try {
      identity = await verify(body?.credential, { clientId: cfg.googleClientId, nonce: held })
    } catch (e) {
      if (!(e instanceof SignInError)) throw e
      return sendJson(res, 401, { code: e.code, error: e.message })
    }
    // The token checks out and carries one of the cookie's nonces; now that
    // nonce has to be one this gate issued and nobody has used. Spent here,
    // whatever happens next, so the same credential never signs in twice.
    // Only its cookie is cleared; the other pages' stay, for those pages.
    const spent = await nonces.spend(identity.nonce)
    if (spent === 'full') {
      log(`[gate] ${nonces.max} sign-ins in the last ${Math.round(nonces.ttlMs / 60_000)} minutes — refusing more until the oldest expire`)
      return sendJson(res, 503, { code: 'sign_in_busy', error: 'Trail Train has had too many sign-ins in the last half hour. Try again in a few minutes.' }, { 'retry-after': '60' })
    }
    const spentCookie = clearCookie(nonceCookieName(identity.nonce), secure)
    if (spent !== 'ok') {
      return sendJson(res, 401, { code: 'sign_in_expired', error: 'That sign-in was already used, or the page timed out. Reload it and try again.' },
        { 'set-cookie': spentCookie })
    }
    const access = accessFor(cfg, identity.email)
    if (!access) {
      // Deliberately nothing written: no account, no root, no log line with
      // the address. Turning someone away should leave no trace of them.
      return sendJson(res, 403, { code: 'not_invited', error: 'This Trail Train is invite-only — ask its owner for access.' })
    }
    const up = await store.upsertUser({ sub: identity.sub, email: normEmail(identity.email) })
    if (up.taken) {
      // The address belongs to the Google account that first signed in with
      // it (store.mjs, pinOf). Said in the log, with the new account's sub,
      // so the owner can hand the account over — or reset it — in users.json.
      log(`[gate] refused a sign-in as ${normEmail(identity.email)}: that address is linked to account ${up.taken.id}, and this was a different Google account (sub ${identity.sub}) — README, "Sharing it", says how to move or reset the link`)
      return sendJson(res, 403, { code: 'email_taken', error: 'This email is already linked to another Google account — ask the owner of this Trail Train.' })
    }
    const { user, created } = up
    if (created) log(`[gate] new account ${user.id} for ${user.email}`)
    if (!access.owner) await ensureRoot({ home, id: user.id, checkout })
    // A session cookie the browser already held (somebody else's, on a shared
    // machine, or a planted one) is ended rather than left valid beside the
    // new one.
    if (cookies[SESSION_COOKIE]) await store.endSession(cookies[SESSION_COOKIE])
    const token = await store.createSession(identity.sub)
    // Start their app now, so it boots while the browser navigates.
    backendFor({ user, access }).catch((e) => log(`[gate] could not start ${user.id}'s backend: ${e.message}`))
    return sendJson(res, 200, { ok: true, next: safeNext(body?.next ?? '/') }, {
      'set-cookie': [sessionCookie(token, secure), spentCookie],
    })
  }

  // ---------- everything else: the person's app ----------

  async function handleRequest(req, res) {
    // Before anything routes on, or forwards, the target (http-util.mjs).
    if (!originFormTarget(req.url)) return sendText(res, 400, 'Bad request target.')
    const cfg = config.get()
    const origin = originForHost(cfg, req.headers.host)
    if (!origin) return sendText(res, 403, 'Trail Train does not answer on this address.')
    if (!originAllowed(cfg, req)) return sendJson(res, 403, { code: 'cross_origin', error: 'cross-origin request refused' })
    const secure = origin.startsWith('https:')
    const pathname = req.url.split('?')[0]

    if (pathname.startsWith('/__gate/')) return gateRoute(req, res, cfg, secure, pathname)

    const who = await identify(req, cfg)
    if (!who) {
      // A cookie that no longer names a session (expired, signed out
      // elsewhere, taken off the list) is cleared, not sent forever.
      const stale = parseCookies(req.headers.cookie)[SESSION_COOKIE] !== undefined
      return signedOut(req, res, stale ? { 'set-cookie': clearSession(secure) } : {})
    }
    const b = await backendWithin(who, isNavigation(req) ? bootWaitMs.navigation : bootWaitMs.other)
    if (b === STILL_SETTING_UP) return notStarted(req, res, supervisor.get(keyFor(who.access, who.user)), who)
    if (!b) return signedOut(req, res, { 'set-cookie': clearSession(secure) })
    if (b.state !== 'ready') {
      const ok = await supervisor.waitReady(b.key, isNavigation(req) ? bootWaitMs.navigation : bootWaitMs.other)
      if (!ok) return notStarted(req, res, b, who)
    }
    // Waiting may have spanned a gate.json edit: check again, then remember
    // the connection in the same tick, so a later edit is sure to see it.
    const conn = connectionFor(who, b.key)
    if (!conn) return signedOut(req, res, { 'set-cookie': clearSession(secure) })
    const live = supervisor.get(b.key)
    if (live?.state !== 'ready') return notStarted(req, res, live ?? b, who)
    track({ ...conn, close: () => res.destroy() }, res)
    proxyHttp(req, res, { port: live.port, token: live.token }, {
      proto: secure ? 'https' : 'http',
      // The sliding expiry moved: hand the browser a cookie with a fresh
      // Max-Age so the two run out together.
      extraSetCookie: who.slid ? [sessionCookie(who.token, secure)] : undefined,
      onUnreachable: () => notStarted(req, res, b, who),
      // Connected, but no answer started in time (proxy.mjs). A backend that
      // has stopped answering altogether is the supervisor's to restart; this
      // request has waited long enough either way.
      onTimeout: () => (isNavigation(req)
        ? sendText(res, 504, 'Your Trail Train did not answer in time. Reload the page to try again.')
        : sendJson(res, 504, { code: 'backend_timeout', error: 'Your Trail Train did not answer in time. Try again in a moment.' })),
    })
  }

  async function handleUpgrade(req, socket, head) {
    socket.on('error', () => {})
    if (!originFormTarget(req.url)) return refuseUpgrade(socket, 400, 'Bad Request')
    const cfg = config.get()
    const origin = originForHost(cfg, req.headers.host)
    if (!origin) return refuseUpgrade(socket, 403, 'Forbidden')
    // Browsers always send Origin on a WebSocket handshake, and nothing
    // stops a page elsewhere from opening one to us (cross-site WebSocket
    // hijacking rides the cookie), so this one is not optional.
    if (!cfg.origins.includes(req.headers.origin)) return refuseUpgrade(socket, 403, 'Forbidden')
    const who = await identify(req, cfg)
    if (!who) return refuseUpgrade(socket, 401, 'Unauthorized')
    const b = await backendWithin(who, bootWaitMs.other)
    if (b === STILL_SETTING_UP) return refuseUpgrade(socket, 503, 'Service Unavailable')
    if (!b) return refuseUpgrade(socket, 401, 'Unauthorized')
    if (b.state !== 'ready' && !(await supervisor.waitReady(b.key, bootWaitMs.other))) {
      return refuseUpgrade(socket, 503, 'Service Unavailable')
    }
    const conn = connectionFor(who, b.key)
    if (!conn) return refuseUpgrade(socket, 401, 'Unauthorized')
    const live = supervisor.get(b.key)
    if (live?.state !== 'ready') return refuseUpgrade(socket, 503, 'Service Unavailable')
    if (socket.destroyed) return
    track({ ...conn, close: () => socket.destroy() }, socket)
    proxyUpgrade(req, socket, head, { port: live.port, token: live.token }, { proto: origin.startsWith('https:') ? 'https' : 'http' })
  }

  return {
    startOwner,
    /** Settles once no backend is mid-setup (a root being bootstrapped) and
     *  the last gate.json edit has been applied: shutdown and the tests wait
     *  on it before removing anything. */
    idle: () => Promise.allSettled([...settingUp.values(), reconciling]),
    /**
     * Run every second by server.mjs, so nothing waits for somebody's next
     * request: re-reads gate.json if it changed (which applies it — see
     * `reconcile`), and closes connections whose session has since ended or
     * run out. Resolves once any resulting reconcile is done.
     */
    sweep() {
      const cfg = config.get()
      closeWhere((c) => !stillAllowed(c, cfg))
      return reconciling
    },
    /** node:http 'request' listener. */
    request(req, res) {
      handleRequest(req, res).catch((e) => {
        log(`[gate] ${req.method} ${req.url}: ${e.stack ?? e.message}`)
        if (!res.headersSent) sendText(res, 500, 'The gate hit an error. Its log says what.')
        else res.destroy()
      })
    },
    /** node:http 'upgrade' listener. */
    upgrade(req, socket, head) {
      handleUpgrade(req, socket, head).catch((e) => {
        log(`[gate] upgrade ${req.url}: ${e.stack ?? e.message}`)
        refuseUpgrade(socket, 500, 'Internal Server Error')
      })
    },
  }
}
