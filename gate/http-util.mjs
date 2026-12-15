// Small request/response helpers the gate's routes share: cookies, the
// `next` sanitizer, the navigation test, the sign-in throttle and the
// Origin check. Pure functions where possible, so the tests can pin them
// down without a server.

import net from 'node:net'

export const SESSION_COOKIE = 'tt_session'
export const NONCE_COOKIE = 'tt_nonce'
/** Each sign-in page's nonce has a cookie of its own, named for the nonce's
 *  first (random) characters, so no page load rewrites another page's. */
export const nonceCookieName = (nonce) => `${NONCE_COOKIE}_${String(nonce).slice(0, 8)}`

/** First value wins for a repeated name, like most servers. */
export function parseCookies(header) {
  const out = {}
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim()
  }
  return out
}

/**
 * @param {string} name
 * @param {string} value
 * @param {{path?: string, maxAgeS: number, sameSite?: 'Lax'|'Strict', secure: boolean}} o
 */
export function serializeCookie(name, value, { path = '/', maxAgeS, sameSite = 'Lax', secure }) {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAgeS}; HttpOnly; SameSite=${sameSite}${secure ? '; Secure' : ''}`
}

/**
 * Where to send someone after sign-in: a path on THIS site, or "/".
 *
 * Only an absolute path survives, and only if it still is one after the URL
 * parser has had its way with it: "//evil.example", "/\evil.example",
 * "/\t/evil.example" (tabs are stripped by the parser, leaving "//") and
 * "/.//evil.example" (dot-segment removal leaves "//") all name another host
 * to a browser. Gate pages are refused too, so a crafted link cannot bounce
 * somebody straight into, say, the login page in a loop.
 */
export function safeNext(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return '/'
  if (!raw.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(raw)) return '/'
  let u
  try { u = new URL(raw, 'http://gate.invalid') } catch { return '/' }
  if (u.origin !== 'http://gate.invalid') return '/'
  const out = u.pathname + u.search + u.hash
  if (out.startsWith('//') || u.pathname.startsWith('/__gate/')) return '/'
  return out
}

/**
 * Whether a request target is in origin-form: a path on this server, the
 * only form a browser sends us. Node also accepts absolute-form
 * ("GET http://host/x") and `*`, and the gate's routing and a backend's path
 * guards read the target as a path while Vite's file serving resolves it with
 * the URL parser, so a target the two read differently ("http://host/@fs/…",
 * "//host/@fs/…", "/\host/@fs/…" — the parser treats a backslash as a slash)
 * would slip past one of them. A target only counts if the URL parser, too,
 * leaves it on this host.
 */
export function originFormTarget(url) {
  if (typeof url !== 'string' || !url.startsWith('/')) return false
  let u
  try { u = new URL(url, 'http://gate.invalid') } catch { return false }
  return u.origin === 'http://gate.invalid'
}

/** A top-level page load (as opposed to fetch/XHR, an image, a script…):
 *  these get redirects and HTML pages; everything else gets JSON. Browsers
 *  say so in Sec-Fetch-Mode; the Accept header is the fallback for clients
 *  that do not send it. */
export function isNavigation(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false
  const mode = req.headers['sec-fetch-mode']
  if (mode) return mode === 'navigate'
  return String(req.headers.accept ?? '').includes('text/html')
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * CSRF guard for anything that can change state: the request must come from
 * one of the gate's own origins. A browser always sends Origin on a
 * cross-site POST; when Origin is absent, Sec-Fetch-Site: same-origin is the
 * browser vouching for the same thing. Neither (curl, a script on the Mac) is
 * refused — state-changing calls only ever come from the app's own pages.
 */
export function originAllowed(config, req) {
  if (SAFE_METHODS.has(req.method)) return true
  const origin = req.headers.origin
  if (origin !== undefined) return config.origins.includes(origin)
  return req.headers['sec-fetch-site'] === 'same-origin'
}

/**
 * Who is knocking, for the sign-in throttle. Behind `tailscale serve` every
 * request arrives from loopback, so the peer address alone would lump every
 * person into one bucket; tailscale appends the real tailnet address to
 * X-Forwarded-For. The LAST entry is the one tailscale wrote — anything
 * before it came from the client and could be anything.
 */
export function clientKey(req) {
  const peer = req.socket?.remoteAddress ?? 'unknown'
  const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1'
  if (loopback) {
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    const last = xff.at(-1)
    if (last && net.isIP(last)) return last
  }
  return peer
}

/**
 * Sliding-window limiter: at most `limit` attempts per key per `windowMs`,
 * plus a ceiling across all keys so a spray from many addresses is bounded
 * too.
 *
 * Its memory is bounded whatever is thrown at it: a key is only added by an
 * attempt that is let through (and at most `globalLimit` are, per window),
 * never by a refusal, and keys whose window has emptied are dropped once
 * there are more than `pruneAt`.
 */
export function createThrottle({ limit = 10, globalLimit = 100, windowMs = 5 * 60_000, pruneAt = 1000, clock = Date.now } = {}) {
  const hits = new Map()
  let all = []
  const prune = (arr, now) => arr.filter((t) => now - t < windowMs)
  return {
    /** Record an attempt; `{ ok: false, retryAfterS }` once over the limit. */
    take(key) {
      const now = clock()
      all = prune(all, now)
      const mine = prune(hits.get(key) ?? [], now)
      const full = mine.length >= limit ? mine : all.length >= globalLimit ? all : null
      if (full) {
        if (hits.has(key)) hits.set(key, mine)
        return { ok: false, retryAfterS: Math.max(1, Math.ceil((full[0] + windowMs - now) / 1000)) }
      }
      mine.push(now)
      all.push(now)
      hits.set(key, mine)
      if (hits.size > pruneAt) for (const [k, v] of hits) if (!prune(v, now).length) hits.delete(k)
      return { ok: true }
    },
    /** How many clients it is keeping track of. */
    get size() { return hits.size },
  }
}

/**
 * Read a small request body; rejects with `status: 413` past `limit` bytes.
 *
 * An oversized body is read to its end and thrown away (up to `discardLimit`
 * bytes) before the rejection, so the caller's 413 reaches a client that is
 * still sending: closing the socket on unread bytes makes the kernel answer
 * with a reset, and the client sees a dropped connection, not the 413. A
 * body past `discardLimit` (or one whose Content-Length already says it will
 * be) is not worth reading: the rejection then carries `close: true`, and
 * the caller answers with Connection: close.
 */
export function readBody(req, limit = 16 * 1024, discardLimit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const tooLarge = (close) => Object.assign(new Error('body too large'), { status: 413, close })
    const declared = Number(req.headers?.['content-length'])
    if (Number.isFinite(declared) && declared > discardLimit) {
      reject(tooLarge(true))
      return
    }
    let size = 0
    let chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > discardLimit) {
        req.pause()
        reject(tooLarge(true))
        return
      }
      if (size > limit) {
        chunks = null
        return
      }
      chunks?.push(c)
    })
    req.on('end', () => (chunks ? resolve(Buffer.concat(chunks).toString('utf8')) : reject(tooLarge(false))))
    req.on('error', reject)
  })
}

const BASE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
}

export function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body)
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

export function sendText(res, status, text, headers = {}) {
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(text), ...headers })
  res.end(text)
}

export function sendHtml(res, status, html, headers = {}) {
  res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(html), 'x-frame-options': 'DENY', ...headers })
  res.end(html)
}

export function redirect(res, location, headers = {}) {
  res.writeHead(302, { ...BASE_HEADERS, location, 'content-length': 0, ...headers })
  res.end()
}

/** 303: "the thing is done, now GET this" — after an OAuth callback, so a
 *  reload of the landing page never replays the callback. */
export function seeOther(res, location, headers = {}) {
  res.writeHead(303, { ...BASE_HEADERS, location, 'content-length': 0, ...headers })
  res.end()
}
