// The reverse proxy from the gate to one person's backend: plain HTTP
// (including the long-lived SSE streams the coach and resync endpoints
// answer with) and WebSocket upgrades (Vite's HMR socket). node:http alone —
// the job is small enough that a proxy library would mostly be surface.
//
// What changes on the way through, and why:
//   - X-Trail-Backend-Token carries the backend's per-spawn token
//     (supervisor.mjs), without which the backend refuses the request. Any
//     copy the client sent is dropped first, with the rest of X-Trail-*.
//   - Host becomes the backend's loopback address. Backends listen on
//     127.0.0.1 only and their own guard (crossSiteBlocked in
//     web/vite.config.ts) refuses a Host it does not know; the gate has
//     already checked the real one.
//   - tt_* cookies are removed. tt_session is a bearer credential for the
//     gate; the app has no use for it, and a backend that logged request
//     headers would otherwise be writing live sessions into a log.
//   - Hop-by-hop headers (Connection and what it names, Keep-Alive,
//     Transfer-Encoding, …) are per-connection by definition and are not
//     forwarded in either direction.
//   - X-Forwarded-Host / X-Forwarded-Proto say where the browser really was,
//     for anything (phase 2's connect callbacks) that has to build a URL the
//     browser can follow. Incoming X-Forwarded-*, Forwarded, X-Real-IP and
//     anything in the gate's own X-Trail-* namespace are dropped, never
//     trusted: whatever the gate one day tells a backend, a browser must not
//     be able to say it first.
//   - A body keeps its framing. Node has already parsed the browser's
//     (Content-Length, or chunked), so the backend gets the same length, or
//     a body Node chunks afresh, whatever the method. Without that, Node's
//     client sends a GET or DELETE body with no framing at all, and the
//     backend reads it as a second request that never passed the gate's
//     checks (request smuggling). Framing the gate cannot pass on faithfully
//     (a transfer-coding other than chunked, Content-Length beside
//     Transfer-Encoding) is refused with a 400 before anything is forwarded.
// Everything else — method, path, query, body, status, response headers —
// passes through untouched and streams without buffering.

import http from 'node:http'

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])
/** Request headers a client may not send through, beyond the hop-by-hop ones. */
const CLIENT_MAY_NOT_SET = /^(x-forwarded-|x-trail-|forwarded$|x-real-ip$)/
/** Never removed because Connection names them: they frame the body (or, for
 *  Host, are rewritten below anyway). */
const FRAMING = new Set(['content-length', 'host'])

/**
 * Why a request's body framing cannot be forwarded as it is, or null when it
 * can. Node's own parser already refuses most malformed framing (duplicate or
 * listed Content-Length, Content-Length beside chunked); this is the gate's
 * own word on it, so the guarantee does not rest on parser defaults.
 * @param {http.IncomingMessage} req
 * @param {{upgrade?: boolean}} [o] a WebSocket handshake carries no body at all
 */
export function framingProblem(req, { upgrade = false } = {}) {
  const te = req.headers['transfer-encoding']
  const cl = req.headers['content-length']
  if (te !== undefined && cl !== undefined) return 'both Content-Length and Transfer-Encoding'
  if (te !== undefined && String(te).trim().toLowerCase() !== 'chunked') return `Transfer-Encoding "${te}"`
  if (cl !== undefined && !/^\d+$/.test(String(cl))) return `Content-Length "${cl}"`
  if (upgrade && (te !== undefined || (cl !== undefined && Number(cl) !== 0))) return 'a body on a WebSocket handshake'
  return null
}

/** The Cookie header without the gate's own cookies, or null if nothing is left. */
export function stripGateCookies(header) {
  if (!header) return null
  const kept = String(header).split(';').map((s) => s.trim()).filter((c) => c && !/^tt_/i.test(c))
  return kept.length ? kept.join('; ') : null
}

function connectionTokens(headers) {
  return new Set(String(headers.connection ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
}

/** Request headers as the backend should see them. */
export function forwardHeaders(req, target, { proto, upgrade = false }) {
  const named = connectionTokens(req.headers)
  for (const k of FRAMING) named.delete(k)
  const out = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(k) || named.has(k) || k === 'host' || CLIENT_MAY_NOT_SET.test(k)) continue
    if (k === 'cookie') {
      const c = stripGateCookies(v)
      if (c) out.cookie = c
      continue
    }
    out[k] = v
  }
  // Transfer-Encoding is hop-by-hop, so it went above; Node has de-chunked
  // the body, and setting it again makes Node chunk it afresh for the
  // backend, for every method (a handshake has no body to frame).
  if (req.headers['transfer-encoding'] !== undefined && !upgrade) out['transfer-encoding'] = 'chunked'
  if (upgrade) delete out['content-length']
  out.host = `127.0.0.1:${target.port}`
  if (target.token) out['x-trail-backend-token'] = target.token
  if (req.headers.host) out['x-forwarded-host'] = req.headers.host
  out['x-forwarded-proto'] = proto
  if (upgrade) {
    out.connection = 'Upgrade'
    out.upgrade = req.headers.upgrade
  }
  return out
}

function responseHeaders(up, extraSetCookie) {
  const named = connectionTokens(up.headers)
  const out = {}
  for (const [k, v] of Object.entries(up.headers)) {
    if (HOP_BY_HOP.has(k) || named.has(k)) continue
    out[k] = v
  }
  if (extraSetCookie?.length) out['set-cookie'] = [...(up.headers['set-cookie'] ?? []), ...extraSetCookie]
  return out
}

/** How long a backend has to accept the connection. On loopback that is
 *  instant even for a stuck process (the kernel accepts for it), so running
 *  out means something is badly wrong. */
export const CONNECT_TIMEOUT_MS = 5000
/** How long a backend has, once the request is all sent, to START its answer
 *  (the status line and headers). Generous: a cold dependency optimization
 *  holds a module request that long. Once the answer has started there is no
 *  timeout at all — an SSE stream (a coach turn, an intake) is quiet for
 *  minutes between events, and is the backend's to end. A backend that has
 *  stopped answering altogether is the supervisor's liveness check's to find
 *  (seconds, not this). */
export const HEADERS_TIMEOUT_MS = 120_000

/**
 * Bound the wait for `upstream`'s answer to start: `connectMs` to connect,
 * then `headersMs` from the request being sent to its response (or, for an
 * upgrade, its 101). Calls `onTimeout` with the phase and destroys the
 * request when either runs out; does nothing once the answer has started.
 */
function boundWait(upstream, { connectMs, headersMs, onTimeout }) {
  let timer = null
  let connected = false
  let sent = false
  let answered = false
  const arm = (ms, phase) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      onTimeout(phase)
      upstream.destroy(Object.assign(new Error(`backend timeout (${phase})`), { code: 'UPSTREAM_TIMEOUT', phase }))
    }, ms)
  }
  const done = () => { answered = true; clearTimeout(timer) }
  // The answer's clock starts once the request is connected AND all sent (a
  // big upload takes the time it takes), in whichever order those happen.
  const progress = () => {
    if (answered) return
    if (!connected) return
    if (sent) arm(headersMs, 'headers')
    else clearTimeout(timer)
  }
  arm(connectMs, 'connect')
  upstream.once('socket', (s) => {
    const up = () => { connected = true; progress() }
    // A pooled keep-alive socket is already connected.
    if (s.connecting) s.once('connect', up)
    else up()
  })
  upstream.once('finish', () => { sent = true; progress() })
  upstream.once('response', done)
  upstream.once('upgrade', done)
  upstream.once('close', done)
}

/**
 * Forward one HTTP request to `target` and stream the answer back.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {{port: number}} target
 * @param {{proto: string, extraSetCookie?: string[], onUnreachable: (err: Error) => void,
 *   onTimeout?: (phase: 'connect'|'headers') => void, connectTimeoutMs?: number, headersTimeoutMs?: number}} opts
 *   `onUnreachable` answers the browser when the backend could not be reached
 *   before any response started (it crashed, or is restarting); `onTimeout`
 *   when it did not start answering in time (CONNECT_TIMEOUT_MS,
 *   HEADERS_TIMEOUT_MS). Without `onTimeout`, `onUnreachable` answers that too.
 */
export function proxyHttp(req, res, target, {
  proto, extraSetCookie, onUnreachable, onTimeout,
  connectTimeoutMs = CONNECT_TIMEOUT_MS, headersTimeoutMs = HEADERS_TIMEOUT_MS,
}) {
  if (framingProblem(req)) {
    // The rest of this connection cannot be trusted to line up either.
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close', 'cache-control': 'no-store' })
    res.end('Malformed request: its body framing cannot be passed on.')
    return
  }
  const upstream = http.request({
    host: '127.0.0.1',
    port: target.port,
    method: req.method,
    path: req.url,
    headers: forwardHeaders(req, target, { proto }),
  }, (up) => {
    res.writeHead(up.statusCode, up.statusMessage, responseHeaders(up, extraSetCookie))
    up.pipe(res)
    up.on('error', () => res.destroy())
  })
  let timedOut = null
  boundWait(upstream, { connectMs: connectTimeoutMs, headersMs: headersTimeoutMs, onTimeout: (phase) => { timedOut = phase } })
  upstream.on('error', (err) => {
    if (res.headersSent) res.destroy()
    else if (timedOut && onTimeout) onTimeout(timedOut)
    else onUnreachable(err)
  })
  // The browser went away (tab closed mid-SSE): stop the backend's side too,
  // so a long stream does not keep running for nobody.
  res.on('close', () => { if (!res.writableFinished) upstream.destroy() })
  req.pipe(upstream)
}

/** Refuse an upgrade on the raw socket (there is no ServerResponse for one). */
export function refuseUpgrade(socket, status, reason) {
  if (socket.destroyed) return
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`)
}

/**
 * Tunnel a WebSocket upgrade to `target`: replay the handshake there, relay
 * its 101 (or its refusal) back, then splice the two sockets together.
 */
export function proxyUpgrade(req, socket, head, target, { proto, connectTimeoutMs = CONNECT_TIMEOUT_MS, headersTimeoutMs = HEADERS_TIMEOUT_MS }) {
  if (framingProblem(req, { upgrade: true })) return refuseUpgrade(socket, 400, 'Bad Request')
  socket.setNoDelay(true)
  socket.setTimeout(0)
  const upstream = http.request({
    host: '127.0.0.1',
    port: target.port,
    method: req.method,
    path: req.url,
    headers: forwardHeaders(req, target, { proto, upgrade: true }),
  })
  upstream.on('upgrade', (up, upSocket, upHead) => {
    upSocket.setNoDelay(true)
    upSocket.setTimeout(0)
    let lines = `HTTP/1.1 ${up.statusCode} ${up.statusMessage}\r\n`
    for (let i = 0; i < up.rawHeaders.length; i += 2) lines += `${up.rawHeaders[i]}: ${up.rawHeaders[i + 1]}\r\n`
    socket.write(lines + '\r\n')
    if (upHead?.length) socket.write(upHead)
    if (head?.length) upSocket.write(head)
    upSocket.pipe(socket)
    socket.pipe(upSocket)
    const close = () => { socket.destroy(); upSocket.destroy() }
    socket.on('error', close)
    upSocket.on('error', close)
    socket.on('close', close)
    upSocket.on('close', close)
  })
  // The backend answered without upgrading (a 403 from its own guard, a 404):
  // pass that answer on and hang up.
  upstream.on('response', (up) => {
    let lines = `HTTP/1.1 ${up.statusCode} ${up.statusMessage}\r\n`
    for (let i = 0; i < up.rawHeaders.length; i += 2) {
      const k = up.rawHeaders[i].toLowerCase()
      if (k === 'connection' || k === 'transfer-encoding') continue
      lines += `${up.rawHeaders[i]}: ${up.rawHeaders[i + 1]}\r\n`
    }
    socket.write(lines + 'Connection: close\r\n\r\n')
    up.pipe(socket)
  })
  // Bounded until the backend answers the handshake; an open socket after
  // that is idle as long as the page is.
  let timedOut = false
  boundWait(upstream, { connectMs: connectTimeoutMs, headersMs: headersTimeoutMs, onTimeout: () => { timedOut = true } })
  upstream.on('error', () => (timedOut ? refuseUpgrade(socket, 504, 'Gateway Timeout') : refuseUpgrade(socket, 502, 'Bad Gateway')))
  socket.on('error', () => upstream.destroy())
  upstream.end()
}
