// gate.json: who may sign in, from where, and with how many paid AI runs a
// day. Edited by hand (docs/PRD-accounts.md, "Gate data home"), so the shape
// is checked strictly and every complaint names the field and what it should
// look like — a typo here is the owner locking themself out, or letting
// somebody in.
//
// The file is re-read whenever it changes on disk (checked at most every
// RELOAD_EVERY_MS), so removing a person from `users` locks them out on their
// very next request without a restart — and `onChange` tells the gate at
// once, so it can also close what that person already has open and restart
// any backend whose settings moved (app.mjs, `reconcile`). The gate polls
// `get()` every second too, so none of that waits for somebody's request.
//
// A reload that fails validation keeps the last good config and logs why:
// the gate refusing every request because of a stray comma would be worse,
// and the owner sees the error in the gate's own output.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Where the gate keeps its data. TRAIL_GATE_HOME, else ~/.trail-train. */
export function gateHome(env = process.env) {
  const raw = (env.TRAIL_GATE_HOME ?? '').trim()
  if (raw) {
    if (!path.isAbsolute(raw)) throw new Error(`TRAIL_GATE_HOME="${raw}" must be an absolute path`)
    return path.resolve(raw)
  }
  return path.join(os.homedir(), '.trail-train')
}

export const DEFAULTS = Object.freeze({
  port: 38100,
  ownerPort: 38110,
  defaultDailyAgentRuns: 10,
})

/** The services Connect knows (connect.mjs PROVIDERS; a test keeps the two in step). */
export const CONNECT_SERVICES = ['strava', 'oura', 'google']

/** What the error message shows when gate.json is missing entirely. */
export const EXAMPLE = {
  googleClientId: '….apps.googleusercontent.com',
  owner: 'you@gmail.com',
  origins: ['http://localhost:38100'],
  defaultDailyAgentRuns: 10,
  users: [{ email: 'friend@gmail.com', dailyAgentRuns: 10 }],
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
// Google's web client ids all end like this; anything else is a pasted
// secret, a project id or a project number, and sign-in would fail later
// with a much less helpful "audience mismatch".
const CLIENT_ID = /^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/

/** Emails are compared case-folded: Google's are case-insensitive, and an
 *  owner typing "Friend@Gmail.com" into the allowlist means the same person. */
export const normEmail = (s) => String(s).trim().toLowerCase()

const isCount = (n) => Number.isInteger(n) && n >= 0
const isPort = (n) => Number.isInteger(n) && n > 0 && n < 65536

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
/** A host name that only ever reaches the machine the browser runs on. */
const isLoopbackHost = (h) => LOOPBACK_HOSTS.has(h) || /^127\./.test(h) || h.endsWith('.localhost')

/**
 * Validate and normalize a parsed gate.json. Throws one Error listing every
 * problem found (not just the first), so a hand edit takes one round trip.
 * @returns {{googleClientId: string, owner: string, origins: string[],
 *   defaultDailyAgentRuns: number, users: {email: string, dailyAgentRuns: number|null}[],
 *   port: number, ownerPort: number}}
 */
export function validateConfig(raw) {
  const problems = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('gate.json must be a JSON object')
  }
  const known = new Set(['googleClientId', 'owner', 'origins', 'connectOrigin', 'defaultDailyAgentRuns', 'users', 'port', 'ownerPort'])
  for (const k of Object.keys(raw)) {
    if (!known.has(k)) problems.push(`unknown field "${k}" (known: ${[...known].join(', ')})`)
  }

  const googleClientId = typeof raw.googleClientId === 'string' ? raw.googleClientId.trim() : ''
  if (!CLIENT_ID.test(googleClientId)) {
    problems.push('"googleClientId" must be the Web client id from Google Cloud, ending in .apps.googleusercontent.com')
  }

  const owner = typeof raw.owner === 'string' ? normEmail(raw.owner) : ''
  if (!EMAIL.test(owner)) problems.push('"owner" must be the owner\'s Google email address')

  const origins = []
  if (!Array.isArray(raw.origins) || raw.origins.length === 0) {
    problems.push('"origins" must be a non-empty list of the URLs people open the app at, e.g. ["http://localhost:38100"]')
  } else {
    for (const o of raw.origins) {
      let u
      try { u = new URL(String(o)) } catch { u = null }
      if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
        problems.push(`origin "${o}" is not an http(s) origin like https://my-mac.my-tailnet.ts.net`)
        continue
      }
      // A path or trailing slash in the file must not make two spellings of
      // one origin disagree with the browser's bare scheme://host[:port].
      if (!origins.includes(u.origin)) origins.push(u.origin)
    }
  }

  // Where a provider sends the browser back after Connect (connectOriginFor
  // below): one of `origins`, for every provider, or per provider. Never a
  // loopback or plain-http one: a provider sends EVERY Connect there, so a
  // friend's would land on their own machine's localhost and never finish
  // (and whatever listens there gets the code). Left out, the defaults below
  // already keep the owner's localhost Connects where they are.
  const connectOrigins = Object.fromEntries(CONNECT_SERVICES.map((s) => [s, null]))
  const asOrigin = (v, label) => {
    let u
    try { u = new URL(String(v)) } catch { u = null }
    if (!u || !origins.includes(u.origin)) {
      problems.push(`${label} must be one of "origins" (${origins.join(', ')}), not "${v}"`)
    } else if (u.protocol !== 'https:' || isLoopbackHost(u.hostname)) {
      problems.push(`${label} must be an https origin everyone can reach (your tailnet URL), not "${v}": every Connect is sent back there, so a loopback or plain-http one breaks Connect for anyone not at this Mac — leave it out to keep localhost Connects on localhost`)
    } else return u.origin
    return null
  }
  if (typeof raw.connectOrigin === 'string') {
    const o = asOrigin(raw.connectOrigin, '"connectOrigin"')
    for (const s of CONNECT_SERVICES) connectOrigins[s] = o
  } else if (raw.connectOrigin && typeof raw.connectOrigin === 'object' && !Array.isArray(raw.connectOrigin)) {
    for (const [k, v] of Object.entries(raw.connectOrigin)) {
      if (!CONNECT_SERVICES.includes(k)) problems.push(`"connectOrigin" names "${k}", which is not one of ${CONNECT_SERVICES.join(', ')}`)
      else connectOrigins[k] = asOrigin(v, `"connectOrigin.${k}"`)
    }
  } else if (raw.connectOrigin !== undefined) {
    problems.push(`"connectOrigin" must be one of "origins", or { ${CONNECT_SERVICES.map((s) => `"${s}": …`).join(', ')} }`)
  }

  const defaultDailyAgentRuns = raw.defaultDailyAgentRuns ?? DEFAULTS.defaultDailyAgentRuns
  if (!isCount(defaultDailyAgentRuns)) problems.push('"defaultDailyAgentRuns" must be a whole number ≥ 0')

  const users = []
  if (raw.users !== undefined && !Array.isArray(raw.users)) {
    problems.push('"users" must be a list of { "email": …, "dailyAgentRuns": … }')
  } else {
    const seen = new Set()
    for (const [i, u] of (raw.users ?? []).entries()) {
      if (!u || typeof u !== 'object' || typeof u.email !== 'string' || !EMAIL.test(normEmail(u.email))) {
        problems.push(`users[${i}] needs an "email"`)
        continue
      }
      const email = normEmail(u.email)
      if (seen.has(email)) problems.push(`users[${i}]: ${email} is listed twice`)
      seen.add(email)
      const extra = Object.keys(u).filter((k) => k !== 'email' && k !== 'dailyAgentRuns')
      if (extra.length) problems.push(`users[${i}]: unknown field(s) ${extra.join(', ')}`)
      if (u.dailyAgentRuns !== undefined && !isCount(u.dailyAgentRuns)) {
        problems.push(`users[${i}].dailyAgentRuns must be a whole number ≥ 0`)
      }
      users.push({ email, dailyAgentRuns: u.dailyAgentRuns ?? null })
    }
  }

  const port = raw.port ?? DEFAULTS.port
  if (!isPort(port)) problems.push('"port" must be a TCP port number')
  const ownerPort = raw.ownerPort ?? DEFAULTS.ownerPort
  if (!isPort(ownerPort)) problems.push('"ownerPort" must be a TCP port number')
  if (isPort(port) && port === ownerPort) problems.push('"port" and "ownerPort" must differ')

  if (problems.length) throw new Error(`gate.json has ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`)
  return { googleClientId, owner, origins, connectOrigins, defaultDailyAgentRuns, users, port, ownerPort }
}


/**
 * The origin whose /__gate/connect/<svc>/callback a provider is sent back
 * to — the one redirect URI the owner registers with it, whichever origin
 * the person pressed Connect on (connect.mjs carries them back there).
 *
 *   1. gate.json's `connectOrigin`, for every service ("https://…") or per
 *      service ({ "google": "https://…" }) — always one of `origins`;
 *   2. else, for a provider that takes a loopback callback without it being
 *      registered (Strava: `loopbackOk`), the origin in use when that is a
 *      loopback one — the owner at the Mac stays where they are;
 *   3. else the first https origin in `origins` (the tailnet one: what a
 *      friend can reach, and what the README has the owner register);
 *   4. else, with no https origin at all, the origin in use.
 */
export function connectOriginFor(config, svc, inUse, { loopbackOk = false } = {}) {
  const set = config.connectOrigins?.[svc]
  if (set) return set
  if (loopbackOk && inUse && LOOPBACK_HOSTS.has(new URL(inUse).hostname)) return inUse
  return config.origins.find((o) => o.startsWith('https:')) ?? inUse
}

/**
 * What a verified email may do here, or null when it is not on the list.
 * `dailyAgentRuns` is null for the owner — uncapped, as the PRD decides.
 */
export function accessFor(config, email) {
  const e = normEmail(email ?? '')
  if (!e) return null
  if (e === config.owner) return { email: e, owner: true, dailyAgentRuns: null }
  const listed = config.users.find((u) => u.email === e)
  if (!listed) return null
  return { email: e, owner: false, dailyAgentRuns: listed.dailyAgentRuns ?? config.defaultDailyAgentRuns }
}

/** The configured origin a request's Host header belongs to, or null. Hosts
 *  are matched exactly (host[:port] as the origin spells it), which is the
 *  DNS-rebinding defense: a page on evil.example that resolves to 127.0.0.1
 *  still sends `Host: evil.example`. */
export function originForHost(config, host) {
  if (typeof host !== 'string' || !host) return null
  const h = host.trim().toLowerCase()
  return config.origins.find((o) => new URL(o).host === h) ?? null
}

const RELOAD_EVERY_MS = 500

/**
 * A gate.json that follows edits. `get()` is synchronous and cheap — a stat
 * at most every half second — because it runs on every request.
 * @param {string} file absolute path to gate.json
 * @param {{log?: (msg: string) => void, clock?: () => number}} [opts]
 */
export function watchConfig(file, { log = (m) => console.error(m), clock = Date.now } = {}) {
  let current = readConfigFile(file) // throws: no config, no gate
  // mtime alone can miss an edit (two writes inside the clock's resolution);
  // size and inode catch most of those, and the inode changes on every
  // editor's save-by-rename.
  const stamp = (st) => `${st.mtimeMs}|${st.size}|${st.ino}`
  let loaded = stamp(fs.statSync(file))
  let checkedAt = clock()
  let lastBad = null
  /** @type {Set<(prev: any, next: any) => void>} */
  const listeners = new Set()

  return {
    file,
    /** Call `fn(prev, next)` after every reload that took. Returns an unsubscribe. */
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    get() {
      const now = clock()
      if (now - checkedAt < RELOAD_EVERY_MS) return current
      checkedAt = now
      let st
      try { st = fs.statSync(file) } catch (e) {
        if (lastBad !== 'missing') log(`[gate] ${file} is gone (${e.code}); keeping the last good config`)
        lastBad = 'missing'
        return current
      }
      const seen = stamp(st)
      if (seen === loaded) return current
      const prev = current
      try {
        current = readConfigFile(file)
        loaded = seen
        lastBad = null
        log(`[gate] reloaded ${file}`)
      } catch (e) {
        // Logged once per bad edit, not once per request.
        if (lastBad !== seen) log(`[gate] ${e.message}\n[gate] keeping the last good config until the file is fixed`)
        lastBad = seen
        return current
      }
      for (const fn of listeners) {
        try { fn(prev, current) } catch (e) { log(`[gate] after reloading ${file}: ${e.stack ?? e.message}`) }
      }
      return current
    },
  }
}

/** Read and validate one gate.json, with a message that says what to write
 *  when the file is not there at all. */
export function readConfigFile(file) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e.code === 'ENOENT') {
      throw new Error(
        `no gate config at ${file}.\nCreate it (mode 600 is plenty) with your Google web client id, your own email as "owner",\n` +
        `the origins people open the app at, and the friends you invite:\n\n${JSON.stringify(EXAMPLE, null, 2)}\n`,
      )
    }
    throw e
  }
  let raw
  try { raw = JSON.parse(text) } catch (e) { throw new Error(`gate.json is not valid JSON: ${e.message}`) }
  return validateConfig(raw)
}
