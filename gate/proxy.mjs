// The reverse proxy from the gate to one person's backend: plain HTTP
// (including the long-lived SSE streams the coach and resync endpoints
// answer with) and WebSocket upgrades (Vite's HMR socket). node:http alone —
// the job is small enough that a proxy library would mostly be surface.
//
// What changes on the way through, and why:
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
//     browser can follow. Incoming X-Forwarded-* are replaced, never trusted.
// Everything else — method, path, query, body, status, response headers —
// passes through untouched and streams without buffering.

import http from 'node:http'

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])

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
  const out = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(k) || named.has(k) || k === 'host' || k.startsWith('x-forwarded-')) continue
    if (k === 'cookie') {
      const c = stripGateCookies(v)
      if (c) out.cookie = c
      continue
    }
    out[k] = v
  }
  out.host = `127.0.0.1:${target.port}`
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

/**
 * Forward one HTTP request to `target` and stream the answer back.
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {{port: number}} target
 * @param {{proto: string, extraSetCookie?: string[], onUnreachable: (err: Error) => void}} opts
 *   `onUnreachable` answers the browser when the backend could not be reached
 *   before any response started (it crashed, or is restarting).
 */
export function proxyHttp(req, res, target, { proto, extraSetCookie, onUnreachable }) {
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
  upstream.on('error', (err) => {
    if (!res.headersSent) onUnreachable(err)
    else res.destroy()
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
export function proxyUpgrade(req, socket, head, target, { proto }) {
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
  upstream.on('error', () => refuseUpgrade(socket, 502, 'Bad Gateway'))
  socket.on('error', () => upstream.destroy())
  upstream.end()
}
