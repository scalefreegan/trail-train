// The gate end to end over real HTTP: sign-in through the login page's
// nonce, who gets in and who does not, what a signed-out browser sees, the
// Host and Origin refusals, and the proxy (HTTP, streaming and a WebSocket
// round trip) against a tiny fake backend. Google is a local key set;
// backends are stubbed onto the fake (supervisor.test.mjs covers the real
// supervisor); every port is ephemeral.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { test } from 'node:test'

import { createNonces } from './google.mjs'
import { createThrottle, nonceCookieName } from './http-util.mjs'
import { cookieAttrs, cookieJar, cookieValue, nonceCookieHeader, pageNonce, startGate } from './harness.mjs'
import { FRIEND, OWNER, TAILNET, googleStandIn } from './testkit.mjs'

const NAV = { 'sec-fetch-mode': 'navigate', accept: 'text/html' }
const FETCH = { 'sec-fetch-mode': 'cors', accept: 'application/json' }

test('the login page: CSP for Google\'s button only, a fresh httpOnly nonce, the client id, a clean next', async (t) => {
  const g = await startGate(t)
  const page = await g.call({ path: '/__gate/login?next=%2Frace%3Ftab%3Dfuel', headers: NAV })
  assert.equal(page.status, 200)
  const csp = page.headers['content-security-policy']
  assert.match(csp, /script-src 'self' https:\/\/accounts\.google\.com\/gsi\/client(;|$)/)
  assert.match(csp, /frame-src https:\/\/accounts\.google\.com\/gsi\//)
  assert.match(csp, /connect-src 'self' https:\/\/accounts\.google\.com\/gsi\//)
  assert.match(csp, /style-src [^;]*https:\/\/accounts\.google\.com\/gsi\/style/)
  assert.match(csp, /default-src 'none'/)
  const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src'))
  assert.doesNotMatch(scriptSrc, /unsafe-inline|unsafe-eval/, 'inline style is allowed for Google\'s button; inline script never')
  assert.equal(page.headers['cross-origin-opener-policy'], 'same-origin-allow-popups')
  assert.doesNotMatch(page.text, /<script>|<style>|style="/, 'nothing inline for the CSP to have to allow')

  const nonce = pageNonce(page.headers['set-cookie'])
  assert.match(nonce, /^[A-Za-z0-9_-]{54}$/)
  assert.deepEqual(cookieAttrs(page.headers['set-cookie'], nonceCookieName(nonce)), ['path=/__gate', 'max-age=1800', 'httponly', 'samesite=strict'])
  assert.ok(page.text.includes(`data-nonce="${nonce}"`))
  assert.ok(page.text.includes('data-client-id="1234567890-test.apps.googleusercontent.com"'))
  assert.ok(page.text.includes('data-next="/race?tab=fuel"'))

  const again = await g.call({ path: '/__gate/login', headers: NAV })
  assert.notEqual(pageNonce(again.headers['set-cookie']), nonce, 'a new nonce per page load')

  const js = await g.call({ path: '/__gate/login.js' })
  assert.equal(js.status, 200)
  assert.match(js.headers['content-type'], /javascript/)
  assert.equal((await g.call({ path: '/__gate/gate.css' })).status, 200)
  assert.equal((await g.call({ path: '/__gate/favicon.svg' })).headers['content-type'], 'image/svg+xml')
})

test('the owner signs in: a session cookie with the PRD\'s flags, the nonce cleared, no root made', async (t) => {
  const g = await startGate(t)
  const { res, session, nonce } = await g.signIn({ email: OWNER, sub: 'owner-sub' }, { next: '/#/race' })
  assert.equal(res.status, 200, res.text)
  assert.deepEqual(res.json, { ok: true, next: '/#/race' })
  assert.match(session, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(cookieAttrs(res.headers['set-cookie'], 'tt_session'), ['path=/', 'max-age=2592000', 'httponly', 'samesite=lax'])
  assert.deepEqual(cookieAttrs(res.headers['set-cookie'], nonceCookieName(nonce)), ['path=/__gate', 'max-age=0', 'httponly', 'samesite=strict'], 'single use')

  const me = await g.call({ path: '/__gate/me', headers: { cookie: `tt_session=${session}` } })
  assert.deepEqual(me.json, { email: OWNER, owner: true, dailyAgentRuns: null })
  assert.equal(fs.existsSync(path.join(g.home, 'users')), false, 'the owner runs on the checkout, not a root of their own')
  assert.equal(g.supervisor.specs.at(-1).key, 'owner', 'their backend is started right away')
})

test('a friend on the list gets an account, a root, a capped backend', async (t) => {
  const g = await startGate(t)
  const { res, session } = await g.signIn({ email: 'Friend@Example.Test', sub: 'friend-sub' })
  assert.equal(res.status, 200, res.text)
  const users = JSON.parse(fs.readFileSync(path.join(g.home, 'users.json'), 'utf8'))
  const { id, email } = users['friend-sub']
  assert.equal(email, FRIEND, 'stored case-folded')
  assert.ok(fs.lstatSync(path.join(g.home, 'users', id, 'root', 'scripts')).isSymbolicLink())
  const me = await g.call({ path: '/__gate/me', headers: { cookie: `tt_session=${session}` } })
  assert.deepEqual(me.json, { email: FRIEND, owner: false, dailyAgentRuns: 3 })
  // Sign-in kicks the backend off without waiting for it; a request through
  // to the app is what is guaranteed to have started it.
  assert.equal((await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })).status, 200)
  const spec = g.supervisor.specs.find((s) => s.key === id)
  assert.equal(spec.env.TRAIL_PROJECT_ROOT, path.join(g.home, 'users', id, 'root'))
  assert.equal(spec.env.TRAIL_SECRETS_HOME, path.join(g.home, 'users', id, 'secrets'))
  assert.equal(spec.env.TRAIL_AGENT_DAILY_CAP, '3')
  assert.equal(spec.env.TRAIL_GATED, '1')
  assert.equal(spec.env.TRAIL_ALLOWED_ORIGINS, `${g.local},${TAILNET}`)
})

test('not on the list: told it is invite-only, and nothing is written about them', async (t) => {
  const g = await startGate(t)
  const { res, session } = await g.signIn({ email: 'stranger@example.test', sub: 'stranger-sub' })
  assert.equal(res.status, 403)
  assert.equal(res.json.code, 'not_invited')
  assert.match(res.json.error, /invite-only — ask its owner for access/)
  assert.equal(session, undefined)
  assert.equal(fs.existsSync(path.join(g.home, 'users.json')), false, 'no account')
  assert.equal(fs.existsSync(path.join(g.home, 'users')), false, 'no root')
  assert.ok(!g.logs.join('\n').includes('stranger'), 'not even a log line with their address')

  const page = await g.call({ path: '/__gate/not-invited', headers: NAV })
  assert.equal(page.status, 200)
  assert.match(page.text, /invite-only — ask its owner for access/)
})

test('sign-in refusals over HTTP: no nonce cookie, someone else\'s nonce, a bad token, not JSON, wrong origin', async (t) => {
  const g = await startGate(t)
  const post = (headers, body) => g.call({ method: 'POST', path: '/__gate/google', headers: { 'content-type': 'application/json', ...headers }, body })
  const abc = pageNonce((await g.call({ path: '/__gate/login' })).headers['set-cookie'])
  const token = await g.google.token({ nonce: abc })

  let r = await post({}, { credential: token })
  assert.deepEqual([r.status, r.json.code], [401, 'sign_in_expired'])
  r = await post({ cookie: nonceCookieHeader('different') }, { credential: token })
  assert.deepEqual([r.status, r.json.code], [401, 'bad_nonce'])
  r = await post({ cookie: nonceCookieHeader(abc) }, { credential: 'garbage' })
  assert.deepEqual([r.status, r.json.code], [401, 'bad_token'])
  r = await post({ cookie: nonceCookieHeader(abc) }, { credential: await g.google.token({ nonce: abc, email_verified: false }) })
  assert.deepEqual([r.status, r.json.code], [401, 'email_unverified'])
  r = await post({ cookie: nonceCookieHeader(abc), 'content-type': 'text/plain' }, { credential: token })
  assert.equal(r.status, 415)
  r = await post({ cookie: nonceCookieHeader(abc) }, '{not json')
  assert.equal(r.status, 400)
  r = await post({ cookie: nonceCookieHeader(abc), origin: 'https://evil.example' }, { credential: token })
  assert.equal(r.status, 403, 'a cross-site page cannot post a credential in')
  r = await post({ cookie: nonceCookieHeader(abc) }, { credential: token })
  assert.equal(r.status, 200, 'refusals before the token checked out spent nothing: the same token with everything right does sign in')
})

test('an email is one account: a second Google account with an allowlisted address — the owner\'s too — is refused with a page that says why', async (t) => {
  const g = await startGate(t)
  const friend = await g.signIn({ email: FRIEND, sub: 'friend-sub-1' })
  assert.equal(friend.res.status, 200)
  const owner = await g.signIn({ email: OWNER })
  assert.equal(owner.res.status, 200)

  for (const [email, sub] of [[FRIEND, 'friend-sub-2'], [OWNER, 'owner-sub-2']]) {
    const r = await g.signIn({ email, sub })
    assert.deepEqual([r.res.status, r.res.json.code], [403, 'email_taken'], email)
    assert.match(r.res.json.error, /already linked to another Google account — ask the owner/)
    assert.equal(r.session, undefined, 'no session for it')
  }
  await g.store.flush()
  const users = JSON.parse(fs.readFileSync(path.join(g.home, 'users.json'), 'utf8'))
  assert.deepEqual(Object.values(users).map((u) => u.email).sort(), [FRIEND, OWNER].sort(), 'no second account was made')
  assert.ok(g.logs.some((l) => /different Google account \(sub friend-sub-2\)/.test(l)), 'the log names the refused sub for the owner')

  const page = await g.call({ path: '/__gate/already-linked', headers: NAV })
  assert.equal(page.status, 200)
  assert.match(page.text, /already linked to another Google account — ask the owner/)
  // The pinned accounts still sign in.
  assert.equal((await g.signIn({ email: FRIEND, sub: 'friend-sub-1' })).res.status, 200)
})

test('an oversized sign-in body is answered 413, not with a dropped connection', async (t) => {
  const g = await startGate(t)
  const abc = pageNonce((await g.call({ path: '/__gate/login' })).headers['set-cookie'])
  for (const size of [20_000, 2_000_000]) {
    const body = JSON.stringify({ credential: 'a'.repeat(size) })
    const r = await g.call({ method: 'POST', path: '/__gate/google', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), cookie: nonceCookieHeader(abc) }, body })
      .catch((e) => ({ status: `ERR ${e.code}` }))
    assert.equal(r.status, 413, `a ${size}-byte body`)
    assert.equal(r.json?.code, 'bad_request')
  }
  // Past what is worth reading, it is still an answer (the connection then closes).
  const huge = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: g.port, method: 'POST', path: '/__gate/google', agent: false,
      headers: { host: g.hostHeader, origin: g.local, 'content-type': 'application/json', 'content-length': 64 * 1024 * 1024 } }, (res) => {
      res.resume()
      resolve({ status: res.statusCode, connection: res.headers.connection })
      req.destroy()
    })
    req.on('error', (e) => resolve({ status: `ERR ${e.code}` }))
    setTimeout(() => { resolve({ status: 'no answer in 5 s' }); req.destroy() }, 5000).unref()
    req.write('{"credential":"')
  })
  assert.deepEqual(huge, { status: 413, connection: 'close' })
})

test('a credential signs in once: replayed with the nonce read out of it, or with one the gate never issued, it is refused', async (t) => {
  const g = await startGate(t)
  const { res } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  assert.equal(res.status, 200)
  const page = await g.call({ path: '/__gate/login' })
  const nonce = pageNonce(page.headers['set-cookie'])
  const credential = await g.google.token({ email: FRIEND, sub: 'friend-sub', nonce })
  const post = (n, c = credential) => g.call({ method: 'POST', path: '/__gate/google', headers: { 'content-type': 'application/json', cookie: nonceCookieHeader(n) }, body: { credential: c } })
  assert.equal((await post(nonce)).status, 200, 'the real sign-in')
  // Somebody who captured the credential never saw the page: they read the
  // nonce out of the token's own payload and set the cookie themselves.
  const fromToken = JSON.parse(Buffer.from(credential.split('.')[1], 'base64url').toString()).nonce
  for (let i = 0; i < 2; i++) {
    const r = await post(fromToken)
    assert.deepEqual([r.status, r.json.code], [401, 'sign_in_expired'], `replay ${i + 1}`)
    assert.equal(cookieValue(r.headers['set-cookie'], 'tt_session'), undefined)
  }
  const forged = await g.google.token({ email: FRIEND, sub: 'friend-sub', nonce: 'never-issued' })
  assert.equal((await post('never-issued', forged)).json.code, 'sign_in_expired', 'a nonce the gate never handed out')
  assert.equal(g.store._sessions.size, 2, 'the two genuine sign-ins, nothing more')
})

test('a flood of login-page loads from one client does not cost another person their sign-in', async (t) => {
  // A small book (50) so the flood is quick; the gate's own is 10,000.
  const g = await startGate(t, { nonces: (home) => createNonces({ home, max: 50 }) })
  const page = await g.call({ path: '/__gate/login', headers: { 'x-forwarded-for': '100.64.0.1' } })
  const nonce = pageNonce(page.headers['set-cookie'])
  for (let i = 0; i < 120; i++) {
    assert.equal((await g.call({ path: '/__gate/login', headers: { 'x-forwarded-for': '100.64.0.66' } })).status, 200)
  }
  const credential = await g.google.token({ email: FRIEND, sub: 'friend-sub', nonce })
  const r = await g.call({ method: 'POST', path: '/__gate/google', headers: { 'content-type': 'application/json', cookie: nonceCookieHeader(nonce), 'x-forwarded-for': '100.64.0.1' }, body: { credential } })
  assert.equal(r.status, 200, r.text)
})

test('the login page is throttled per client', async (t) => {
  const g = await startGate(t, { loginPageThrottle: createThrottle({ limit: 2, globalLimit: 100, windowMs: 60_000 }) })
  const load = (xff) => g.call({ path: '/__gate/login', headers: { ...NAV, 'x-forwarded-for': xff } })
  assert.equal((await load('100.64.0.1')).status, 200)
  assert.equal((await load('100.64.0.1')).status, 200)
  const third = await load('100.64.0.1')
  assert.equal(third.status, 429)
  assert.ok(Number(third.headers['retry-after']) > 0)
  assert.equal(third.headers['set-cookie'], undefined, 'no nonce handed out')
  assert.equal((await load('100.64.0.2')).status, 200, 'another person on the tailnet is not held up')
})

test('with the book of used nonces full, sign-in is refused plainly — and a used one is never let back in', async (t) => {
  const g = await startGate(t, { nonces: (home) => createNonces({ home, max: 1 }) })
  const first = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  assert.equal(first.res.status, 200)
  const second = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  assert.equal(second.res.status, 503)
  assert.equal(second.res.json.code, 'sign_in_busy')
  assert.match(second.res.json.error, /too many sign-ins/)
  assert.equal(second.session, undefined)
  const replay = await g.call({ method: 'POST', path: '/__gate/google', headers: { 'content-type': 'application/json', cookie: nonceCookieHeader(first.nonce) }, body: { credential: await g.google.token({ email: FRIEND, sub: 'friend-sub', nonce: first.nonce }) } })
  assert.deepEqual([replay.status, replay.json.code], [401, 'sign_in_expired'])
})

test('sign-in attempts are throttled per client', async (t) => {
  const g = await startGate(t, { throttle: createThrottle({ limit: 2, globalLimit: 100 }) })
  const attempt = (xff) => g.call({ method: 'POST', path: '/__gate/google', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: { credential: 'x' } })
  assert.equal((await attempt('100.64.0.1')).status, 401)
  assert.equal((await attempt('100.64.0.1')).status, 401)
  const third = await attempt('100.64.0.1')
  assert.equal(third.status, 429)
  assert.equal(third.json.code, 'slow_down')
  assert.ok(Number(third.headers['retry-after']) > 0)
  assert.equal((await attempt('100.64.0.2')).status, 401, 'another person on the tailnet is not held up')
})

test('signed out: a page load is sent to sign-in with next; anything else gets 401 signed_out', async (t) => {
  const g = await startGate(t)
  const nav = await g.call({ path: '/race?tab=fuel', headers: NAV })
  assert.equal(nav.status, 302)
  assert.equal(nav.headers.location, '/__gate/login?next=%2Frace%3Ftab%3Dfuel')
  const api = await g.call({ path: '/api/races', headers: FETCH })
  assert.equal(api.status, 401)
  assert.equal(api.json.code, 'signed_out')
  const asset = await g.call({ path: '/strava.json', headers: { 'sec-fetch-mode': 'no-cors' } })
  assert.equal(asset.status, 401)
  const bogus = await g.call({ path: '/', headers: { ...NAV, cookie: 'tt_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' } })
  assert.equal(bogus.status, 302, 'a made-up session is no session')
  assert.ok(cookieAttrs(bogus.headers['set-cookie'], 'tt_session').includes('max-age=0'), 'and the dead cookie is cleared')
  assert.equal(nav.headers['set-cookie'], undefined, 'no cookie, nothing to clear')
  assert.equal(g.backend.seen.length, 0, 'nothing reached a backend')
  const me = await g.call({ path: '/__gate/me' })
  assert.equal(me.status, 401)
})

test('open redirects are refused wherever next is read', async (t) => {
  const g = await startGate(t)
  for (const next of ['//evil.example', 'https://evil.example', '/\\evil.example', '/.//evil.example']) {
    const page = await g.call({ path: `/__gate/login?next=${encodeURIComponent(next)}`, headers: NAV })
    assert.ok(page.text.includes('data-next="/"'), `login page for ${next}`)
  }
  const { res, session } = await g.signIn({}, { next: '//evil.example/steal' })
  assert.equal(res.json.next, '/', 'the sign-in answer')
  const already = await g.call({ path: `/__gate/login?next=${encodeURIComponent('https://evil.example')}`, headers: { ...NAV, cookie: `tt_session=${session}` } })
  assert.equal(already.status, 302)
  assert.equal(already.headers.location, '/', 'already signed in: straight on, but only to a local path')
  const signedOutNav = await g.call({ path: '//evil.example/x', headers: NAV })
  assert.equal(signedOutNav.status, 400, 'a scheme-relative request path is refused outright, never echoed into next')
  assert.equal(signedOutNav.headers.location, undefined)
})

test('Host must be a configured origin\'s; state changes need a configured Origin', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const cookie = `tt_session=${session}`
  for (const host of ['evil.example', '127.0.0.1:38100', `localhost:${g.port + 1}`, '']) {
    const r = await g.call({ path: '/', headers: { ...NAV, cookie, host } })
    assert.equal(r.status, 403, `Host ${JSON.stringify(host)}`)
  }
  const tailnet = await g.call({ path: '/x', headers: { ...FETCH, cookie, host: 'trail.example-tailnet.ts.net' } })
  assert.equal(tailnet.status, 200, 'the tailnet name is configured')

  const evil = await g.call({ method: 'POST', path: '/api/race/activate', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: {} })
  assert.equal(evil.status, 403)
  const none = await g.call({ method: 'POST', path: '/api/race/activate', headers: { cookie, origin: undefined, 'content-type': 'application/json' }, body: {} })
  assert.equal(none.status, 403, 'no Origin and no Sec-Fetch-Site')
  const same = await g.call({ method: 'POST', path: '/api/race/activate', headers: { cookie, origin: undefined, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body: {} })
  assert.equal(same.status, 200)
  const logout = await g.call({ method: 'POST', path: '/__gate/logout', headers: { cookie, origin: 'https://evil.example' } })
  assert.equal(logout.status, 403, 'not even sign-out can be forced cross-site')
  assert.equal(g.backend.seen.length, 2, 'only the two allowed requests reached the backend')
})

test('over the https origin the session cookie is Secure', async (t) => {
  const g = await startGate(t)
  const host = 'trail.example-tailnet.ts.net'
  const { res } = await g.signIn({}, { headers: { host, origin: TAILNET } })
  assert.equal(res.status, 200, res.text)
  assert.ok(cookieAttrs(res.headers['set-cookie'], 'tt_session').includes('secure'))
  const page = await g.call({ path: '/__gate/login', headers: { host } })
  assert.ok(cookieAttrs(page.headers['set-cookie'], nonceCookieName(pageNonce(page.headers['set-cookie']))).includes('secure'))
})

test('proxying: method, path, body and status pass through; Host is loopback; tt_* cookies stay behind', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const r = await g.call({
    method: 'POST', path: '/api/thing?x=1',
    headers: { cookie: `theme=dark; tt_session=${session}; tt_nonce=zzz`, 'content-type': 'application/json', 'x-forwarded-for': '6.6.6.6' },
    body: { hello: 'world' },
  })
  assert.equal(r.status, 200)
  assert.equal(r.headers['x-backend'], 'yes')
  const seen = r.json
  assert.equal(seen.method, 'POST')
  assert.equal(seen.url, '/api/thing?x=1')
  assert.equal(seen.body, '{"hello":"world"}')
  assert.equal(seen.headers.host, `127.0.0.1:${g.backend.port}`)
  assert.equal(seen.headers.cookie, 'theme=dark')
  assert.equal(seen.headers.origin, g.local, 'Origin untouched — the backend checks it against TRAIL_ALLOWED_ORIGINS')
  assert.equal(seen.headers['x-forwarded-host'], g.hostHeader)
  assert.equal(seen.headers['x-forwarded-proto'], 'http')
  assert.equal(seen.headers['x-forwarded-for'], undefined, 'not passed on from the client')

  const teapot = await g.call({ path: '/teapot', headers: { ...FETCH, cookie: `tt_session=${session}` } })
  assert.equal(teapot.status, 418, 'the backend\'s status, not the gate\'s')
  const noCookie = await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })
  assert.equal(noCookie.json.headers.cookie, undefined, 'only tt_* cookies: no Cookie header at all')
})

test('proxying streams: an SSE response arrives in pieces, with the backend\'s own cookies', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const chunks = []
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: g.port, path: '/stream', headers: { host: g.hostHeader, cookie: `tt_session=${session}`, ...FETCH } }, resolve)
    req.on('error', reject)
    req.end()
  })
  res.on('data', (c) => chunks.push(c.toString()))
  await new Promise((r) => res.on('end', r))
  assert.equal(res.headers['content-type'], 'text/event-stream')
  assert.deepEqual(res.headers['set-cookie'], ['app=1; Path=/'])
  assert.ok(chunks.length >= 2, `streamed, not buffered (${chunks.length} chunk(s))`)
  assert.equal(chunks.join(''), 'data: one\n\ndata: two\n\n')
})

/** Open a WebSocket handshake through the gate; resolves with the upgraded
 *  socket, or the refusal's status line. */
function upgrade(g, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: g.port, path: '/?token=vite-ws-token',
      headers: { host: g.hostHeader, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-protocol': 'vite-hmr', ...headers },
    })
    req.on('upgrade', (res, socket) => resolve({ status: 101, res, socket }))
    req.on('response', (res) => { res.resume(); resolve({ status: res.statusCode }) })
    req.on('error', reject)
    req.end()
  })
}

test('a WebSocket upgrade (Vite HMR) round-trips through the gate', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const up = await upgrade(g, { origin: g.local, cookie: `tt_session=${session}; other=1` })
  assert.equal(up.status, 101)
  assert.equal(up.res.headers['sec-websocket-accept'], 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  const echoed = new Promise((resolve) => up.socket.once('data', (d) => resolve(d.toString())))
  up.socket.write('ping from the browser')
  assert.equal(await echoed, 'ping from the browser')
  up.socket.destroy()

  const seen = g.backend.seen.find((s) => s.upgrade)
  assert.equal(seen.url, '/?token=vite-ws-token', 'the query (Vite\'s WS token) survives')
  assert.equal(seen.headers.host, `127.0.0.1:${g.backend.port}`)
  assert.equal(seen.headers.cookie, 'other=1')
  assert.equal(seen.headers['sec-websocket-protocol'], 'vite-hmr')
})

test('WebSocket refusals: no session, a foreign Origin, a foreign Host, and the backend\'s own no', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const cookie = `tt_session=${session}`
  assert.equal((await upgrade(g, { origin: g.local })).status, 401)
  assert.equal((await upgrade(g, { origin: 'https://evil.example', cookie })).status, 403, 'cross-site WebSocket hijacking')
  assert.equal((await upgrade(g, { cookie })).status, 403, 'no Origin at all')
  assert.equal((await upgrade(g, { origin: g.local, cookie, host: 'evil.example' })).status, 403)
  const refused = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: g.port, path: '/refuse', headers: { host: g.hostHeader, origin: g.local, cookie, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'x', 'sec-websocket-version': '13' } })
    req.on('response', (res) => { let b = ''; res.on('data', (c) => { b += c }); res.on('end', () => resolve({ status: res.statusCode, body: b })) })
    req.on('upgrade', () => reject(new Error('should not upgrade')))
    req.on('error', reject)
    req.end()
  })
  assert.deepEqual(refused, { status: 403, body: 'nope' }, 'the backend\'s refusal is passed through')
})

test('taken off the allowlist: locked out on the very next request, every session, backend stopped', async (t) => {
  const g = await startGate(t)
  const { session: laptop } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const { session: phone } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const { id } = JSON.parse(fs.readFileSync(path.join(g.home, 'users.json'), 'utf8'))['friend-sub']
  assert.equal((await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${laptop}` } })).status, 200)

  g.rewriteConfig({ users: [] })
  const out = await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${laptop}` } })
  assert.equal(out.status, 401)
  assert.equal(out.json.code, 'signed_out')
  assert.equal((await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${phone}` } })).status, 401, 'the other device too')
  assert.deepEqual(g.supervisor.stopped, [id])
  assert.equal(g.store._sessions.size, 0)

  // Put back on the list, the old sessions stay dead; signing in again works.
  g.rewriteConfig({ users: [{ email: FRIEND }] })
  assert.equal((await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${phone}` } })).status, 401)
  const { res } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  assert.equal(res.status, 200)
})

test('sign-out ends the session and clears the cookie; a form post lands on the login page', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const out = await g.call({ method: 'POST', path: '/__gate/logout', headers: { cookie: `tt_session=${session}` } })
  assert.equal(out.status, 200)
  assert.deepEqual(out.json, { ok: true })
  assert.deepEqual(cookieAttrs(out.headers['set-cookie'], 'tt_session'), ['path=/', 'max-age=0', 'httponly', 'samesite=lax'])
  assert.equal(out.headers['clear-site-data'], '"cache"', 'the HTTP cache goes; their own browser storage stays for when they sign back in (the app wipes it only when somebody else signs in)')
  assert.equal((await g.call({ path: '/__gate/me', headers: { cookie: `tt_session=${session}` } })).status, 401)

  const { session: s2 } = await g.signIn()
  const form = await g.call({ method: 'POST', path: '/__gate/logout', headers: { cookie: `tt_session=${s2}`, 'sec-fetch-mode': 'navigate' } })
  assert.equal(form.status, 303)
  assert.equal(form.headers.location, '/__gate/login')
  assert.equal(form.headers['clear-site-data'], '"cache"')
})

test('signing in over an existing session replaces it', async (t) => {
  const g = await startGate(t)
  const { session: old } = await g.signIn()
  const { res, session } = await g.signIn({}, { cookie: `tt_session=${old}` })
  assert.equal(res.status, 200)
  assert.notEqual(session, old)
  assert.equal((await g.call({ path: '/__gate/me', headers: { cookie: `tt_session=${old}` } })).status, 401)
})

test('while a backend boots: page loads get a self-refreshing "starting" page, fetches a 503', async (t) => {
  const g = await startGate(t, { ready: false })
  const { session } = await g.signIn()
  const page = await g.call({ path: '/', headers: { ...NAV, cookie: `tt_session=${session}` } })
  assert.equal(page.status, 503)
  assert.match(page.text, /Starting your app/)
  // reloads from script (a meta refresh never re-asks for an address with a
  // #fragment), allowed by exactly its hash; the meta is for no script only
  const script = page.text.match(/<script>(.*)<\/script>/)[1]
  assert.match(script, /location\.reload\(\)/)
  const hash = createHash('sha256').update(script).digest('base64')
  assert.ok(page.headers['content-security-policy'].includes(`script-src 'sha256-${hash}'`), page.headers['content-security-policy'])
  assert.match(page.text, /<noscript><meta http-equiv="refresh" content="2;url=\/"><\/noscript>/)
  const api = await g.call({ path: '/api/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })
  assert.equal(api.status, 503)
  assert.equal(api.json.code, 'starting')
  assert.equal((await upgrade(g, { origin: g.local, cookie: `tt_session=${session}` })).status, 503)
  g.supervisor.ready = true
  assert.equal((await g.call({ path: '/api/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })).status, 200)
})

test('the owner\'s "starting" page says why once it has waited ten seconds, and where the log is; nobody else\'s does', async (t) => {
  const g = await startGate(t, { ready: false })
  const { session } = await g.signIn()
  const owner = g.supervisor.get('owner')
  Object.assign(owner, {
    lastError: 'cannot start: 127.0.0.1:38110 is already taken by pid 4242, which no gate here started — stop it (kill 4242) and this one starts by itself',
    logFile: '/Users/owner/.trail-train/logs/owner.log',
    notReadySince: Date.now() - 3000,
  })
  const load = (cookie) => g.call({ path: '/', headers: { ...NAV, cookie: `tt_session=${cookie}` } })
  let page = await load(session)
  assert.equal(page.status, 503)
  assert.doesNotMatch(page.text, /already taken|owner\.log/, 'not in the first few seconds')
  owner.notReadySince = Date.now() - 11_000
  page = await load(session)
  assert.match(page.text, /taking longer than usual/)
  assert.match(page.text, /already taken by pid 4242, which no gate here started — stop it \(kill 4242\)/)
  assert.match(page.text, /\/Users\/owner\/\.trail-train\/logs\/owner\.log/)
  assert.match(page.text, /location\.reload\(\)/, 'and it keeps trying')
  owner.lastError = null
  assert.match((await load(session)).text, /still booting/, 'no error yet: says so, with the log')

  const { session: friend } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  await load(friend)
  const { id } = JSON.parse(fs.readFileSync(path.join(g.home, 'users.json'), 'utf8'))['friend-sub']
  Object.assign(g.supervisor.get(id), { lastError: 'exited (code 1) <secret>', logFile: `/Users/owner/.trail-train/logs/${id}.log`, notReadySince: Date.now() - 60_000 })
  page = await load(friend)
  assert.match(page.text, /taking longer than usual/)
  assert.doesNotMatch(page.text, /exited|secret|\.log/, 'the reason names the owner\'s machine: only the owner sees it')
})

test('a backend that cannot be reached answers "starting", not a raw socket error', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  // Point the stub at a port nothing listens on: the backend has just died.
  const dead = await new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
  g.supervisor.get('owner').port = dead
  const r = await g.call({ path: '/api/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })
  assert.equal(r.status, 503)
  assert.equal(r.json.code, 'starting')
})

test('the health check answers without a session, and gate pages that do not exist are 404', async (t) => {
  const g = await startGate(t)
  const h = await g.call({ path: '/__gate/health' })
  assert.equal(h.status, 200)
  assert.equal(h.text, 'Trail Train gate: ok')
  assert.equal((await g.call({ path: '/__gate/nope' })).status, 404)
  assert.equal((await g.call({ path: '/__gate/google' })).status, 404, 'sign-in is POST only')
})

test('a key set from another run cannot sign anybody in', async (t) => {
  const g = await startGate(t)
  const impostor = await googleStandIn()
  const page = await g.call({ path: '/__gate/login' })
  const nonce = pageNonce(page.headers['set-cookie'])
  const r = await g.call({ method: 'POST', path: '/__gate/google', headers: { 'content-type': 'application/json', cookie: nonceCookieHeader(nonce) }, body: { credential: await impostor.token({ nonce }) } })
  assert.equal(r.status, 401)
  assert.equal(r.json.code, 'bad_token')
})

/** One raw HTTP/1.1 exchange, so a test can send a request target no client
 *  library would (absolute-form, `*`, a backslash). Resolves with the status
 *  line. */
function rawRequest(port, text) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text))
    let out = ''
    const done = () => resolve(out.split('\r\n')[0])
    s.on('data', (d) => { out += d })
    s.on('close', done)
    s.on('error', done)
    setTimeout(() => s.destroy(), 2000)
  })
}

test('a request target that is not a path on this host is refused 400 before anything routes or proxies it', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const before = g.backend.seen.length
  const head = (target, extra = '') =>
    `GET ${target} HTTP/1.1\r\nHost: ${g.hostHeader}\r\nCookie: tt_session=${session}\r\n${extra}Connection: close\r\n\r\n`
  for (const target of ['http://evil.example/@fs/etc/passwd', `http://${g.hostHeader}/__gate/me`, '//evil.example/@fs/etc/passwd', '/\\evil.example/@fs/etc/passwd', '*']) {
    assert.match(await rawRequest(g.port, head(target)), /^HTTP\/1\.1 400 /, target)
    const ws = `Origin: ${g.local}\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n`
    assert.match(await rawRequest(g.port, head(target, ws).replace('Connection: close', 'Connection: Upgrade')), /^HTTP\/1\.1 400 /, `upgrade to ${target}`)
  }
  assert.equal(g.backend.seen.length, before, 'none of them reached the backend')
  // An ordinary path still goes through.
  assert.match(await rawRequest(g.port, head('/@vite/client?x=1')), /^HTTP\/1\.1 200 /)
  assert.equal(g.backend.seen.at(-1).url, '/@vite/client?x=1')
})

test('while the crew shell is still being built, a friend gets the "starting" answer at once, not a request that hangs; once built, their app', async (t) => {
  let finish
  const build = new Promise((r) => { finish = r })
  const g = await startGate(t, { crewShell: build })
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const cookie = `tt_session=${session}`
  const timed = async (p) => { const t0 = Date.now(); const r = await p; return { r, ms: Date.now() - t0 } }

  const page = await timed(g.call({ path: '/', headers: { ...NAV, cookie } }))
  assert.equal(page.r.status, 503)
  assert.match(page.r.text, /Starting your app/)
  assert.ok(page.ms < 1000, `answered in ${page.ms} ms`)
  const api = await timed(g.call({ path: '/api/x', headers: { ...FETCH, cookie } }))
  assert.equal(api.r.status, 503)
  assert.equal(api.r.json.code, 'starting')
  assert.equal((await upgrade(g, { origin: g.local, cookie })).status, 503)
  assert.equal(g.supervisor.specs.length, 0, 'no friend backend was started without its shell')

  // The owner never waits for it.
  const { session: owner } = await g.signIn()
  assert.equal((await g.call({ path: '/api/x', headers: { ...FETCH, cookie: `tt_session=${owner}` } })).status, 200)

  finish('/tmp/crew-shell/crew.html')
  await build
  const after = await g.call({ path: '/api/x', headers: { ...FETCH, cookie } })
  assert.equal(after.status, 200)
  const spec = g.supervisor.specs.find((s) => s.key !== 'owner')
  assert.equal(spec.env.TRAIL_CREW_SHELL, '/tmp/crew-shell/crew.html', 'started with the shell once it was there')
})

/** One browser's sign-in pages, through its cookie jar. */
function browser(g) {
  const jar = cookieJar()
  const nonceOf = (page) => page.text.match(/data-nonce="([^"]+)"/)[1]
  const load = (cookie) => g.call({ path: '/__gate/login', headers: { cookie: cookie || undefined } })
  return {
    jar,
    async load() {
      const page = await load(jar.header())
      jar.take(page.headers['set-cookie'])
      return nonceOf(page)
    },
    /** `n` tabs sent to sign-in at the same moment: every request carries the
     *  jar as it was, and their responses' cookies land in the order given. */
    async loadAtOnce(n, order = (pages) => pages) {
      const cookie = jar.header()
      const pages = await Promise.all(Array.from({ length: n }, () => load(cookie)))
      for (const p of order(pages)) jar.take(p.headers['set-cookie'])
      return pages.map(nonceOf)
    },
    async post(nonce, extra = {}) {
      const res = await g.call({
        method: 'POST', path: '/__gate/google',
        headers: { 'content-type': 'application/json', cookie: jar.header() },
        body: { credential: await g.google.token({ nonce, ...extra }), next: '/' },
      })
      jar.take(res.headers['set-cookie'])
      return res
    },
  }
}

test('several sign-in pages open in one browser: each can sign in, each nonce still only once', async (t) => {
  const g = await startGate(t)
  const b = browser(g)
  const tab1 = await b.load()
  const tab2 = await b.load()
  const tab3 = await b.load()
  assert.equal(new Set([tab1, tab2, tab3]).size, 3)
  assert.deepEqual(b.jar.names().sort(), [tab1, tab2, tab3].map(nonceCookieName).sort(), 'a cookie per page')

  const first = await b.post(tab1)
  assert.equal(first.status, 200, JSON.stringify(first.json))
  assert.ok(cookieValue(first.headers['set-cookie'], 'tt_session'))
  assert.deepEqual(cookieAttrs(first.headers['set-cookie'], nonceCookieName(tab1)), ['path=/__gate', 'max-age=0', 'httponly', 'samesite=strict'], 'the one used is cleared')
  assert.equal(b.jar.get(nonceCookieName(tab2)), tab2, 'the others stay')
  assert.equal(b.jar.get(nonceCookieName(tab3)), tab3)
  assert.equal((await b.post(tab2)).status, 200, 'the second tab signs in too')

  // Still once each: tab 1's nonce, replayed with its cookie put back, is spent.
  b.jar.set(nonceCookieName(tab1), tab1)
  const replay = await b.post(tab1)
  assert.equal(replay.status, 401)
  assert.equal(replay.json.code, 'sign_in_expired')
  assert.equal(b.jar.get(nonceCookieName(tab1)), undefined, 'the spent one is cleared again')
  // A nonce this browser was never given is still not one it can use.
  const elsewhere = (await g.call({ path: '/__gate/login' })).text.match(/data-nonce="([^"]+)"/)[1]
  assert.equal((await b.post(elsewhere)).json.code, 'bad_nonce')
  const last = await b.post(tab3)
  assert.equal(last.status, 200, 'and the last tab still can')
  assert.deepEqual(b.jar.names().filter((n) => n.startsWith('tt_nonce')), [], 'no nonce cookie left')
})

test('sign-in pages that load at the same moment can each sign in', async (t) => {
  // A session that ends sends every open app tab to sign-in at once: their
  // requests all carry the same cookies, and whichever response the browser
  // processes last must not void the others' nonces.
  for (const order of [(p) => p, (p) => [...p].reverse()]) {
    const g = await startGate(t)
    const b = browser(g)
    await b.load()
    const tabs = await b.loadAtOnce(3, order)
    for (const tab of tabs) {
      const r = await b.post(tab)
      assert.equal(r.status, 200, `tab ${tabs.indexOf(tab) + 1}: ${JSON.stringify(r.json)}`)
    }
  }
})

test('a sign-in POST leaves the nonce of a page that loaded meanwhile alone', async (t) => {
  const g = await startGate(t)
  const b = browser(g)
  const tab1 = await b.load()
  // Tab 2's page loads while tab 1's sign-in is in flight: the POST carries
  // the jar from before tab 2's cookie arrived, and its response lands last.
  const before = b.jar.header()
  const tab2 = await b.load()
  const res = await g.call({
    method: 'POST', path: '/__gate/google',
    headers: { 'content-type': 'application/json', cookie: before },
    body: { credential: await g.google.token({ nonce: tab1 }), next: '/' },
  })
  assert.equal(res.status, 200)
  b.jar.take(res.headers['set-cookie'])
  assert.equal((await b.post(tab2)).status, 200, 'tab 2 can still sign in')
})

test('the nonce cookies keep only the last few pages, and only nonces that could still sign in', async (t) => {
  // A second between page loads, so "newest" is never a tie within one millisecond.
  let now = Date.now()
  const g = await startGate(t, { nonces: (home) => createNonces({ home, clock: () => (now += 1000) }) })
  const b = browser(g)
  b.jar.set('tt_nonce_madeupxx', 'made-up')
  b.jar.set(`tt_nonce_${'x'.repeat(8)}`, 'x'.repeat(54))
  b.jar.set('tt_nonce', 'an.old.list')
  const seen = []
  for (let i = 0; i < 12; i++) seen.unshift(await b.load())
  assert.deepEqual(b.jar.names().sort(), seen.slice(0, 8).map(nonceCookieName).sort(), 'the eight newest, nothing made up, no old list')
  assert.ok(b.jar.header().length < 800)
  // A cookie under another page's name does not count for that page.
  const g2 = await startGate(t)
  const c = browser(g2)
  const mine = await c.load()
  const other = (await g2.call({ path: '/__gate/login' })).text.match(/data-nonce="([^"]+)"/)[1]
  c.jar.set('tt_nonce_zzzzzzzz', other)
  assert.equal((await c.post(other)).json.code, 'bad_nonce')
  assert.equal((await c.post(mine)).status, 200, 'its own page still signs in')
})
