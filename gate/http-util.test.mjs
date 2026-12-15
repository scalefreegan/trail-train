// The pure helpers under every route: where `next` may send someone, which
// requests count as page loads, the CSRF rule, the throttle, and the cookie
// handling on both sides of the proxy.

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { validateConfig } from './config.mjs'
import { clientKey, createThrottle, isNavigation, originAllowed, parseCookies, safeNext, serializeCookie } from './http-util.mjs'
import { forwardHeaders, stripGateCookies } from './proxy.mjs'
import { CLIENT_ID, OWNER, TAILNET } from './testkit.mjs'

test('next: same-site paths pass; anything that names another host, or a gate page, becomes "/"', () => {
  for (const ok of ['/', '/#/race', '/?tab=fuel', '/race/mm-100?x=1#top', '/%2F%2Fevil.example']) {
    assert.equal(safeNext(ok), ok, ok)
  }
  for (const bad of [
    '//evil.example', '//evil.example/path', '///evil.example', '/\\evil.example', '\\\\evil.example',
    '/\t/evil.example', '/\n/evil.example', '/.//evil.example', '/./\\evil.example',
    'https://evil.example', 'http:/evil.example', 'javascript:alert(1)', 'evil.example', '',
    '/__gate/login', '/__gate/logout', 'x'.repeat(3000), undefined, null, 42,
  ]) {
    assert.equal(safeNext(bad), '/', JSON.stringify(bad))
  }
  assert.equal(safeNext('/a/../b'), '/b', 'normalized the way the browser would')
})

test('a navigation is a top-level GET page load; fetches and subresources are not', () => {
  const r = (method, headers) => ({ method, headers })
  assert.equal(isNavigation(r('GET', { 'sec-fetch-mode': 'navigate', accept: 'text/html' })), true)
  assert.equal(isNavigation(r('GET', { 'sec-fetch-mode': 'cors', accept: 'text/html' })), false, 'fetch says what it is')
  assert.equal(isNavigation(r('GET', { 'sec-fetch-mode': 'no-cors' })), false, 'an <img> or <script>')
  assert.equal(isNavigation(r('GET', { accept: 'text/html,application/xhtml+xml' })), true, 'no Sec-Fetch: Accept decides')
  assert.equal(isNavigation(r('GET', { accept: 'application/json' })), false)
  assert.equal(isNavigation(r('POST', { 'sec-fetch-mode': 'navigate' })), false, 'a form POST is not redirected to sign-in')
})

test('state changes must come from a configured origin, or be vouched same-origin', () => {
  const config = validateConfig({ googleClientId: CLIENT_ID, owner: OWNER, origins: ['http://localhost:38100', TAILNET] })
  const r = (method, headers) => ({ method, headers })
  assert.equal(originAllowed(config, r('GET', { origin: 'https://evil.example' })), true, 'reads are not CSRF')
  assert.equal(originAllowed(config, r('POST', { origin: 'http://localhost:38100' })), true)
  assert.equal(originAllowed(config, r('POST', { origin: TAILNET })), true)
  assert.equal(originAllowed(config, r('POST', { origin: 'https://evil.example' })), false)
  assert.equal(originAllowed(config, r('POST', { origin: 'null' })), false, 'a sandboxed frame or data: URL')
  assert.equal(originAllowed(config, r('PUT', { origin: 'http://localhost:38101' })), false)
  assert.equal(originAllowed(config, r('POST', { 'sec-fetch-site': 'same-origin' })), true)
  assert.equal(originAllowed(config, r('POST', { 'sec-fetch-site': 'same-site' })), false)
  assert.equal(originAllowed(config, r('DELETE', {})), false, 'no evidence either way: refused')
})

test('the throttle: per client, a ceiling across clients, and it forgets after the window', () => {
  let now = 0
  const th = createThrottle({ limit: 3, globalLimit: 5, windowMs: 1000, clock: () => now })
  for (let i = 0; i < 3; i++) assert.equal(th.take('a').ok, true)
  const fourth = th.take('a')
  assert.equal(fourth.ok, false)
  assert.equal(fourth.retryAfterS, 1)
  assert.equal(th.take('b').ok, true)
  assert.equal(th.take('c').ok, true)
  assert.equal(th.take('d').ok, false, 'the global ceiling (5) is reached')
  now = 1001
  assert.equal(th.take('a').ok, true, 'the window has passed')
})

test('the throttle\'s memory is bounded: a spray of refused clients adds nobody to it', () => {
  let now = 0
  const th = createThrottle({ limit: 1, globalLimit: 1, windowMs: 60_000, pruneAt: 50, clock: () => now })
  assert.equal(th.take('first').ok, true)
  for (let i = 0; i < 5000; i++) assert.equal(th.take(`10.0.${i >> 8}.${i & 255}`).ok, false)
  assert.ok(th.size <= 50, `${th.size} clients remembered after 5000 refusals`)
  // And clients let through are forgotten once their window empties.
  const open = createThrottle({ limit: 1, globalLimit: 10_000, windowMs: 1000, pruneAt: 50, clock: () => now })
  for (let i = 0; i < 5000; i++) { now += 1; open.take(`c${i}`) }
  assert.ok(open.size <= 1001, `${open.size} remembered`)
  now += 2000
  for (let i = 0; i < 60; i++) open.take(`late${i}`)
  assert.ok(open.size <= 60, `${open.size} remembered once the old windows emptied`)
})

test('client identity behind tailscale serve is the last X-Forwarded-For hop; elsewhere the peer', () => {
  const r = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} })
  assert.equal(clientKey(r('127.0.0.1', '1.2.3.4, 100.64.0.7')), '100.64.0.7', 'the hop tailscale appended, not a spoofed first entry')
  assert.equal(clientKey(r('::1', '100.64.0.9')), '100.64.0.9')
  assert.equal(clientKey(r('127.0.0.1', 'not-an-ip')), '127.0.0.1')
  assert.equal(clientKey(r('127.0.0.1')), '127.0.0.1')
  assert.equal(clientKey(r('100.64.0.3', '9.9.9.9')), '100.64.0.3', 'X-Forwarded-For is only believed from loopback')
})

test('cookies: parsed, serialized with the session flags, and the gate\'s stripped before proxying', () => {
  assert.deepEqual(parseCookies('a=1; tt_session=abc; b=x=y; a=2'), { a: '1', tt_session: 'abc', b: 'x=y' })
  assert.deepEqual(parseCookies(undefined), {})
  assert.equal(serializeCookie('tt_session', 'v', { maxAgeS: 60, secure: true }), 'tt_session=v; Path=/; Max-Age=60; HttpOnly; SameSite=Lax; Secure')
  assert.equal(serializeCookie('tt_nonce', 'n', { path: '/__gate', maxAgeS: 0, sameSite: 'Strict', secure: false }), 'tt_nonce=n; Path=/__gate; Max-Age=0; HttpOnly; SameSite=Strict')
  assert.equal(stripGateCookies('tt_session=abc; theme=dark; tt_nonce=n; TT_other=1'), 'theme=dark')
  assert.equal(stripGateCookies('tt_session=abc'), null)
  assert.equal(stripGateCookies(undefined), null)
})

test('forwarded headers: loopback Host, no hop-by-hop but a chunked body stays chunked, X-Forwarded-* replaced not trusted', () => {
  const req = {
    headers: {
      host: 'trail.example-tailnet.ts.net',
      connection: 'keep-alive, x-secret-hop',
      'keep-alive': 'timeout=5',
      'x-secret-hop': '1',
      'transfer-encoding': 'chunked',
      'x-forwarded-for': '6.6.6.6',
      'x-forwarded-host': 'evil.example',
      cookie: 'tt_session=abc; theme=dark',
      origin: TAILNET,
      accept: 'text/html',
    },
  }
  assert.deepEqual(forwardHeaders(req, { port: 40123 }, { proto: 'https' }), {
    host: '127.0.0.1:40123',
    cookie: 'theme=dark',
    origin: TAILNET,
    accept: 'text/html',
    // Not the client's header passed on: Node de-chunked the body, and this
    // has Node chunk it again for the backend (see proxy.test.mjs).
    'transfer-encoding': 'chunked',
    'x-forwarded-host': 'trail.example-tailnet.ts.net',
    'x-forwarded-proto': 'https',
  })
})
