// The gate's two pieces of state: the account registry (users.json) and the
// signed-in sessions (sessions.json), both under the gate home.
//
// Memory is the source of truth while the gate runs; the files are how it
// survives a restart. Every change is written through at once, atomically
// (temp file + rename), with writes queued so two sign-ins landing together
// can never interleave half of one file with half of another.
//
// Accounts are keyed by Google's `sub`, not the email: one Google identity is
// one account even if its address changes, and an address later reused by a
// different Google account does not inherit somebody else's data. The email
// is kept (and refreshed at each sign-in) because the allowlist is by email,
// and it pins the address to that account: a different Google account
// signing in with it is refused, not given an account of its own (`pinOf`).
//
// Sessions are stored as the SHA-256 of the cookie's token, never the token:
// reading sessions.json (a backup, a stray `cat`) does not sign anybody in.
// Expiry slides — 30 days from the last request — but the file is rewritten at
// most once an hour per session, not on every request.

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const SESSION_TTL_MS = 30 * 24 * 3600_000
/** How stale a session's expiry may get before a request slides it again. */
export const SLIDE_AFTER_MS = 3600_000

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')

/** A token is 32 random bytes, base64url — 43 characters. Anything else in a
 *  cookie is not one of ours, and is not worth hashing. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/

let writeCounter = 0
/**
 * scripts/lib.mjs has a writeJsonAtomic too, but it creates files with the
 * default mode; these two hold who has an account and live sessions, so they
 * are created 600 from the first byte rather than chmod-ed after a rename
 * that briefly exposed them.
 */
export async function writePrivateJson(p, data) {
  await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 })
  const tmp = `${p}.tmp.${process.pid}.${++writeCounter}.${crypto.randomBytes(3).toString('hex')}`
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    await fs.rename(tmp, p)
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw e
  }
}

async function readJson(p, fallback) {
  try { return JSON.parse(await fs.readFile(p, 'utf8')) } catch (e) {
    if (e.code === 'ENOENT') return fallback
    throw new Error(`${p} is not readable JSON (${e.message}) — fix or remove it; the gate will not guess`)
  }
}

/**
 * Open (or start) the registry and session store under `home`.
 * @param {string} home the gate home
 * @param {{clock?: () => number}} [opts]
 */
export async function openStore(home, { clock = Date.now } = {}) {
  const usersFile = path.join(home, 'users.json')
  const sessionsFile = path.join(home, 'sessions.json')

  /** @type {Map<string, {id: string, email: string, createdAt: string}>} */
  const users = new Map(Object.entries(await readJson(usersFile, {})))
  /** @type {Map<string, {sub: string, expiresAt: number, slidAt?: number}>} */
  const sessions = new Map()
  const now0 = clock()
  for (const [hash, s] of Object.entries(await readJson(sessionsFile, {}))) {
    // Expired ones are dropped on load, so the file does not grow forever
    // with sessions nobody came back to.
    if (s && typeof s.sub === 'string' && Number(s.expiresAt) > now0) sessions.set(hash, { sub: s.sub, expiresAt: Number(s.expiresAt) })
  }

  let queue = Promise.resolve()
  const enqueue = (fn) => {
    const run = queue.then(fn)
    queue = run.catch(() => {}) // one failed write must not wedge the next
    return run
  }
  const saveUsers = () => enqueue(() => writePrivateJson(usersFile, Object.fromEntries(users)))
  const saveSessions = () => enqueue(() => writePrivateJson(sessionsFile, Object.fromEntries(
    [...sessions].map(([h, s]) => [h, { sub: s.sub, expiresAt: s.expiresAt }]),
  )))

  const ids = () => new Set([...users.values()].map((u) => u.id))
  // Short, random, filesystem-safe: it names users/<id>/ and logs/<id>.log.
  // Not derived from the email (that would put an address in every path and
  // log name) nor the sub (an identifier Google also hands to other apps).
  const newId = () => {
    const taken = ids()
    for (;;) {
      const id = crypto.randomBytes(6).toString('hex')
      if (!taken.has(id)) return id
    }
  }

  /**
   * The account `email` is pinned to: the first Google account that signed
   * in with it (the earliest record holding that address). Access follows
   * the email but an account follows the `sub`, so without the pin a second
   * Google account presenting an allowlisted address — a recycled address, a
   * non-Gmail one Google verified twice, the owner's address under any other
   * account — would get an account of its own (the owner's: full owner
   * access). The owner moves or resets a pin by editing users.json with the
   * gate stopped (README, "Sharing it"). Null when nobody has it yet.
   * @returns {{sub: string, user: {id: string, email: string, createdAt: string}} | null}
   */
  function pinOf(email) {
    let pin = null
    for (const [sub, user] of users) {
      if (user.email !== email) continue
      if (!pin || String(user.createdAt ?? '') < String(pin.user.createdAt ?? '')) pin = { sub, user }
    }
    return pin
  }

  return {
    usersFile,
    sessionsFile,

    userBySub: (sub) => users.get(sub) ?? null,

    /** The account with registry id `id` (a backend's key), with its sub, or null. */
    userById(id) {
      for (const [sub, u] of users) if (u.id === id) return { sub, user: u }
      return null
    },

    /** Whether the account of `sub` is the one its email is pinned to — false
     *  for a second account made with the same address before there was a
     *  pin (its sessions no longer count). */
    holdsEmail(sub) {
      const user = users.get(sub)
      return !!user && pinOf(user.email)?.sub === sub
    },

    /** Every account, as `{ sub, user }`. */
    allUsers: () => [...users].map(([sub, user]) => ({ sub, user })),

    /** Whether a cookie token still names a live session — without sliding
     *  it or writing anything (the gate re-checks open connections with it). */
    sessionAlive(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return false
      const s = sessions.get(sha256(token))
      return !!s && s.expiresAt > clock()
    },

    /**
     * The account for a verified Google identity, created on first sign-in.
     * Returns `{ user, created }` — or `{ taken: { id } }`, writing nothing,
     * when `email` is pinned to another Google account (see `pinOf`).
     */
    async upsertUser({ sub, email }) {
      const pin = pinOf(email)
      if (pin && pin.sub !== sub) return { taken: { id: pin.user.id } }
      const existing = users.get(sub)
      if (existing) {
        if (existing.email !== email) {
          existing.email = email
          await saveUsers()
        }
        return { user: existing, created: false }
      }
      const user = { id: newId(), email, createdAt: new Date(clock()).toISOString() }
      users.set(sub, user)
      await saveUsers()
      return { user, created: true }
    },

    /** A new session for `sub`; returns the cookie token (never stored). */
    async createSession(sub) {
      const token = crypto.randomBytes(32).toString('base64url')
      const now = clock()
      sessions.set(sha256(token), { sub, expiresAt: now + SESSION_TTL_MS, slidAt: now })
      await saveSessions()
      return token
    },

    /**
     * The live session a cookie token names, or null. An expired one is
     * removed on sight. Returns `{ hash, sub, expiresAt, slid }` where `slid`
     * says this call pushed the expiry out (so the caller re-issues the
     * cookie with a fresh Max-Age).
     */
    async touchSession(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null
      const hash = sha256(token)
      const s = sessions.get(hash)
      if (!s) return null
      const now = clock()
      if (s.expiresAt <= now) {
        sessions.delete(hash)
        await saveSessions()
        return null
      }
      let slid = false
      // slidAt is memory-only: after a restart the first request slides once.
      if (s.slidAt === undefined || now - s.slidAt >= SLIDE_AFTER_MS) {
        s.expiresAt = now + SESSION_TTL_MS
        s.slidAt = now
        slid = true
        await saveSessions()
      }
      return { hash, sub: s.sub, expiresAt: s.expiresAt, slid }
    },

    /** Sign out the session a cookie token names. True if there was one. */
    async endSession(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return false
      const had = sessions.delete(sha256(token))
      if (had) await saveSessions()
      return had
    },

    /** Sign out every session of one account (removed from the allowlist). */
    async endSessionsFor(sub) {
      let n = 0
      for (const [h, s] of sessions) if (s.sub === sub) { sessions.delete(h); n++ }
      if (n) await saveSessions()
      return n
    },

    /** Drop expired sessions; run now and then so the file stays small. */
    async prune() {
      const now = clock()
      let n = 0
      for (const [h, s] of sessions) if (s.expiresAt <= now) { sessions.delete(h); n++ }
      if (n) await saveSessions()
      return n
    },

    /** Settle every queued write (tests, and a clean shutdown). */
    flush: () => queue,

    /** Test-only view of the session table. */
    _sessions: sessions,
  }
}
