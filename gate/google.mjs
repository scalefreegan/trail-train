// Verifying the ID token Google's sign-in button hands the login page.
//
// The browser gets a signed JWT from Google and POSTs it here; nothing about
// it is trusted until it checks out against Google's published signing keys
// and every claim below. There is no client secret anywhere in this: an ID
// token is verified with public keys alone, which is also why the tests can
// stand in a locally generated key pair for Google's and need no network.
//
// What "checks out" means (Google's "Verify the Google ID token on your server
// side" guide, plus the nonce):
//   - signed by one of Google's current keys, RS256 (the only alg Google uses
//     for ID tokens; pinning it shuts out `none` and HMAC-with-the-public-key)
//   - iss is https://accounts.google.com or accounts.google.com (Google issues both)
//   - aud is OUR client id — a token minted for another site does not sign in here
//   - not expired (a minute of clock skew allowed)
//   - email_verified is literally true — the allowlist is by email, so an
//     unverified address is a claim anybody could make
//   - nonce is one the tt_nonce_* cookies hold: a cookie per login page, for
//     the last few this browser loaded (several tabs can be on that page at
//     once, and each must be able to sign in) — and, checked by the caller
//     with createNonces, one this gate issued and nobody has used
//
// The cookie alone proves little: a script sets whatever cookie it likes,
// and the nonce is readable in the token itself. What makes a lifted token
// useless is that the gate signs every nonce it hands out and remembers every
// one that has been used (createNonces below): the sign-in POST must carry a
// nonce this gate issued, less than half an hour ago, that nobody has used —
// so a credential signs in once, and a captured one replays into nothing.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRemoteJWKSet, jwtVerify } from 'jose'

import { writePrivateJson } from './store.mjs'

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']

/** Google's real key set, fetched lazily and cached by jose. */
export const googleKeys = () => createRemoteJWKSet(new URL(GOOGLE_JWKS_URL))

/** Why a credential was refused. `code` is what the login page branches on;
 *  the message is safe to show the person. */
export class SignInError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// A nonce is 40 bytes, base64url (54 characters):
//   random (16) ‖ issued-at, ms since the epoch (8, big-endian) ‖ HMAC-SHA256(key, the first 24)[:16]
// so loading the login page costs the gate nothing it keeps — anybody can
// load it as often as they like and no outstanding nonce of anybody else's is
// pushed out. Only a nonce that is USED is remembered, and only a sign-in
// whose Google credential checked out (behind the sign-in throttle) gets
// that far.
const NONCE_RANDOM = 16
const NONCE_BODY = NONCE_RANDOM + 8
const NONCE_BYTES = NONCE_BODY + 16
const NONCE_SHAPE = /^[A-Za-z0-9_-]{54}$/
/** How far in the future an issue time may be (the clock was set back). */
const NONCE_SKEW_MS = 60_000

/**
 * The gate's nonce key: 32 random bytes in `file` (mode 600), made the first
 * time and read every time after, so a login page loaded before a gate
 * restart still signs in after it. Made under a temporary name and linked
 * into place, so a crash never leaves a half-written key behind.
 */
function nonceKey(file) {
  if (!fs.existsSync(file)) {
    const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`
    fs.writeFileSync(tmp, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' })
    try { fs.linkSync(tmp, file) } catch (e) { if (e.code !== 'EEXIST') throw e } finally { fs.rmSync(tmp, { force: true }) }
  }
  fs.chmodSync(file, 0o600)
  const key = fs.readFileSync(file)
  if (key.length !== 32) throw new Error(`${file} is not a nonce key (${key.length} bytes, not 32) — remove it and the gate makes a new one`)
  return key
}

/**
 * The login page's nonces: signed when issued, so the gate keeps nothing for
 * a page load, and remembered once used, so each signs in once.
 *
 * The used ones are written to <home>/spent-nonces.json (mode 600) before the
 * sign-in that used one is answered, so a captured credential stays refused
 * across a gate restart, and are forgotten once their half hour is up (then
 * the age check refuses them anyway). The book is capped at `max`. When it is
 * full, sign-in is refused, plainly, until some expire — never by forgetting
 * a used nonce early, which would let it be replayed. The sign-in throttle
 * (100 attempts per five minutes across everybody) keeps a real gate far
 * below the cap.
 *
 * @param {{home: string, ttlMs?: number, max?: number, clock?: () => number}} o
 */
export function createNonces({ home, ttlMs = 30 * 60_000, max = 10_000, clock = Date.now }) {
  if (!home) throw new Error('createNonces needs the gate home (its key and used nonces live there)')
  const key = nonceKey(path.join(home, 'nonce-key'))
  const spentFile = path.join(home, 'spent-nonces.json')
  /** nonce -> when it may be forgotten (its issue time + ttlMs). */
  const spent = new Map()
  let saved
  try { saved = JSON.parse(fs.readFileSync(spentFile, 'utf8')) } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${spentFile} is not readable JSON (${e.message}) — fix or remove it; the gate will not guess`)
  }
  const now0 = clock()
  for (const [n, until] of Object.entries(saved ?? {})) if (NONCE_SHAPE.test(n) && Number(until) > now0) spent.set(n, Number(until))

  const mac = (body) => crypto.createHmac('sha256', key).update(body).digest().subarray(0, NONCE_BYTES - NONCE_BODY)

  /** When `nonce` was issued, if this gate issued it exactly as written; else null. */
  function issuedAt(nonce) {
    if (typeof nonce !== 'string' || !NONCE_SHAPE.test(nonce)) return null
    const raw = Buffer.from(nonce, 'base64url')
    // Canonical only: base64url has spellings that decode to the same bytes
    // (the last character's spare bits), and every one of them would be a
    // fresh key in the book of used nonces.
    if (raw.length !== NONCE_BYTES || raw.toString('base64url') !== nonce) return null
    if (!crypto.timingSafeEqual(raw.subarray(NONCE_BODY), mac(raw.subarray(0, NONCE_BODY)))) return null
    return Number(raw.readBigUInt64BE(NONCE_RANDOM))
  }

  let queue = Promise.resolve()
  function save() {
    const run = queue.then(() => writePrivateJson(spentFile, Object.fromEntries(spent)))
    queue = run.catch(() => {})
    return run
  }

  return {
    ttlMs,
    max,
    /** A fresh nonce for one login page. Keeps nothing. */
    issue() {
      const body = Buffer.alloc(NONCE_BODY)
      crypto.randomFillSync(body, 0, NONCE_RANDOM)
      body.writeBigUInt64BE(BigInt(clock()), NONCE_RANDOM)
      return Buffer.concat([body, mac(body)]).toString('base64url')
    },
    /**
     * Use `nonce` up. 'ok' once for a nonce this gate issued less than
     * `ttlMs` ago, and only once its use is on disk; 'expired' for anything
     * else (never issued, altered, too old, already used); 'full' when the
     * book of used nonces is, and this one was not used.
     * @returns {Promise<'ok'|'expired'|'full'>}
     */
    async spend(nonce) {
      const at = issuedAt(nonce)
      const now = clock()
      if (at === null || now - at > ttlMs || at - now > NONCE_SKEW_MS || spent.has(nonce)) return 'expired'
      if (spent.size >= max) for (const [n, until] of spent) if (until <= now) spent.delete(n)
      if (spent.size >= max) return 'full'
      // Recorded before the first await, so two POSTs of one nonce landing
      // together cannot both get past the check above.
      spent.set(nonce, at + ttlMs)
      await save()
      return 'ok'
    },
    /** Whether `nonce` could still sign in: this gate issued it, less than
     *  `ttlMs` ago, and nobody has used it. Keeps nothing. */
    live(nonce) {
      const at = issuedAt(nonce)
      const now = clock()
      return at !== null && now - at <= ttlMs && at - now <= NONCE_SKEW_MS && !spent.has(nonce)
    },
    /** When `nonce` was issued (ms since the epoch), if this gate issued it
     *  exactly as written; else null. */
    issuedAt,
    /** How many used nonces are remembered. */
    get spentCount() { return spent.size },
    /** Settle the queued writes (tests, shutdown). */
    flush: () => queue,
  }
}

/** Equal-length, constant-time string comparison. Lengths are not secret. */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * `expect.nonce` is the nonce the browser's cookie holds, or the list of them
 * (one per recently loaded login page); the token's must be one of them, and
 * comes back as `nonce` for the caller to spend.
 * @param {import('jose').JWTVerifyGetKey} keys Google's JWKS, or a test's local one
 * @returns {(credential: string, expect: {clientId: string, nonce: string|string[]|null}) =>
 *   Promise<{sub: string, email: string, name: string|null, nonce: string}>}
 */
export function makeVerifier(keys) {
  return async function verifyGoogleCredential(credential, { clientId, nonce }) {
    if (typeof credential !== 'string' || !credential || credential.length > 8192) {
      throw new SignInError('bad_token', 'Google did not send a sign-in.')
    }
    let payload
    try {
      ({ payload } = await jwtVerify(credential, keys, {
        issuer: GOOGLE_ISSUERS,
        audience: clientId,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'email', 'exp', 'iat'],
        clockTolerance: 60,
      }))
    } catch {
      // jose's reasons (wrong audience, expired, bad signature…) are for a
      // log, not for the page; every one of them means "sign in again".
      throw new SignInError('bad_token', 'That sign-in did not check out. Try again.')
    }
    // Every claim used below is taken only in the type Google issues it in,
    // never coerced: String(["a@b"]) is "a@b", so an array (or any other
    // shape) in a claim the allowlist reads would otherwise pass as the
    // address it spells.
    if (typeof payload.sub !== 'string' || !payload.sub) throw new SignInError('bad_token', 'That sign-in did not check out. Try again.')
    if (typeof payload.email !== 'string' || !payload.email) throw new SignInError('bad_token', 'That sign-in did not check out. Try again.')
    if (payload.email_verified !== true) {
      throw new SignInError('email_unverified', 'Google has not verified that email address, so it cannot be used here.')
    }
    // No nonce cookie: the login page was loaded too long ago (or in another
    // browser). A reload issues a fresh one.
    const held = [].concat(nonce ?? []).filter((n) => typeof n === 'string' && n)
    if (!held.length) throw new SignInError('sign_in_expired', 'The sign-in page timed out. Reload it and try again.')
    if (typeof payload.nonce !== 'string' || !held.some((n) => safeEqual(payload.nonce, n))) {
      throw new SignInError('bad_nonce', 'That sign-in was not started from this page. Reload it and try again.')
    }
    return { sub: payload.sub, email: payload.email, name: typeof payload.name === 'string' ? payload.name : null, nonce: payload.nonce }
  }
}
