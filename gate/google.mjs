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
//   - nonce equals the one this gate issued the page (tt_nonce cookie)
//
// The cookie alone proves little: a script sets whatever cookie it likes,
// and the nonce is readable in the token itself. What makes a lifted token
// useless is the gate's own record (createNonces below): every nonce it
// issued, for half an hour, usable once. The sign-in POST must carry one
// that is still outstanding, and spends it — so a credential signs in once,
// and a captured one replays into nothing.

import crypto from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'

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

/**
 * The nonces this gate has handed login pages and not yet seen used. Memory
 * only: a gate restart forgets them, and a page from before it says "reload".
 * Capped so loading the login page in a loop cannot grow the gate's memory —
 * past the cap the oldest go first, and an expired one is never accepted.
 * @param {{ttlMs?: number, max?: number, clock?: () => number}} [o]
 */
export function createNonces({ ttlMs = 30 * 60_000, max = 10_000, clock = Date.now } = {}) {
  /** nonce -> expiresAt; a Map keeps issue order, so the first key is the oldest. */
  const issued = new Map()
  return {
    ttlMs,
    /** A fresh nonce for one login page. */
    issue() {
      const now = clock()
      // Issued in expiry order, so the expired ones are all at the front.
      for (const [n, expiresAt] of issued) {
        if (expiresAt > now) break
        issued.delete(n)
      }
      const nonce = crypto.randomBytes(24).toString('base64url')
      issued.set(nonce, now + ttlMs)
      while (issued.size > max) issued.delete(issued.keys().next().value)
      return nonce
    },
    /** True once per issued, unexpired nonce; it is spent either way. */
    spend(nonce) {
      if (typeof nonce !== 'string' || !issued.has(nonce)) return false
      const expiresAt = issued.get(nonce)
      issued.delete(nonce)
      return expiresAt > clock()
    },
    get size() { return issued.size },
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
 * @param {import('jose').JWTVerifyGetKey} keys Google's JWKS, or a test's local one
 * @returns {(credential: string, expect: {clientId: string, nonce: string|null}) =>
 *   Promise<{sub: string, email: string, name: string|null}>}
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
    if (typeof payload.sub !== 'string' || !payload.sub) throw new SignInError('bad_token', 'That sign-in did not check out. Try again.')
    if (payload.email_verified !== true) {
      throw new SignInError('email_unverified', 'Google has not verified that email address, so it cannot be used here.')
    }
    // No nonce cookie: the login page was loaded too long ago (or in another
    // browser). A reload issues a fresh one.
    if (!nonce) throw new SignInError('sign_in_expired', 'The sign-in page timed out. Reload it and try again.')
    if (!safeEqual(String(payload.nonce ?? ''), nonce)) {
      throw new SignInError('bad_nonce', 'That sign-in was not started from this page. Reload it and try again.')
    }
    return { sub: payload.sub, email: String(payload.email), name: typeof payload.name === 'string' ? payload.name : null }
  }
}
