// A whole gate for the end-to-end tests (gate.test.mjs): an ephemeral port,
// a temp home, a gate.json naming that port, Google stood in for by a local
// key set, and every backend stubbed onto one fake backend server. Not a
// test file itself.

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { createGate } from './app.mjs'
import { watchConfig } from './config.mjs'
import { createConnector } from './connect.mjs'
import { makeVerifier } from './google.mjs'
import { nonceCookieName } from './http-util.mjs'
import { createThrottle } from './http-util.mjs'
import { openStore } from './store.mjs'
import { CHECKOUT, TAILNET, googleStandIn, writeGateJson } from './testkit.mjs'

/** Plain node:http request — unlike fetch, it lets a test set Host and the
 *  Sec-Fetch-* headers a browser would. Resolves with the whole body. */
export function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body))
    req.end()
  })
}

/**
 * A stand-in for one person's Vite: echoes what it was sent as JSON, streams
 * on /stream, holds a stream open forever on /hold (a coach run, an SSE
 * resync), and on a WebSocket upgrade answers 101 and then echoes every byte
 * back — enough to prove the tunnel carries both directions.
 */
export async function fakeBackend(t) {
  const seen = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seen.push({ method: req.method, url: req.url, headers: req.headers, body })
      if (req.url === '/hold') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: open\n\n')
        return
      }
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'set-cookie': 'app=1; Path=/' })
        res.write('data: one\n\n')
        setTimeout(() => res.end('data: two\n\n'), 20)
        return
      }
      res.writeHead(req.url === '/teapot' ? 418 : 200, { 'content-type': 'application/json', 'x-backend': 'yes' })
      res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }))
    })
  })
  server.on('upgrade', (req, socket) => {
    seen.push({ upgrade: true, url: req.url, headers: req.headers })
    if (req.url.startsWith('/refuse')) {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 4\r\n\r\nnope')
      return
    }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.on('data', (d) => socket.write(d))
    // HTTP server sockets allow half-open connections, so without this the
    // fake would hold its end open after the client hung up — which a real
    // WebSocket server (Vite's `ws`) does not do.
    socket.on('end', () => socket.end())
    socket.on('error', () => {})
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }))
  return { port: server.address().port, seen }
}

/** A supervisor that "runs" every backend on the given fake backend's port.
 *  `ready: false` keeps them booting, for the starting-page paths. */
export function stubSupervisor(port, { ready = true } = {}) {
  const backends = new Map()
  const specs = []
  return {
    specs,
    stopped: [],
    ready,
    ensure(spec) {
      specs.push(spec)
      if (!backends.has(spec.key)) backends.set(spec.key, { key: spec.key, spec, port, token: `token-of-${spec.key}`, failures: 0, get state() { return this._s.ready ? 'ready' : 'starting' }, _s: this })
      return backends.get(spec.key)
    },
    get(key) { return backends.get(key) ?? null },
    keys: () => [...backends.keys()],
    async waitReady() { return this.ready },
    async stop(key) { backends.delete(key); this.stopped.push(key) },
    async stopAll() { backends.clear() },
  }
}

/** Stands in for fetch toward the providers' token endpoints: answers from
 *  `routes` (url -> Response, or a function of the request) and records every
 *  call. Anything unrouted throws, as an unplugged network would. */
export function stubFetch(routes = {}) {
  const calls = []
  async function fetch(url, init = {}) {
    const call = { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? new URLSearchParams(init.body) : null }
    calls.push(call)
    const route = routes[call.url]
    if (!route) throw new TypeError(`fetch failed (no stub for ${call.url})`)
    return typeof route === 'function' ? route(call) : route.clone()
  }
  return { fetch, calls, routes }
}

/**
 * A whole gate on an ephemeral port, with a temp home, a gate.json naming
 * that port, Google stood in for by a local key set, and backends stubbed
 * onto one fake backend server.
 *
 * The connector reads the owner's app credentials and writes the owner's
 * tokens under `ownerHome` — a temp directory standing in for the real home,
 * which no test may touch — with an empty environment (so a developer's own
 * GOOGLE_CAL_API_* exports change nothing) and `fetch` stubbed.
 */
export async function startGate(t, { config = {}, ready = true, throttle, loginPageThrottle, nonces, fetch = stubFetch().fetch, env = {}, crewShell = null } = {}) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'tt-gate-'))
  const ownerHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'tt-owner-home-'))
  const backend = await fakeBackend(t)
  const google = await googleStandIn()
  const server = http.createServer()
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const local = `http://localhost:${port}`
  const file = writeGateJson(home, { origins: [local, TAILNET], ...config })
  let now = Date.now()
  let edits = 0
  const clock = () => now
  const cfg = watchConfig(file, { log: () => {}, clock })
  const store = await openStore(home)
  const supervisor = stubSupervisor(backend.port, { ready })
  const logs = []
  const log = (m) => logs.push(m)
  const connector = createConnector({ ownerHome, env, fetch, clock, log })
  const gate = createGate({
    config: cfg, store, supervisor, home, checkout: CHECKOUT,
    verify: makeVerifier(google.keys),
    throttle: throttle ?? createThrottle({ limit: 1000, globalLimit: 1000 }),
    loginPageThrottle: loginPageThrottle ?? createThrottle({ limit: 1000, globalLimit: 1000 }),
    ...(nonces ? { nonces: nonces(home) } : {}),
    bootWaitMs: { navigation: 10, other: 10 },
    log,
    connector,
    crewShell,
  })
  server.on('request', gate.request)
  server.on('upgrade', gate.upgrade)
  // One teardown, in order: sign-in starts a backend without waiting for it,
  // so a root may still be being written when the test body ends — let that
  // finish, and the store's queued writes, before the home is removed under
  // them.
  t.after(async () => {
    await new Promise((r) => { server.closeAllConnections?.(); server.close(r) })
    await gate.idle()
    await store.flush()
    await fsp.rm(home, { recursive: true, force: true })
    await fsp.rm(ownerHome, { recursive: true, force: true })
  })

  const hostHeader = `localhost:${port}`
  /** Request with this gate's own Host (and Origin, for state changes). */
  const call = (opts = {}) => {
    const method = opts.method ?? 'GET'
    const headers = { host: hostHeader, ...(method !== 'GET' && method !== 'HEAD' ? { origin: local } : {}), ...opts.headers }
    for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k]
    return request(port, { ...opts, method, headers })
  }

  /** Load the login page for its nonce cookie, then sign in with a token
   *  carrying that nonce. Returns the response and the session cookie.
   *  `headers` go on both requests; `cookie` is an extra cookie the browser
   *  already holds when it POSTs (an older session, say). */
  async function signIn(claims = {}, { headers = {}, cookie, next } = {}) {
    const page = await call({ path: '/__gate/login', headers })
    const nonce = pageNonce(page.headers['set-cookie'])
    const credential = await google.token({ nonce, ...claims })
    const res = await call({
      method: 'POST', path: '/__gate/google',
      headers: { 'content-type': 'application/json', ...headers, cookie: [nonceCookieHeader(nonce), cookie].filter(Boolean).join('; ') },
      body: { credential, next },
    })
    return { res, session: cookieValue(res.headers['set-cookie'], 'tt_session'), nonce }
  }

  return {
    home, port, local, file, backend, google, store, supervisor, logs, call, signIn, hostHeader, ownerHome, connector,
    clock, gate,
    /** Move the config watcher's clock on, so the next request re-stats gate.json. */
    tick(ms = 1000) { now += ms },
    /** Edit gate.json as the owner would. The mtime is pushed a whole
     *  second further each time: two edits inside one millisecond would
     *  otherwise share an mtime, and the second would look like no edit.
     *  `tick: false` leaves the watcher's clock alone, so the edit is only
     *  noticed after a later `tick()`. */
    rewriteConfig(overrides, { tick = true } = {}) {
      writeGateJson(home, { origins: [local, TAILNET], ...overrides })
      const later = new Date(Date.now() + 5000 + ++edits * 1000)
      fs.utimesSync(file, later, later)
      if (tick) now += 1000
    },
  }
}

/** The value of one cookie in a Set-Cookie header list. */
export function cookieValue(setCookie, name) {
  for (const c of [].concat(setCookie ?? [])) {
    const m = c.match(new RegExp(`^${name}=([^;]*)`))
    if (m) return m[1]
  }
  return undefined
}

/** The nonce a sign-in page response set (its tt_nonce_* cookie's value). */
export function pageNonce(setCookie) {
  for (const c of [].concat(setCookie ?? [])) {
    const m = c.match(/^tt_nonce_[^=]+=([^;]+)/)
    if (m) return m[1]
  }
  return undefined
}

/** The Cookie header entry a browser sends back for a page's nonce. */
export const nonceCookieHeader = (nonce) => `${nonceCookieName(nonce)}=${nonce}`

/**
 * A browser's cookie jar, as much of one as these tests need: Set-Cookie
 * headers in (in the order the browser processes them; Max-Age=0 removes),
 * a Cookie header out. Paths are ignored: every test request it serves is
 * under /__gate.
 */
export function cookieJar() {
  const held = new Map()
  return {
    take(setCookie) {
      for (const c of [].concat(setCookie ?? [])) {
        const [pair, ...attrs] = c.split(';')
        const i = pair.indexOf('=')
        const name = pair.slice(0, i).trim()
        if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) held.delete(name)
        else held.set(name, pair.slice(i + 1).trim())
      }
    },
    header: () => [...held].map(([k, v]) => `${k}=${v}`).join('; '),
    names: () => [...held.keys()],
    get: (name) => held.get(name),
    set: (name, value) => { held.set(name, value) },
  }
}

/** The attributes of one cookie in a Set-Cookie header list, lower-cased. */
export function cookieAttrs(setCookie, name) {
  for (const c of [].concat(setCookie ?? [])) {
    if (!c.startsWith(`${name}=`)) continue
    return c.split(';').slice(1).map((s) => s.trim().toLowerCase())
  }
  return null
}
