import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { parseEnv } from 'node:util'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { GOAL_PHASES, PHYSIOLOGY_FIELDS } from './src/contracts'
import { agentSpawn, ASK_OWNER, friendWatchIgnored, isFriendBackend, parseCacheDir, parseGated, parsePort } from './backend-env.ts'
import { FRIEND_UPLOADS_MAX_BYTES, friendUploadDir, ownerPathLabels, parseRootQuota, pathScrubber, removeUpload, rootQuotaRefusal, scrubResponse, sweepUploads, uploadsBytes } from './backend-env.ts'

// Every request-time `import(path.join(projectRoot, 'scripts/*.mjs'))` below
// goes through Node's ESM loader cache, which is per-process: the first
// request after the dev server starts loads and caches the module, and every
// later request — even one made after you've saved a change to that
// scripts/*.mjs file — keeps running the cached copy for the rest of that
// `vite` process's life. There is no cache-busting query string on any of
// these imports (PR #23 review round 1, finding 5). Restart the dev server
// after editing anything under scripts/ or the "fix" you're testing may just
// be the old code running again.

// Cross-site request guard for the state-changing dev endpoints. These
// middlewares spawn subprocesses (the `claude` CLI, the sync scripts) and
// write files, with no auth — fine for a localhost tool, EXCEPT that a
// browser will happily send a cross-origin "simple" POST (Content-Type
// text/plain needs no preflight) from any page the user has open, so a
// hostile tab could blind-fire /api/chat or /api/refresh at us. The Trail Train
// launcher sharpens this: a fixed, README-published port that is up all day.
// So reject any request whose Origin is not this same loopback server. A
// missing Origin is allowed — that is a non-browser caller (curl, an internal
// call), which is not the CSRF threat model (a local process needs no CSRF).
// The Host is also pinned to loopback as cheap defense against DNS-rebinding.
// The repo root the dev API reads and writes under: config/, races/ and
// web/public/*.json, plus every scripts/*.mjs this file imports at request
// time. Normally the parent of web/ — the checkout this config lives in.
//
// TRAIL_PROJECT_ROOT overrides it with an absolute path. That is what lets
// the Playwright suite (web/tests/) run the REAL app against a throwaway temp
// root of synthetic fixtures: without it a UI test would read — and the save
// and acknowledge flows would WRITE — the developer's own gitignored
// snapshots and race folders. The scripts honour the same variable through
// scripts/lib.mjs `projectRoot()`, so a request that reaches one of them
// lands in the same place this file does.
//
// A relative or empty value is ignored (it would resolve against whatever cwd
// vite happened to start in), with a warning so a typo cannot masquerade as a
// test quietly passing against the real repo.
function resolveProjectRoot(): string {
  const raw = (process.env.TRAIL_PROJECT_ROOT ?? '').trim()
  if (raw) {
    if (path.isAbsolute(raw)) {
      const resolved = path.resolve(raw)
      // The only signal a developer gets that the dev server is NOT serving
      // the checkout it lives in — e.g. a stale export left over from
      // debugging a failing Playwright run in the same shell. Silent
      // otherwise: this is a one-line startup fact, not a warning, and it
      // only fires when the override is actually in effect (a malformed
      // value already gets its own console.warn above).
      console.log(`[dev-api] TRAIL_PROJECT_ROOT is set — serving ${resolved}`)
      return resolved
    }
    console.warn(`[dev-api] ignoring TRAIL_PROJECT_ROOT="${raw}" — it must be an absolute path`)
  }
  return path.resolve(__dirname, '..')
}
const PROJECT_ROOT = resolveProjectRoot()

// TRAIL_PORT and TRAIL_GATED, set by the accounts gate (docs/PRD-accounts.md)
// for each person's backend; unset, the port is 38100 and the app is ungated
// exactly as before. Parsed in backend-env.ts, where they are unit-tested.
const PORT = (() => {
  const { port, warning } = parsePort(process.env.TRAIL_PORT)
  if (warning) console.warn(warning)
  return port
})()
const GATED = parseGated(process.env.TRAIL_GATED)
// A friend's backend: behind the gate and NOT the owner's (backend-env.ts
// isFriendBackend — TRAIL_SECRETS_HOME is set). Everything below that
// narrows what a backend serves, spawns or reads keys off this one flag; the
// owner's backend and the ungated app are untouched by it.
const FRIEND = isFriendBackend(process.env)
// TRAIL_VITE_CACHE_DIR: the gate gives each friend's backend its own Vite
// dependency cache, so two dev servers never re-optimize one directory at
// once. Unset, Vite's default (web/node_modules/.vite) as always.
const VITE_CACHE_DIR = (() => {
  const { dir, warning } = parseCacheDir(process.env.TRAIL_VITE_CACHE_DIR)
  if (warning) console.warn(warning)
  return dir
})()

/* What a friend's backend may serve as static files and modules.
 *
 * Every backend's Vite root is the checkout's web/ (gate/supervisor.mjs
 * starts them there), and on a friend's backend publicDir moves to the
 * friend's root. The checkout's own web/public — the OWNER's snapshots:
 * strava.json, oura.json, coach.json, crew-base.json, … — is then an
 * ordinary folder under the root, which Vite would serve at /public/… and
 * through /@fs/. So a friend's backend gets an allowlist instead of Vite's
 * default (the whole workspace): the two HTML entries, the app source, the
 * dependencies and its own dep cache. The friend's own snapshots still serve
 * at /strava.json etc. — the public dir is served outside these checks.
 *
 * The deny list keeps Vite's defaults and names the owner's data on top, so
 * it holds even if the allowlist ever widens. friendStaticGuard() below is a
 * third, independent layer in front of Vite. Owner and ungated: Vite's
 * defaults, exactly as before. */
const CHECKOUT = path.resolve(__dirname, '..')
const realOrSelf = (p: string): string => {
  try { return fs.realpathSync(p) } catch { return p }
}
/** Owner data in the checkout no friend may be served. */
const OWNER_DATA = [
  path.join(__dirname, 'public'),
  path.join(CHECKOUT, 'config'),
  path.join(CHECKOUT, 'races'),
  path.join(CHECKOUT, '.trail'),
]
const FRIEND_FS = {
  strict: true,
  allow: [
    path.join(__dirname, 'index.html'),
    path.join(__dirname, 'crew.html'),
    realOrSelf(path.join(__dirname, 'src')),
    realOrSelf(path.join(__dirname, 'node_modules')),
    ...(VITE_CACHE_DIR ? [VITE_CACHE_DIR] : []),
  ],
  deny: [
    // Vite 8's defaults (setting deny replaces them)
    '.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**',
    ...OWNER_DATA.flatMap((d) => [d, `${d}/**`]),
    path.join(CHECKOUT, '.env*'),
  ],
}

/** True when `p` is `dir` or inside it, both taken as plain absolute paths. */
const isInside = (p: string, dir: string): boolean => p === dir || p.startsWith(dir + path.sep)

/* Vite decides what it may serve from the path a request NAMES, then sends
   whatever that path leads to: a symlink inside an allowed folder (a
   friend's dep cache, their public dir) would hand over its target, the
   owner's data included. On a friend's backend the guard below therefore
   decides on the REAL path — every symlink followed — of the file a request
   would get, against the same allow and deny lists. */

/** `p` with every symlink resolved. A path that does not exist (yet) keeps
    its missing tail on its deepest existing ancestor's real path, so a
    folder Vite makes later (the dep cache) still compares equal to what
    lands in it. A path that resolved in full is remembered. */
const realPaths = new Map<string, string>()
function realPathOf(p: string): string {
  const known = realPaths.get(p)
  if (known) return known
  const tail: string[] = []
  for (let cur = p; ;) {
    try {
      const real = path.join(fs.realpathSync(cur), ...tail)
      if (!tail.length) realPaths.set(p, real)
      return real
    } catch { /* not there (yet): try its parent */ }
    const parent = path.dirname(cur)
    if (parent === cur) return p
    tail.unshift(path.basename(cur))
    cur = parent
  }
}
/** The real path of the regular file `p` leads to, or null (nothing there,
    a folder, a dangling or looping link). */
function realFile(p: string): string | null {
  try {
    const real = fs.realpathSync(p)
    return fs.statSync(real).isFile() ? real : null
  } catch { return null }
}
/** Vite's default deny list (FRIEND_FS.deny's first line), for a real path. */
const deniedName = (p: string): boolean =>
  /^\.env/.test(path.basename(p)) || /\.(crt|pem|key|p12|pfx|cer|der)$/i.test(p) ||
  ['.npmrc', '.yarnrc.yml'].includes(path.basename(p)) || p.split(path.sep).includes('.git')
/** Where a friend's own static files are served from: `publicDir` below,
    which spells the same path out (scripts/project-root.test.mjs pins it). */
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'web', 'public')

/**
 * May a friend be sent what `clean` (a decoded, normalized request path)
 * leads to? Decided on real paths: the file it names — under `/@fs/`, or
 * under the Vite root — must really be inside FRIEND_FS's allow list and
 * outside the owner's data; a file in the friend's public dir must really be
 * in it. A path that names no file (a route, a virtual module) is Vite's
 * to answer.
 */
function friendMayServe(clean: string, fsPath: string): boolean {
  const owner = OWNER_DATA.map(realPathOf)
  const named = realFile(fsPath)
  if (named && (deniedName(named) || owner.some((d) => isInside(named, d)) || !FRIEND_FS.allow.map(realPathOf).some((d) => isInside(named, d)))) return false
  if (!clean.startsWith('/@fs/')) {
    const pub = realFile(path.join(PUBLIC_DIR, clean))
    if (pub && (deniedName(pub) || owner.some((d) => isInside(pub, d)) || !isInside(pub, realPathOf(PUBLIC_DIR)))) return false
  }
  return true
}

/* TRAIL_BACKEND_TOKEN — set by the gate, a fresh random value per backend
   spawn (gate/supervisor.mjs). The gate sends it as x-trail-backend-token on
   every request and WebSocket upgrade it proxies (and drops a client's copy),
   so with it set this backend answers nobody but the gate: anything else on
   the machine that finds the port, or a backend left over from an earlier
   spawn, gets 403 — a 4xx, which the gate's health probe never counts as
   ready.

   The check sits on the HTTP server's own emit, not in a middleware: Vite
   installs some middlewares (CORS preflights among them) before any
   plugin's, and its HMR WebSocket listens on 'upgrade' directly. Wrapping
   emit puts the check in front of every request and every upgrade,
   whatever registered first. Compared in constant time (SHA-256 of both
   sides, then timingSafeEqual). Unset or blank: nothing is installed. */
const BACKEND_TOKEN = (process.env.TRAIL_BACKEND_TOKEN ?? '').trim()
const BACKEND_TOKEN_HEADER = 'x-trail-backend-token'
const sha256 = (s: string): Buffer => crypto.createHash('sha256').update(s).digest()
function fromGate(req: IncomingMessage): boolean {
  const got = req.headers[BACKEND_TOKEN_HEADER]
  return typeof got === 'string' && crypto.timingSafeEqual(sha256(got), sha256(BACKEND_TOKEN))
}
function backendToken(): Plugin {
  return {
    name: 'trail-train-backend-token',
    apply: 'serve',
    configureServer(server) {
      if (!BACKEND_TOKEN) return
      const refuse = (res: ServerResponse) => {
        res.statusCode = 403
        res.setHeader('content-type', 'text/plain')
        res.end('forbidden')
      }
      const httpServer = server.httpServer
      if (!httpServer) {
        // (middleware mode — not how any backend runs; the best place left)
        server.middlewares.use((req, res, next) => { if (fromGate(req)) next(); else refuse(res) })
        return
      }
      const emit = httpServer.emit as (this: unknown, event: string | symbol, ...args: unknown[]) => boolean
      httpServer.emit = function (this: typeof httpServer, event: string | symbol, ...args: unknown[]): boolean {
        if (event === 'request' && !fromGate(args[0] as IncomingMessage)) {
          refuse(args[1] as ServerResponse)
          return true
        }
        if (event === 'upgrade' && !fromGate(args[0] as IncomingMessage)) {
          ;(args[1] as Duplex).end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          return true
        }
        return emit.call(this, event, ...args)
      } as typeof httpServer.emit
    },
  }
}

/* First middleware on a friend's backend, ahead of everything Vite adds: a
   request whose path names the owner's data — however it is spelled — is a
   404 before Vite resolves it, and so is a path with a `..` segment (no page
   of the app asks for one; through the root's `web/src` symlink, `src/..` is
   the checkout's web/, not the friend's). Also removes Vite's
   /__open-in-editor route, and keeps the owner's absolute paths out of what
   a friend is answered. Not registered at all for the owner. */
function friendStaticGuard(): Plugin {
  return {
    name: 'trail-train-friend-static-guard',
    apply: 'serve',
    configureServer(server) {
      if (!FRIEND) return
      const owner = OWNER_DATA.flatMap((d) => [d, realOrSelf(d)])
      /* The owner's absolute paths, replaced in everything that reports
         something: the API, the generated data files and any error page
         (Vite's 403 lists its whole allowlist). Not in modules, whose
         /@fs/ imports are how the page loads. */
      const scrub = pathScrubber(ownerPathLabels(PROJECT_ROOT, CHECKOUT))
      server.middlewares.use((req, res, next) => {
        scrubResponse(req, res, scrub)
        const notFound = () => { res.statusCode = 404; res.end('not found') }
        let p: string
        try { p = decodeURIComponent((req.url ?? '/').split(/[?#]/)[0]) } catch { notFound(); return }
        if (/(^|[/\\])\.\.([/\\]|$)/.test(p) || p.includes('\\') || p.includes('\0')) { notFound(); return }
        const clean = path.posix.normalize(p)
        // (the route itself is removed below; this keeps its plain spelling a 404)
        if (clean === '/__open-in-editor' || clean.startsWith('/__open-in-editor/')) { notFound(); return }
        const fsPath = clean.startsWith('/@fs/') ? clean.slice('/@fs'.length) : path.join(__dirname, clean)
        if (owner.some((d) => isInside(fsPath, d)) || /^\.env/.test(path.basename(fsPath))) { notFound(); return }
        // …and where it really leads, symlinks followed (friendMayServe).
        if (!friendMayServe(clean, fsPath)) { notFound(); return }
        next()
      })
      /* Vite's own /__open-in-editor opens whatever file its query names, in
         an editor on the owner's Mac. Matching URLs cannot close it: connect
         matches the mount case-insensitively, takes a `.` suffix and reads
         absolute-form targets. So the route is removed — in the post hook,
         which runs after Vite has added it. Not finding it means Vite
         changed how it mounts it: refuse to start rather than serve it. */
      return () => {
        const stack = server.middlewares.stack
        let removed = 0
        for (let i = stack.length - 1; i >= 0; i--) {
          if (stack[i].route.toLowerCase() === '/__open-in-editor') { stack.splice(i, 1); removed++ }
        }
        if (!removed) throw new Error('[dev-api] friend backend: could not find /__open-in-editor to remove')
      }
    },
  }
}

/* window.__TRAIL_GATED__ — set in the served page when this backend runs
   behind the gate (TRAIL_GATED=1), so the app knows before its first fetch
   that it must not print terminal instructions. Nothing at all otherwise,
   and never in a build. */
function gatedFlag(): Plugin {
  return {
    name: 'trail-train-gated-flag',
    apply: 'serve',
    transformIndexHtml() {
      if (!GATED) return
      return [{ tag: 'script', children: 'window.__TRAIL_GATED__=true', injectTo: 'head-prepend' }]
    },
  }
}

/* A snapshot the dashboard fetches (/strava.json, /oura.json, /coach.json,
   /state.json, …) that has not been written yet is a 404. Without this, Vite's
   SPA fallback answered it with index.html and a 200, and every loader
   reached "not synced yet" through a JSON parse error instead of a status —
   which is all a new person's backend ever answers before their first sync.
   Only top-level *.json, and only what nothing else answered: registered
   last, after the routes that serve /course.json, /crew-base.json and
   /nutrition.json from the race folder. A file that is there is left to
   Vite's static serving, as before. */
function missingSnapshot404(): Plugin {
  return {
    name: 'trail-train-missing-snapshot-404',
    apply: 'serve',
    configureServer(server) {
      const publicDir = server.config.publicDir
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') { next(); return }
        const p = (req.url ?? '/').split(/[?#]/)[0]
        if (!/^\/[^/\\]+\.json$/i.test(p)) { next(); return }
        let name: string
        try { name = decodeURIComponent(p.slice(1)) } catch { next(); return }
        if (!publicDir || /[/\\\0]/.test(name) || fs.existsSync(path.join(publicDir, name))) { next(); return }
        res.statusCode = 404
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: `${name} has not been written yet` }))
      })
    },
  }
}

/* Where /api/race-intake/upload saves, and the only places a request may
   name a file for the server to copy (raceCreateApi, raceRefreshApi,
   raceIntakeApi). The owner's: os.tmpdir() as always, plus /tmp and the
   repo. A friend's: <root>/.trail/uploads only — every backend runs as the
   owner's macOS user with one shared tmp dir, which also holds the owner's
   and other people's files. */
function uploadDir(projectRoot: string): string {
  if (!FRIEND) return os.tmpdir()
  const dir = friendUploadDir(projectRoot)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}
/** A predicate: is `p` (realpath'd) a file this backend may read for an
    upload? A missing file and a forbidden one both answer false, so the
    caller's single error says nothing about what exists where. */
function uploadReadable(projectRoot: string): (p: string) => boolean {
  const roots = (FRIEND
    ? [uploadDir(projectRoot)]
    : [os.tmpdir(), '/tmp', '/private/tmp', projectRoot]
  ).map(realOrSelf)
  return (p: string): boolean => {
    let real: string
    try { real = fs.realpathSync(p) } catch { return false }
    return roots.some((root) => real === root || real.startsWith(root + path.sep))
  }
}

/* A friend's upload paths are relative to their root (the absolute one is
   under the owner's home); the owner's are absolute, as always. */
const resolveUpload = (projectRoot: string, p: string): string => (FRIEND ? path.resolve(projectRoot, p) : p)
/** A friend's upload is deleted once the request that used it is over,
    however it ended: the intake has its own copy by then. The owner's stay
    in os.tmpdir(), which the OS cleans. */
function discardUploads(projectRoot: string, paths: readonly string[]): void {
  if (!FRIEND) return
  for (const p of paths) removeUpload(uploadDir(projectRoot), p)
}
/** What a friend is told about a path that is not (or no longer) an upload. */
const USED_UPLOAD = FRIEND ? ' — an upload is deleted once it has been used; add the file again' : ''

/* A friend's root has a size limit (TRAIL_ROOT_QUOTA_MB, backend-env.ts
   rootQuotaRefusal). Every route that adds files asks here first, and has
   answered 507 when this says true. `incoming` is what the request is known
   to be about to write. Rewrites of what is already there (settings, a race
   edit, archiving, accepting a refresh) are not asked: they must keep
   working when the root is full. */
if (FRIEND) {
  const { warning } = parseRootQuota(process.env.TRAIL_ROOT_QUOTA_MB)
  if (warning) console.warn(warning)
}
function overQuota(res: ServerResponse, incoming = 0): boolean {
  const error = rootQuotaRefusal(PROJECT_ROOT, incoming)
  if (!error) return false
  res.statusCode = 507
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ error }))
  return true
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

// Race-day mode (`#/race-day`) is read on a phone, which means the dev
// server has to be reachable off loopback — `npx vite --host`. That alone
// would not be enough: the guard above pins BOTH the Origin and the Host to
// loopback, so every state-changing endpoint would 403 from the LAN.
//
// TRAIL_ALLOWED_ORIGINS widens it, and only it: a comma-separated list of
// EXACT origins ("http://192.168.1.42:38100"), read from the environment of
// the process that launched the server. Deliberately an env var rather than
// a file — the allowance then lives exactly as long as the command that also
// passed --host, instead of sitting in a config file weeks after the race.
// There is no wildcard: `*` is not a parseable origin, so it is dropped like
// any other malformed entry and the guard stays closed.
function parseAllowedOrigins(raw: string | undefined): string[] {
  const out: string[] = []
  for (const part of (raw ?? '').split(',')) {
    const spec = part.trim()
    if (!spec) continue
    try {
      const u = new URL(spec)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme')
      // normalized to the origin: a trailing slash or a path in the config
      // must not make two spellings of the same host fail to match the
      // Origin header, which is always bare scheme://host:port
      out.push(u.origin)
    } catch {
      console.warn(`[dev-api] allowed origins: ignoring "${spec}" — not an http(s) origin (expected e.g. http://192.168.1.42:38100)`)
    }
  }
  return out
}
// TRAIL_TAILNET_ORIGINS is the standing counterpart, for `tailscale serve`
// (README, "On your tailnet"): the same exact-origin list, e.g.
// "https://my-mac.my-tailnet.ts.net:38100". Unlike the race-day allowance it
// may live in the repo-root .env.local (gitignored): the server stays on
// loopback with Tailscale as the one way in, the arrangement is meant to
// outlast any one command, and Trail Train.app starts the server without a shell
// that could carry the variable. The real environment wins over the file.
function tailnetOrigins(): string | undefined {
  const fromEnv = process.env.TRAIL_TAILNET_ORIGINS
  if (fromEnv?.trim()) return fromEnv
  try {
    const text = fs.readFileSync(path.resolve(__dirname, '..', '.env.local'), 'utf8')
    return parseEnv(text).TRAIL_TAILNET_ORIGINS
  } catch {
    return undefined // no file: nothing configured
  }
}
const ALLOWED_ORIGINS = new Set([
  ...parseAllowedOrigins(process.env.TRAIL_ALLOWED_ORIGINS),
  ...parseAllowedOrigins(tailnetOrigins()),
])
// The Host header carries no scheme and the guard already strips the port,
// so the host check needs the hostnames on their own.
const ALLOWED_HOSTS = new Set([...ALLOWED_ORIGINS].map((o) => new URL(o).hostname))
if (ALLOWED_ORIGINS.size > 0) {
  console.log(`[dev-api] extra allowed origins: ${[...ALLOWED_ORIGINS].join(', ')}`)
}

function crossSiteBlocked(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = req.headers.origin
  if (origin) {
    let ok: boolean
    try {
      const u = new URL(origin)
      ok = LOOPBACK_HOSTS.has(u.hostname) || ALLOWED_ORIGINS.has(u.origin)
    } catch { ok = false }
    if (!ok) {
      res.statusCode = 403
      res.end('cross-origin request refused')
      return true
    }
  }
  const host = (req.headers.host ?? '').replace(/:\d+$/, '')
  if (host && !LOOPBACK_HOSTS.has(host) && !ALLOWED_HOSTS.has(host)) {
    res.statusCode = 403
    res.end('non-loopback host refused')
    return true
  }
  return false
}

// Every race slug becomes a filesystem path segment under races/<slug>/, so
// the kebab shape IS the traversal guard: no dots, no separators, nothing to
// escape the folder. This is the one check that has to run on every slug a
// client supplies, wherever it arrives from — a URL segment (raceResultApi)
// or a JSON body field (raceBuildApi, racePlanApi, raceIntakeApi, the
// /api/race-intake/refresh leg of raceRefreshApi) — before that string
// touches raceDir/loadResult/archiveRace/buildRace/planRace/runIntake or a
// path.join. PR #23 review round 1, finding 1: raceResultApi shipped without
// this because it rolled its own ad hoc slug capture instead of sharing one
// helper with its siblings. Decodes first, so a slug arriving pre-encoded
// (`..%2f..`) is judged on what it decodes to, not on the encoded literal;
// malformed percent-encoding fails closed. Returns the decoded, validated
// slug, or null — callers still choose the response: 400 for a request that
// was clearly meant to name a slug (raceResultApi, the body-slug endpoints),
// or next() for a route that plainly belongs to a different plugin (raceEditApi
// and the /api/races/:slug/refresh review mount in raceRefreshApi instead
// fold this same shape check directly into their own route-matching regex,
// so a non-kebab segment never matches their route at all).
const KEBAB_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
function parseSlugParam(raw: string): string | null {
  let slug: string
  try {
    slug = decodeURIComponent(raw)
  } catch {
    return null
  }
  return KEBAB_SLUG_RE.test(slug) ? slug : null
}

// PR #23 review round 1 finding 4, round 2 findings 2 and 3 (scripts report)
// / high finding (web report): raceBuildApi, racePlanApi, raceIntakeApi and
// raceRefreshApi each spawn a paid `claude -p` turn (plan/intake/refresh) or
// run a long CPU pass (build); raceEditApi (PUT and POST .../status) and the
// archive route in raceResultApi are quick, no-agent writes but touch the
// exact same file. ALL of them write races/<slug>/race.json (some also
// block.json) at the end, and every one of them is a candidate for "two
// concurrent tabs/requests silently clobber each other's write" — the
// archive-during-build case is the sharpest version: buildRace snapshots
// race.json once at the start and writes that whole (by-then-stale) copy
// back at the end, so a build finishing after a concurrent archive completes
// SILENTLY REVERTS the archive's status flip with no error to either caller.
//
// One Set for the dev server's lifetime, holding two KINDS of key:
//
//   "slug:<slug>"   — build, plan, refresh, archive, edit (PUT and
//                     POST .../status), and (once its slug is known) intake
//                     ALL write races/<slug>/race.json independently, so
//                     they must be mutually exclusive with EACH OTHER, not
//                     just with a second call to the same endpoint. Round 1
//                     keyed each endpoint separately ("build:<slug>" vs
//                     "plan:<slug>"), which let a build and a plan for the
//                     same slug run at once and silently clobber each
//                     other's write — this single shared key is the fix.
//   "intake:<url>"  — a brand-new intake has no slug yet, so it locks on the
//                     site_url instead, NORMALIZED (see normalizeUrlForLock)
//                     so a trivial variant of the same URL — scheme,
//                     "www.", a trailing slash, a query string or fragment —
//                     still collides on the same key rather than silently
//                     bypassing the lock.
//
// A request for a key already in the Set gets 409 instead of starting a
// second run, and every acquirer releases its key in `finally`, including on
// a thrown error or a client disconnect. The lock alone is not sufficient for
// build/plan, though: see buildRace's own re-read-before-write guard
// (scripts/race-build.mjs) for the other half of the archive-during-build fix
// — a slow build started BEFORE a fast archive/edit is still in flight when
// the archive completes, still holds no lock on it (it acquired first), and
// must not blindly overwrite whatever the archive/edit wrote meanwhile.
const inFlightSlugs = new Set<string>()
// Which operation currently holds each "slug:<slug>" key — the key alone no
// longer says whether a build, a plan or a refresh is running, and the 409
// should name it.
const slugLockOwner = new Map<string, string>()
const SLUG_OP_LABEL: Record<string, string> = {
  build: 'a build',
  plan: 'a plan run',
  refresh: 'a refresh',
  intake: 'an intake',
  archive: 'an archive',
  edit: 'a save',
  'refresh-review': 'a refresh accept/reject',
  activate: 'an activation',
  'crew-export': 'a crew export',
}

// The sentinel "slug" POST /api/race/activate locks under (PR #23 review
// round 1, resilience findings 1 & 2). It is deliberately NOT a real slug:
// config/active-race.json is a single file shared across every race, not
// one per folder, so two activations for DIFFERENT slugs still write the
// same file and must still serialize — a per-slug lock (acquireSlugLock's
// usual key) would let them race each other exactly like before.
const ACTIVATE_LOCK_KEY = '__active-race-pointer__'

// Same reasoning as ACTIVATE_LOCK_KEY, for PUT /api/settings (PR #24 review
// round 3): config/state.json, config/profile.json and config/goals.json are
// each single shared files, not per-race, so two concurrent PUTs (settings
// dialog open in two tabs, or a double-submit) must serialize on ONE key
// regardless of what sections either body touches — a per-section lock would
// let a preferences-only PUT and a physiology-only PUT race each other's
// read-modify-write on state.json exactly like before.
const SETTINGS_LOCK_KEY = '__settings__'

function slugLockKey(slug: string): string {
  return `slug:${slug}`
}

/** Acquire the shared per-slug lock for `op` ('build' | 'plan' | 'refresh' |
    'intake' | 'archive' | 'edit'). Returns false — without touching
    anything — when another operation already holds it. */
function acquireSlugLock(slug: string, op: string): boolean {
  const key = slugLockKey(slug)
  if (inFlightSlugs.has(key)) return false
  inFlightSlugs.add(key)
  slugLockOwner.set(key, op)
  return true
}

function releaseSlugLock(slug: string): void {
  const key = slugLockKey(slug)
  inFlightSlugs.delete(key)
  slugLockOwner.delete(key)
}

/** What to call whatever currently holds (or, right after a failed acquire,
    held) the slug lock, for a 409 message. */
function slugLockLabel(slug: string, fallbackOp: string): string {
  return SLUG_OP_LABEL[slugLockOwner.get(slugLockKey(slug)) ?? fallbackOp] ?? 'an operation'
}

// Normalize a site_url for the intake lock key: lowercase, strip the scheme,
// a leading "www.", a trailing slash, and any query/fragment — so
// "https://Race.example.com/2027/" and "http://race.example.com/2027?utm=x"
// collide on the same key instead of two intakes for the same event racing
// each other under a raw-string lock neither ever trips.
function normalizeUrlForLock(url: string): string {
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const pathname = u.pathname.replace(/\/+$/, '')
    return `${host}${pathname}`.toLowerCase()
  } catch {
    return url.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '').split(/[?#]/)[0]
  }
}

// Dev-only middleware: POST /api/refresh runs the three sync scripts in
// sequence and streams progress lines back as Server-Sent Events.
// The dashboard's resync button hits this endpoint.
function refreshApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  return {
    name: 'trail-train-refresh-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/refresh', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end('POST required')
          return
        }
        if (crossSiteBlocked(req, res)) return
        // every sync step writes into the root
        if (overQuota(res)) return
        // Optional JSON body: { units: "imperial" | "metric" } — forwarded to
        // the coach step so the readout speaks the dashboard's unit system.
        const bodyChunks: Buffer[] = []
        for await (const c of req) bodyChunks.push(c as Buffer)
        let units = 'metric'
        try {
          const parsed = JSON.parse(Buffer.concat(bodyChunks).toString('utf8') || '{}')
          if (parsed.units === 'imperial') units = 'imperial'
        } catch {
          console.warn('[refresh] unparseable request body — defaulting to metric units')
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        const send = (event: string, data: unknown) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }

        const steps = [
          { id: 'strava',  label: 'syncing strava',        script: 'scripts/sync-strava.mjs',     args: [] },
          { id: 'streams', label: 'syncing climb streams', script: 'scripts/sync-streams.mjs',    args: [] },
          { id: 'oura',    label: 'syncing oura',          script: 'scripts/sync-oura.mjs',       args: [] },
          { id: 'gcal',    label: 'syncing calendar',      script: 'scripts/sync-google-cal.mjs', args: [] },
          { id: 'coach',   label: 'running coach',         script: 'scripts/coach.mjs',           args: [] },
        ] as const

        /* TRAIL_FAKE_SYNC — a test seam alongside TRAIL_FAKE_AGENT (see the
           chat handler's own copy of that comment below), set unconditionally
           by web/tests/launch.mjs for every server the Playwright suite
           starts. Round 5 confirm, finding 3's fix report: a test that clicks
           the real "resync" button reaches this loop and spawns the real
           sync-strava.mjs/sync-streams.mjs/sync-oura.mjs/sync-google-cal.mjs
           against real machine-level credentials
           (~/.config/strava-mcp/config.json and friends) — TRAIL_FAKE_AGENT
           only ever covered the coach step's OWN inner spawn (coach.mjs calls
           agent-run.mjs, which reads it directly), never these four. With the
           var set, the four sync steps below become a no-op that still emits
           the same 'step'/start and 'step'/done SSE events (so the resync
           button's UI states — pending → running → done — are unchanged and
           still exercised) instead of touching the network at all. `coach`
           is deliberately excluded: it keeps running for real, staying safe
           via its own TRAIL_FAKE_AGENT check inside agent-run.mjs, exactly as
           it already did before this seam existed. */
        const FAKE_SYNC = (process.env.TRAIL_FAKE_SYNC || '').trim() === '1'
        const FAKE_SYNC_STEPS = new Set(['strava', 'streams', 'oura', 'gcal'])

        let aborted = false
        req.on('close', () => { aborted = true })

        const runStep = (s: typeof steps[number]) =>
          new Promise<{ ok: boolean; code: number | null; stderr: string }>((resolve) => {
            send('step', { id: s.id, status: 'start', label: s.label })

            if (FAKE_SYNC && FAKE_SYNC_STEPS.has(s.id)) {
              const line = '[refresh] TRAIL_FAKE_SYNC — sync steps skipped'
              console.log(line)
              send('log', { id: s.id, line })
              send('step', { id: s.id, status: 'done', code: 0 })
              resolve({ ok: true, code: 0, stderr: '' })
              return
            }

            // The script's REAL path: in a friend's root, scripts/ is a symlink
            // into the checkout, and a script started by its symlinked path
            // used to skip its own main() (scripts/lib.mjs isMainModule).
            let script: string
            try { script = fs.realpathSync(path.join(projectRoot, s.script)) } catch (e) {
              send('log', { id: s.id, line: `spawn error: ${(e as Error).message}`, stream: 'err' })
              send('step', { id: s.id, status: 'error', code: null })
              resolve({ ok: false, code: null, stderr: (e as Error).message })
              return
            }
            const proc = spawn('node', [script, ...s.args], {
              cwd: projectRoot,
              env: { ...process.env, TRAIL_UNITS: units },
            })
            let stderrBuf = ''
            // Every step prints as it works ("• fetching …", "✓ wrote …"). One
            // that exits 0 having printed nothing did nothing, and is a
            // failure, not a ✓ — that is how a skipped main() looked.
            let saidAnything = false
            proc.stdout.on('data', (d) => {
              for (const line of d.toString().split('\n')) {
                if (line.trim()) { saidAnything = true; send('log', { id: s.id, line: line.trim() }) }
              }
            })
            proc.stderr.on('data', (d) => {
              const t = d.toString()
              stderrBuf += t
              for (const line of t.split('\n')) {
                if (line.trim()) { saidAnything = true; send('log', { id: s.id, line: line.trim(), stream: 'err' }) }
              }
            })
            proc.on('close', (code) => {
              const silent = code === 0 && !saidAnything
              if (silent) {
                const line = `${s.script} exited without doing anything — treating the step as failed`
                console.error(`[refresh] ${line}`)
                send('log', { id: s.id, line, stream: 'err' })
              }
              const ok = code === 0 && !silent
              send('step', { id: s.id, status: ok ? 'done' : 'error', code })
              resolve({ ok, code, stderr: silent ? 'exited without doing anything' : stderrBuf })
            })
            proc.on('error', (err) => {
              send('log', { id: s.id, line: `spawn error: ${err.message}`, stream: 'err' })
              resolve({ ok: false, code: null, stderr: err.message })
            })
          })

        try {
          for (const s of steps) {
            if (aborted) break
            const r = await runStep(s)
            if (!r.ok && s.id !== 'oura' && s.id !== 'gcal' && s.id !== 'streams') {
              // strava and coach are required; oura, gcal and streams are optional
              // (might be unconfigured / rate-limited — streams resumes next sync)
              send('done', { ok: false, failed_at: s.id })
              res.end()
              return
            }
          }
          send('done', { ok: true, at: new Date().toISOString() })
        } catch (e) {
          send('done', { ok: false, error: String((e as Error)?.message || e) })
        }
        res.end()
      })
    },
  }
}

/* Known headless-CLI failures ("sign in again", "wait for the limit to
   reset") are classified in scripts/agent-run.mjs, shared with the resync
   coach and the race intake so all three say the same thing about the same
   failure. vite.config.ts cannot statically import from scripts/ (ESM JS
   outside the TS project), so it is loaded per request like the other script
   imports here. */
type FailureHint = (text: string) => string | null
// A friend has no terminal on the owner's Mac (same rule as agent-run.mjs authFix).
const AUTH_FIX = FRIEND
  ? `${ASK_OWNER} to sign Claude Code in again, then retry here.`
  : 'open a terminal, run `claude`, type `/login` and finish the browser sign-in, then retry here.'
async function loadFailureHint(projectRoot: string): Promise<FailureHint> {
  try {
    const m = await import(path.join(projectRoot, 'scripts/agent-run.mjs')) as { failureHint: FailureHint }
    return m.failureHint
  } catch (e) {
    // Losing the classifier degrades the MESSAGE, not the answer — but it
    // would silently turn "your sign-in expired" back into "exited 1", so say
    // so in the server log rather than swallowing it.
    console.error(`[chat] scripts/agent-run.mjs failed to load — CLI failures will be reported unclassified: ${(e as Error).message}`)
    return () => null
  }
}

/* TRAIL_AGENT_DAILY_CAP (docs/PRD-accounts.md): chat spawns `claude` itself
   rather than through runClaudeJson, so it counts its runs through the same
   claimAgentRun in scripts/agent-run.mjs — one counter for the readout, the
   race agents and chat. Unlike the classifier above, losing this module must
   not degrade quietly: with a cap set, a run that cannot be counted is
   refused rather than spent. */
type ClaimAgentRun = (root: string) => Promise<unknown>
async function loadClaimAgentRun(projectRoot: string): Promise<ClaimAgentRun> {
  try {
    const m = await import(path.join(projectRoot, 'scripts/agent-run.mjs')) as { claimAgentRun: ClaimAgentRun }
    return m.claimAgentRun
  } catch (e) {
    const why = (e as Error).message
    console.error(`[chat] scripts/agent-run.mjs failed to load — the daily AI allowance cannot be counted: ${why}`)
    return async () => {
      if ((process.env.TRAIL_AGENT_DAILY_CAP ?? '').trim()) {
        throw new Error(`could not check today's AI allowance — scripts/agent-run.mjs failed to load: ${why}`)
      }
    }
  }
}

/* The coach's system prompt and the model it runs on live in
   scripts/coach-prompt.mjs, shared with the resync readout (scripts/coach.mjs)
   so the two cannot describe the athlete's race differently or spawn different
   models — they used to be two hand-synced copies. Same request-time import as
   facts.mjs above: vite.config.ts is in the TS project, scripts/ is plain ESM
   JS outside it. No fallback on purpose — a chat turn with no system prompt is
   not a degraded answer, it is a different agent, so the request fails loudly. */
type CoachPrompt = {
  COACH_MODEL: string
  RACE_STATE_WARN_TOKENS: number
  chatSystemPrompt: (
    facts: unknown,
    profile: Record<string, unknown>,
    opts: {
      factsPath: string
      coachPath: string
      units?: 'imperial' | 'metric'
      hasPacing?: boolean
      root?: string
      raceState?: Record<string, unknown> | null
    },
  ) => string
  /* Validates and normalizes the client's race_state. Server-side because the
     size cap and the shape are a trust boundary: the dashboard is the only
     intended caller, but /api/chat is a local HTTP endpoint. */
  parseRaceState: (raw: unknown) => { state: Record<string, unknown> | null; error?: undefined } | { error: string; state?: undefined }
  raceStateBlock: (state: Record<string, unknown> | null) => string
  estimateTokens: (text: string) => number
}
function loadCoachPrompt(projectRoot: string): Promise<CoachPrompt> {
  return import(path.join(projectRoot, 'scripts/coach-prompt.mjs')) as Promise<CoachPrompt>
}

/* Turn budget for the headless coach.
   Measured against a two-large-snapshot question (sleep trend + weekend
   calendar) on 2026-08-23: 11 turns / 134 s to a complete answer. The old
   ceiling of 6 could not even finish paging the files, so every such question
   died as `error_max_turns` with a null result. Read truncates at 2000 lines
   and oura.json alone is ~5k, so one snapshot can cost 3 turns.
   The timeout has to move with the ceiling — at 180 s that same successful run
   used 74% of the watchdog, so raising turns alone just trades one failure
   message for the other. Headroom over the measurement is deliberate: question
   complexity varies and the retry below is a fallback, not a plan. */
const CHAT_MAX_TURNS = 16
const CHAT_TIMEOUT_MS = 300_000
/* One retry when the budget is what failed. The agent is told to answer from
   what it already read, so a blown budget degrades to a partial answer instead
   of an error the athlete can do nothing with. Only ever once. */
const MAX_TURNS_SUBTYPE = 'error_max_turns'
/* A no-tools answer is one model turn, but it still has to be generated —
   measured no-tool replies land around 20-30 s. Below this much remaining
   budget the retry would be killed mid-sentence, so we skip it and report the
   failure honestly instead of promising an answer we cannot deliver. */
const RETRY_MIN_RUNWAY_MS = 60_000
const RETRY_NUDGE = '\n\nIMPORTANT: a previous attempt at this exact question ran out of tool calls before answering. Do NOT open any files this time. Answer now, directly, from what you already know, and say plainly which data you could not consult.'

/** The chat's answer before the first Strava sync (see chatApi). */
const NO_TRAINING_YET = 'The coach needs your training first: connect Strava in Settings → Connections, then resync from the top bar.'

function chatApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  // PR #24 review round 3: every sibling POST route (raceCreateApi,
  // raceSwitchApi, raceResultApi, raceEditApi, raceBuildApi, racePlanApi,
  // raceRefreshApi, crewExportApi) tracks a running total while reading the
  // body and rejects 413 past a cap; this route buffered without one. The
  // nested race_state field is already capped server-side
  // (scripts/coach-prompt.mjs, 8192 bytes), but messages[].content — the
  // chat transcript itself — was not. 1 MB is generous for even a long
  // back-and-forth (transcript + the latest turn), matching raceRefreshApi's
  // own cap, the largest among the siblings.
  const BODY_MAX_BYTES = 1024 * 1024
  return {
    name: 'trail-train-chat-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/chat', async (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end(); return }
        if (crossSiteBlocked(req, res)) return

        // Read JSON body
        const chunks: Buffer[] = []
        let total = 0
        for await (const c of req) {
          total += (c as Buffer).byteLength
          if (total > BODY_MAX_BYTES) { res.statusCode = 413; res.end('request body too large'); return }
          chunks.push(c as Buffer)
        }
        let body: { messages?: Array<{ role: string; content: string }>; units?: string; race_state?: unknown }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
        catch { res.statusCode = 400; res.end('bad json'); return }
        const messages = body.messages || []
        const chatUnits: 'imperial' | 'metric' = body.units === 'imperial' ? 'imperial' : 'metric'
        if (!messages.length) { res.statusCode = 400; res.end('no messages'); return }

        /* race_state (PRD-v2 §6) is CLIENT state — the projection, the knob
           settings and the fuel plan the athlete is looking at, which are
           recomputed in the browser on every knob drag and are never written
           to disk. So it is read from the REQUEST and never from a file: an
           on-disk fallback would answer about the active race while the
           athlete is looking at a different one, which is exactly the bug
           this block exists to avoid. Absent in generic mode.

           Validated here, before the facts digest is built and before the SSE
           stream opens, so a bad one is an ordinary 400 the fetch can see
           rather than an error event inside a 200 stream. */
        let coachPrompt: CoachPrompt
        try { coachPrompt = await loadCoachPrompt(projectRoot) }
        catch (e) { res.statusCode = 500; res.end(`coach prompt error: ${(e as Error).message}`); return }
        const parsedState = coachPrompt.parseRaceState(body.race_state)
        if (parsedState.error !== undefined) {
          res.statusCode = 400
          res.end(parsedState.error)
          return
        }
        const raceState = parsedState.state

        // Compute facts → write to temp file the agent can Read. The digest is
        // kept in memory too: the system prompt is built from the same object
        // (race paragraph, goals, history), not re-derived from the file.
        let factsPath = ''
        let facts: { pacing?: unknown }
        let noTraining = ''
        try {
          facts = await import(path.join(projectRoot, 'scripts/facts.mjs'))
            .then((m: { loadFactsFromRoot: (root: string) => Promise<{ pacing: unknown }>; NO_TRAINING_SNAPSHOT: string }) => {
              noTraining = m.NO_TRAINING_SNAPSHOT
              return m.loadFactsFromRoot(projectRoot)
            })
          // os.tmpdir() for the owner; under the root for a friend, whose run
          // may read nothing outside it (scripts/lib.mjs scratchDir)
          const { scratchDir } = await import(path.join(projectRoot, 'scripts/lib.mjs')) as { scratchDir: (root: string) => Promise<string> }
          factsPath = path.join(await scratchDir(projectRoot), `trail-chat-${Date.now()}.json`)
          fs.writeFileSync(factsPath, JSON.stringify(facts, null, 2))
        } catch (e) {
          // Nothing synced yet (a new person, before their first resync): not
          // a failure, and nothing for the coach to read. Said in a sentence
          // the chat shows as its answer, no run spent — and no terminal
          // command, which a person behind the gate cannot type.
          if (noTraining && (e as { code?: unknown }).code === noTraining) {
            res.statusCode = 409
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ code: 'no_training', error: NO_TRAINING_YET }))
            return
          }
          res.statusCode = 500
          res.end(`facts error: ${(e as Error).message}`)
          return
        }
        const coachPath = path.join(projectRoot, 'web', 'public', 'coach.json')
        // loaded before the spawn so the close handlers below can classify
        // synchronously
        const failureHint = await loadFailureHint(projectRoot)
        const claimAgentRun = await loadClaimAgentRun(projectRoot)

        // SSE start
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        const send = (event: string, data: unknown) => {
          if (res.writableEnded) return
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }

        // Build prompt from history. Last message is the latest user turn;
        // prior messages become a transcript so the agent sees the thread.
        const last = messages[messages.length - 1]
        const prior = messages.slice(0, -1)
        const transcript = prior.length
          ? `Conversation so far:\n\n${prior.map(m => `[${m.role.toUpperCase()}]\n${m.content}`).join('\n\n')}\n\n---\n\n`
          : ''
        // local date (en-CA → YYYY-MM-DD), matching the expiry semantics —
        // a UTC date is tomorrow from ~17:00 MT and skews the agent's
        // reasoning about which temporary constraints are still in force
        const prompt = `${transcript}[USER]\n${last.content}\n\n[ASSISTANT]\nRespond to the latest user message. Today is ${new Date().toLocaleDateString('en-CA')}.`

        const profile = await import(path.join(projectRoot, 'scripts/facts.mjs'))
          .then((m: { loadProfile: (root: string) => Promise<Record<string, unknown>> }) => m.loadProfile(projectRoot))
          .catch((e) => {
            console.warn(`[chat] profile load failed, using empty profile: ${(e as Error).message}`)
            return {}
          })
        const sysPrompt = coachPrompt.chatSystemPrompt(facts, profile, {
          factsPath,
          coachPath,
          units: chatUnits,
          hasPacing: Boolean(facts.pacing),
          root: projectRoot,
          raceState,
        })

        /* What the race-state block actually costs, against the same budget
           CHAT_MAX_TURNS is drawn from. It is the only part of the system
           prompt that grows with the athlete's plan, and unlike a file the
           agent chooses to read it is re-sent on EVERY turn of the thread —
           so it is measured (chars/4) rather than assumed, and a block that
           has outgrown its share is a warning in the server log before it is
           a mystery `error_max_turns`. */
        const stateTokens = coachPrompt.estimateTokens(coachPrompt.raceStateBlock(raceState))
        const promptTokens = coachPrompt.estimateTokens(sysPrompt) + coachPrompt.estimateTokens(prompt)
        if (stateTokens > coachPrompt.RACE_STATE_WARN_TOKENS) {
          console.warn(`[chat] race_state block is ~${stateTokens} tokens, over the ~${coachPrompt.RACE_STATE_WARN_TOKENS}-token guideline — it is resent every turn and eats into the ${CHAT_MAX_TURNS}-turn budget`)
        }
        console.log(`[chat] prompt ~${promptTokens} tokens (race_state ~${stateTokens}); budget ${CHAT_MAX_TURNS} turns / ${CHAT_TIMEOUT_MS / 1000}s`)
        // (no path for a friend: theirs sits under the owner's home)
        send('start', { ...(FRIEND ? {} : { facts_path: factsPath }), race_state_tokens: stateTokens })

        let stdout = ''
        let stderrLast = ''
        // `proc` is reassigned by the max-turns retry below, so kills and the
        // watchdog must target whichever attempt is currently running.
        let proc: ReturnType<typeof spawn> | undefined
        let retried = false
        // start of the whole exchange, not of the current attempt — the
        // watchdog spans both, so the retry decision measures against this
        const startedAt = Date.now()
        const hb = setInterval(() => send('heartbeat', { t: Date.now() }), 4000)

        // How this backend spawns the CLI — web/backend-env.ts agentSpawn, the
        // one place the friend sandbox is built (runClaudeJson uses it too):
        // the owner's chat exactly as before, a friend's confined to their root.
        const spawnSpec = (promptText: string, maxTurns: number) => agentSpawn({
          args: [
            '-p', promptText,
            '--output-format', 'json',
            '--model', coachPrompt.COACH_MODEL,
            '--max-turns', String(maxTurns),
            '--append-system-prompt', sysPrompt,
          ],
          allowedTools: ['Read'],
          cwd: projectRoot,
          root: projectRoot,
        })
        const startAttempt = (promptText: string, maxTurns: number) => {
          stdout = ''
          stderrLast = ''
          let spec: ReturnType<typeof spawnSpec>
          try { spec = spawnSpec(promptText, maxTurns) } catch (e) { onProcError(e as Error); return }
          proc = spawn('claude', spec.args, {
            cwd: spec.cwd,
            env: spec.env,
            detached: true,
            // stdin must be ignored (as in scripts/coach.mjs) — the default pipe
            // stays open forever, and the CLI stalls 3s in -p mode waiting on it,
            // then emits a "no stdin data received" warning that pollutes stderr.
            stdio: ['ignore', 'pipe', 'pipe'],
          })

          proc.stdout!.on('data', (d) => { stdout += d })
          proc.stderr!.on('data', (d) => {
            // Keep the last line that isn't a warning, so a fatal error (auth
            // expiry, bad flag) isn't masked by a later/earlier warning line.
            const lines = d.toString().split('\n').filter((l: string) => l.trim())
            const meaningful = lines.filter((l: string) => !/^\s*Warning:/i.test(l))
            stderrLast = meaningful.slice(-1)[0] || stderrLast || lines.slice(-1)[0] || ''
          })
          proc.on('error', onProcError)
          proc.on('close', onProcClose)
        }

        let cleanedUp = false
        const cleanup = () => {
          if (cleanedUp) return
          cleanedUp = true
          clearInterval(hb)
          clearTimeout(watchdog)
          try { fs.unlinkSync(factsPath) } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
              console.warn(`[chat] failed to remove ${factsPath}: ${(e as Error).message}`)
          }
        }
        // Kill the whole process group (claude spawns children); it may
        // already be dead, in which case the kill throws and that's fine.
        const killProc = () => {
          const pid = proc?.pid
          if (pid == null) return // never started, or already reaped
          try { process.kill(-pid, 'SIGKILL') } catch { /* already exited */ }
        }

        // Watchdog: a hung claude process would otherwise hold the SSE
        // stream (and the temp facts file) open forever. It covers the WHOLE
        // exchange rather than restarting per attempt, so the retry runs
        // inside the remaining budget instead of doubling the worst case.
        const watchdog = setTimeout(() => {
          console.warn(`[chat] claude timed out after ${CHAT_TIMEOUT_MS / 1000}s — killing`)
          send('error', { message: `coach timed out after ${CHAT_TIMEOUT_MS / 1000}s — try again` })
          send('done', { ok: false })
          killProc()
          cleanup()
          res.end()
        }, CHAT_TIMEOUT_MS)

        req.on('close', () => {
          killProc()
          cleanup()
        })

        // One run against TRAIL_AGENT_DAILY_CAP, claimed before every spawn —
        // the max-turns retry and the TRAIL_FAKE_AGENT reply included. False
        // means do not spawn: either today's allowance is spent (said on the
        // stream, which is then closed, like a usage limit) or the request
        // ended while the claim waited on the counter's lock.
        const claimRun = async (): Promise<boolean> => {
          try {
            await claimAgentRun(projectRoot)
          } catch (e) {
            const message = failureHint((e as Error).message) ?? (e as Error).message
            console.warn(`[chat] not spawning claude: ${message}`)
            send('error', { message })
            send('done', { ok: false })
            cleanup()
            if (!res.writableEnded) res.end()
            return false
          }
          return !cleanedUp && !res.writableEnded
        }

        function onProcError(err: Error) {
          const msg = (err as NodeJS.ErrnoException).code === 'ENOENT'
            ? (FRIEND
              ? `the coach is not available right now — ${ASK_OWNER}`
              : '`claude` CLI not found in PATH — install Claude Code (https://claude.com/claude-code) and restart the dev server')
            : `failed to start claude: ${err.message}`
          console.error(`[chat] ${msg}`)
          send('error', { message: msg })
          send('done', { ok: false })
          cleanup()
          res.end()
        }

        /* Running out of tool calls is the one failure the athlete can do
           nothing about and we can. Returns true when a retry was started, in
           which case the caller must return immediately and leave the stream
           open — the watchdog and heartbeat keep running across attempts.

           Called from BOTH close paths. The CLI reports this failure with a
           nonzero exit on the version measured here, but the pre-existing
           comment further down records that some versions exit 0 with an
           is_error wrapper instead, so gating the retry on the exit code would
           leave the whole feature inert on those builds.

           Gated on the wrapper's own structured subtype — never on message
           text, which is the athlete's coaching prose (the PR #17 trap). */
        function maybeRetryMaxTurns(isError: boolean | null, subtype: string): boolean {
          if (retried || isError !== true || subtype !== MAX_TURNS_SUBTYPE) return false
          // The watchdog covers the whole exchange rather than restarting per
          // attempt, so a first attempt that burns most of the budget can leave
          // the retry no room to finish. Promising "answering from what was
          // read" and then killing it mid-sentence is worse than saying plainly
          // that we ran out — so only retry when the remaining budget can
          // actually carry a no-tools answer.
          const leftMs = CHAT_TIMEOUT_MS - (Date.now() - startedAt)
          if (leftMs < RETRY_MIN_RUNWAY_MS) {
            console.warn(`[chat] hit the turn limit but only ${Math.round(leftMs / 1000)}s left — not retrying`)
            return false
          }
          retried = true
          // the retry is a second paid run, claimed like the first
          void claimRun().then((ok) => {
            if (!ok) return
            console.warn('[chat] hit the turn limit — retrying once, no-tools')
            send('notice', { message: 'took too long gathering data — answering from what was read' })
            startAttempt(prompt + RETRY_NUDGE, 3)
          })
          return true
        }

        async function onProcClose(code: number | null) {
          if (res.writableEnded) { cleanup(); return }
          // cleanup() clears the watchdog, so it must NOT run before the
          // awaits below — a stalled fs op would otherwise hold the SSE
          // stream open forever with no timeout. finish() runs it last.
          const finish = () => { cleanup(); if (!res.writableEnded) res.end() }
          if (code !== 0) {
            // The CLI often exits nonzero with an empty stderr and the real
            // message inside the stdout JSON wrapper's `result` — surface
            // whichever detail exists instead of a bare "claude exited 1:".
            let resultText = ''
            let wrapperSubtype = ''
            // null = stdout wasn't a wrapper (unparseable, array, or no
            // boolean is_error field) — only an explicit is_error:false
            // counts as a confirmed valid reply
            let wrapperIsError: boolean | null = null
            try {
              const w = JSON.parse(stdout)
              if (w && typeof w === 'object' && !Array.isArray(w)) {
                if (typeof w.is_error === 'boolean') wrapperIsError = w.is_error
                if (typeof w.result === 'string') resultText = w.result.trim()
                if (typeof w.subtype === 'string') wrapperSubtype = w.subtype
              }
            } catch { /* stdout wasn't the JSON wrapper */ }
            console.error(`[chat] claude exited ${code}\nstderr: ${stderrLast.slice(0, 800)}\nstdout: ${stdout.slice(0, 800)}`)
            if (maybeRetryMaxTurns(wrapperIsError, wrapperSubtype)) return
            // A confirmed NON-error wrapper holds coaching prose, not an
            // error message — keep it away from the classifier ("overloaded",
            // "hit your … limit" are normal coach vocabulary) and out of the
            // surfaced detail. A confirmed error wrapper's result outranks
            // stderr noise; its subtype outranks the raw wrapper JSON.
            const hint = failureHint(wrapperIsError === false ? stderrLast : `${stderrLast}\n${stdout}`)
            const stderrTrim = stderrLast.trim()
            const detail = wrapperIsError === true
              ? (resultText || wrapperSubtype || stderrTrim)
              : wrapperIsError === false
                ? stderrTrim
                : (stderrTrim || stdout.trim())
            send('error', {
              message: hint
                // the raw subtype is CLI vocabulary, not something to hand a
                // reader — say what happened and what actually helps. `retried`
                // distinguishes "tried twice and still ran out" from "ran out
                // with too little time left to try again", which are different
                // situations and would be a lie to describe identically.
                ?? (wrapperSubtype === MAX_TURNS_SUBTYPE
                  ? (retried
                    ? 'The coach ran out of tool calls before it could answer, twice. Try a narrower question, or one that leans on the readout rather than the raw snapshots.'
                    : 'The coach ran out of tool calls before it could answer, with too little time left to try again. Try a narrower question, or one that leans on the readout rather than the raw snapshots.')
                  : detail
                    ? `claude exited ${code}: ${detail.slice(0, 800)}`
                    : wrapperIsError === false
                      ? `claude exited ${code} after producing a normal reply (likely a teardown error) — try again.`
                      : `claude exited ${code} with no error output — this is most often an expired sign-in: ${AUTH_FIX}`),
            })
            send('done', { ok: false })
            finish()
            return
          }
          try {
            const wrapper = JSON.parse(stdout)
            const text = (wrapper && typeof wrapper === 'object' && wrapper.result)
              ? wrapper.result : stdout
            // Some CLI versions exit 0 with is_error + the real message
            // (auth expiry, usage limit, …) in result — render those as an
            // error bubble, not as a coach reply. `result` can be empty on
            // some error subtypes; fall back to the subtype, never the raw
            // wrapper JSON.
            if (wrapper?.is_error) {
              // same max-turns retry as the nonzero-exit path — this branch
              // exists precisely because some CLI versions exit 0 on failure
              if (maybeRetryMaxTurns(true, typeof wrapper.subtype === 'string' ? wrapper.subtype : '')) return
              const errText = typeof wrapper.result === 'string' ? wrapper.result.trim() : ''
              const hint = failureHint(errText || stdout)
              console.error(`[chat] claude reported is_error: ${(errText || stdout).slice(0, 800)}`)
              send('error', { message: hint ?? `coach failed: ${errText.slice(0, 800) || (typeof wrapper.subtype === 'string' ? wrapper.subtype : '') || 'no detail from claude'}` })
              send('done', { ok: false })
              finish()
              return
            }
            // The agent may end its reply with one or more <<<CONTEXT_SAVE
            // ...>>> blocks (see chatSystemPrompt in scripts/coach-prompt.mjs)
            // — the only persistence path
            // chat has, since the CLI runs with Read-only tools. Only
            // TRAILING blocks count: they're peeled off the end one at a
            // time, so a sentinel the agent merely QUOTED mid-reply (e.g.
            // explaining the format in a code fence) is neither saved nor
            // stripped. Peeled blocks never reach localStorage, so replayed
            // transcripts can't re-trigger saves. Failures (malformed JSON,
            // all items rejected, write error) surface via meta.
            let display = String(text).trim()
            const pendingItems: unknown[] = []
            const pendingSections: unknown[] = []
            const saveErrors: string[] = []
            // peel from the LAST marker each pass — a leftmost regex match
            // would span two adjacent blocks (lazy or not) and fail to parse
            const SAVE_START = '<<<CONTEXT_SAVE'
            const SAVE_END = 'CONTEXT_SAVE>>>'
            const TRAILING_SAVE_RE = /^<<<CONTEXT_SAVE\s*([\s\S]*?)\s*CONTEXT_SAVE>>>\s*$/
            for (;;) {
              const i = display.lastIndexOf(SAVE_START)
              if (i < 0) break
              const m = display.slice(i).match(TRAILING_SAVE_RE)
              if (!m) break // not a clean trailing block (e.g. quoted mid-reply) — leave it visible
              try {
                const parsed = JSON.parse(m[1])
                const items = parsed?.items
                const sects = parsed?.section_appends
                if (Array.isArray(items)) pendingItems.unshift(...items)
                else if (items !== undefined) saveErrors.push('items was not an array')
                if (Array.isArray(sects)) pendingSections.unshift(...sects)
                else if (sects !== undefined) saveErrors.push('section_appends was not an array')
                if (items === undefined && sects === undefined) saveErrors.push('save block had neither items nor section_appends')
              } catch (e) {
                saveErrors.push(`malformed save block: ${(e as Error).message}`)
              }
              display = display.slice(0, i).trim()
            }
            // a marker INSIDE a saved text makes the parse fail mid-block and
            // can leave the unclosed head of the outer block visible — strip
            // any trailing start-marker with no end-marker after it (a quoted
            // COMPLETE example still has its end marker, so it survives)
            {
              const j = display.lastIndexOf(SAVE_START)
              if (j >= 0 && !display.slice(j).includes(SAVE_END)) {
                display = display.slice(0, j).trim()
                saveErrors.push('stripped an unclosed save block from the reply')
              }
            }
            let savedContext: { text: string; expires: string }[] = []
            let savedSections: { section: string; text: string }[] = []
            if (pendingItems.length > 0 || pendingSections.length > 0) {
              try {
                const stateMod = await import(path.join(projectRoot, 'scripts/state.mjs')) as {
                  loadState: (root: string) => Promise<{ preferences?: Record<string, unknown> }>
                  saveState: (root: string, s: unknown) => Promise<unknown>
                  appendContextItems: (s: unknown, i: unknown) => {
                    state: unknown
                    added: { text: string; expires: string }[]
                    dropped: unknown[]
                  }
                  appendSectionText: (s: unknown, a: unknown) => {
                    state: unknown
                    added: { section: string; text: string }[]
                    dropped: { reason?: string }[]
                  }
                }
                const fresh = await stateMod.loadState(projectRoot)
                const itemsRes = stateMod.appendContextItems(fresh, pendingItems)
                const sectsRes = stateMod.appendSectionText(itemsRes.state, pendingSections)
                if (itemsRes.added.length > 0 || sectsRes.added.length > 0) {
                  await stateMod.saveState(projectRoot, sectsRes.state)
                }
                savedContext = itemsRes.added.map((a) => ({ text: a.text, expires: a.expires }))
                savedSections = sectsRes.added
                const droppedCount = itemsRes.dropped.length + sectsRes.dropped.length
                if (droppedCount > 0) {
                  const reasons = sectsRes.dropped.map((d) => d.reason).filter(Boolean).join('; ')
                  saveErrors.push(`${droppedCount} save(s) failed validation and were not stored${reasons ? ` (${reasons})` : ''}`)
                }
              } catch (e) {
                saveErrors.push(`context write failed: ${(e as Error).message}`)
              }
            }
            const saveError = saveErrors.length > 0 ? saveErrors.join(' · ') : null
            if (saveError) console.warn(`[chat] context save problem: ${saveError}`)
            send('message', {
              role: 'assistant',
              content: display,
              meta: {
                num_turns: wrapper?.num_turns ?? null,
                cost_usd: wrapper?.total_cost_usd ?? null,
                duration_ms: wrapper?.duration_ms ?? null,
                saved_context: savedContext,
                saved_sections: savedSections,
                context_save_error: saveError,
              },
            })
            send('done', { ok: true })
          } catch (e) {
            send('error', { message: `parse error: ${(e as Error).message}\n${stdout.slice(0, 240)}` })
            send('done', { ok: false })
          }
          finish()
        }

        /* TRAIL_FAKE_AGENT — the same test seam scripts/agent-run.mjs has
           (fakeAgentReply there), mirrored here because chat is the one
           agent-backed flow that does NOT go through runClaudeJson: this
           handler spawns `claude` inline so it can stream. Without the
           mirror, `TRAIL_FAKE_AGENT` covered intake, refresh and the readout
           but left a live spawn reachable from a browser test, which is both
           slow and real spend.

           Everything before this point has already run — the race_state
           validation, the facts digest, the system prompt and its token
           measurement — so what a test drives is the whole endpoint minus the
           model. The canned bytes are then handed to the SAME close handler a
           real reply goes through, wrapped the way the CLI wraps one, so the
           save-block peeling, the meta fields and the SSE event sequence are
           the product's rather than a second code path that could drift.

           Read per request and synchronously, like the seam it mirrors: a
           test that wants a different reply between turns only has to rewrite
           the file. An unreadable file is an error on the stream, never a
           quiet fall-through to a real spawn.

           The run is claimed against the daily cap first, either way, so the
           cap is testable without spend. */
        // The sandbox is built once before the run is counted: a friend's root
        // that cannot be resolved is a refusal, never a wider run.
        try { spawnSpec(prompt, CHAT_MAX_TURNS) } catch (e) {
          console.error(`[chat] not spawning claude: ${(e as Error).message}`)
          send('error', { message: FRIEND ? `the coach is not available right now — ${ASK_OWNER}` : `failed to start claude: ${(e as Error).message}` })
          send('done', { ok: false })
          cleanup()
          res.end()
          return
        }
        if (!(await claimRun())) return
        const fakeAgentFile = (process.env.TRAIL_FAKE_AGENT || '').trim()
        if (fakeAgentFile) {
          let canned: string
          try { canned = fs.readFileSync(fakeAgentFile, 'utf8').trim() }
          catch (e) {
            send('error', { message: `TRAIL_FAKE_AGENT=${fakeAgentFile} could not be read: ${(e as Error).message}` })
            send('done', { ok: false })
            cleanup()
            res.end()
            return
          }
          console.log(`[chat] TRAIL_FAKE_AGENT=${fakeAgentFile} — answering from the file, no spawn`)
          stdout = JSON.stringify({
            type: 'result', subtype: 'success', is_error: false,
            result: canned, num_turns: 0, total_cost_usd: 0, duration_ms: 0,
          })
          void onProcClose(0)
          return
        }

        startAttempt(prompt, CHAT_MAX_TURNS)
      })
    },
  }
}

// Dev-only: POST /api/calendar-sync runs the calendar sync alone — no Strava,
// no ring, no coach turn. The settings dialog calls it after a save that
// changed which calendars are read or how events are classified, so the
// change shows in seconds instead of waiting for the next full resync.
// Answers JSON: { ok: true, warnings? } | { ok: true, skipped } |
// { ok: false, error }. `warnings` names calendars that could not be read
// while the rest synced.
function calendarSyncApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  type SyncResult = { ok: boolean; error?: string; warnings?: string[] }
  // one line, short: Google's error bodies are multi-line JSON
  const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 240)
  let queue: Promise<unknown> = Promise.resolve()
  const run = () => new Promise<SyncResult>((resolve) => {
    // the real path, as in refreshApi: a symlinked one skipped main()
    const proc = spawn('node', [realOrSelf(path.join(projectRoot, 'scripts/sync-google-cal.mjs'))], { cwd: projectRoot })
    let err = ''
    let timedOut = false
    // resolve only once the process is really gone, so the next run never
    // overlaps a straggler
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL') }, 60_000)
    proc.stdout.resume()
    proc.stderr.on('data', (d) => { err += d.toString() })
    proc.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) { resolve({ ok: false, error: 'the calendar sync took longer than 60 s' }); return }
      // the script warns "✗ <calendar>: <why>" for each one it could not read
      const lines = err.split('\n').map((l) => l.trim()).filter(Boolean)
      const warnings = lines.filter((l) => l.startsWith('✗')).map((l) => oneLine(l.slice(1)))
      if (code === 0) { resolve(warnings.length ? { ok: true, warnings } : { ok: true }); return }
      const fatal = lines.filter((l) => !l.startsWith('✗')).join(' ')
      resolve({ ok: false, error: oneLine(fatal) || `exit ${code}` })
    })
    proc.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }) })
  })
  return {
    name: 'trail-train-calendar-sync-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/calendar-sync', async (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
        if (crossSiteBlocked(req, res)) return
        const json = (payload: unknown) => {
          res.statusCode = 200
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(payload))
        }
        // never synced = not connected: nothing to refresh, and not an error
        if (!fs.existsSync(path.join(projectRoot, 'web', 'public', 'google-cal.json'))) {
          json({ ok: true, skipped: 'calendar not connected' }); return
        }
        // same seam as /api/refresh: the test servers never touch real accounts
        if ((process.env.TRAIL_FAKE_SYNC || '').trim() === '1') {
          json({ ok: true, fake: true }); return
        }
        // One at a time, each call its own run: a sync already in flight read
        // profile.json BEFORE this caller's save, so joining it would report
        // success for a selection it never fetched.
        const mine = queue.then(run)
        queue = mine
        json(await mine)
      })
    },
  }
}

// Dev-only settings endpoints backing the coach settings dialog (gear icon
// in the coach rail).
//   GET /api/settings — current preferences (state.json) + calendar config
//                       (profile.json) + today's date for expiry rendering
//   PUT /api/settings — validated write of ONLY the settings-owned keys:
//     state.json:   preferences (state is re-loaded fresh before the write
//                   and nothing else is touched; context.temporary is merged
//                   by id, not replaced. A load→save TOCTOU window remains —
//                   a coach saveState landing inside it is lost — accepted
//                   for a single-user local app; scripts/coach.mjs
//                   symmetrically re-loads before its merge)
//     profile.json: childcare_markers + calendar_keywords + physiology, and
//                   calendar_ids when the dialog's calendar switches sent
//                   one (nothing else is rewritten)
//     goals.json:   the whole generic-mode goals object (PRD §5.3) — it is
//                   small, wholly settings-owned, and nothing else writes it
function settingsApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  const profilePath = path.join(projectRoot, 'config', 'profile.json')
  // Local calendar date (en-CA formats as YYYY-MM-DD) — must match the
  // local-date expiry semantics in scripts/state.mjs, not UTC, or items
  // flip "expired" hours early in the evening.
  const localToday = () => new Date().toLocaleDateString('en-CA')
  // corrupt != missing: a profile.json that EXISTS but fails to parse must
  // never be silently replaced by example-derived content on save — that
  // would turn a stray trailing comma into unrecoverable loss of the whole
  // (gitignored) profile.
  const readProfile = (): { profile: Record<string, unknown>; corrupt: boolean } => {
    try {
      return { profile: JSON.parse(fs.readFileSync(profilePath, 'utf8')), corrupt: false }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[settings] config/profile.json exists but failed to parse: ${(e as Error).message}`)
        return { profile: {}, corrupt: true }
      }
    }
    try {
      return { profile: JSON.parse(fs.readFileSync(path.join(projectRoot, 'config', 'profile.example.json'), 'utf8')), corrupt: false }
    } catch { /* no example either */ }
    return { profile: {}, corrupt: false }
  }

  // The account's calendars as the last calendar sync listed them
  // (scripts/sync-google-cal.mjs writes `calendars` into google-cal.json).
  // null = no sync has listed them yet; the dialog then says to resync.
  const readAccountCalendars = (): { id: string; name: string; primary: boolean }[] | null => {
    try {
      const snap = JSON.parse(fs.readFileSync(path.join(projectRoot, 'web', 'public', 'google-cal.json'), 'utf8'))
      if (!Array.isArray(snap.calendars)) return null
      return (snap.calendars as unknown[])
        .filter((c): c is { id: string; name?: unknown; primary?: unknown } => isPlainObject(c) && typeof c.id === 'string' && !!c.id)
        .map((c) => ({ id: c.id, name: typeof c.name === 'string' && c.name ? c.name : c.id, primary: c.primary === true }))
    } catch { return null }
  }

  const SECTION_KEYS = ['about_me', 'calendar_conventions', 'training_preferences']
  // PHYSIOLOGY_FIELDS and GOAL_PHASES come from src/contracts.ts, generated
  // from scripts/contracts.mjs: this file's tsconfig has no allowJs, so it
  // cannot import scripts/*.mjs, and these two used to be a second copy. The
  // loader (scripts/profile.mjs) normalizes reads against the same bounds
  // this validates writes against — a drift meant the dialog could save a
  // value the loader then rejected and replaced with a default. An
  // unvalidated goal phase, likewise, would reach the coach prompt verbatim.
  // [lo, hi] ceilings, generous enough for a 100-mile build
  const BAND_BOUNDS: Record<string, number> = { dist_mi: 500, vert_ft: 200000 }
  const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
  // round-trip check rejects rollover dates ("2026-02-30") that Date.parse accepts
  const isValidIsoDate = (s: unknown): s is string => {
    if (typeof s !== 'string' || !ISO_DATE_RE.test(s)) return false
    const d = new Date(`${s}T12:00:00`)
    return !Number.isNaN(d.getTime()) && d.toLocaleDateString('en-CA') === s
  }
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  // Returns {error} or the validated, normalized payload. context.sections
  // carries ONLY the keys the client sent (merged over fresh state at apply
  // time — a partial PUT must never blank a section it didn't mention).
  const validate = (body: Record<string, unknown>): {
    error?: string
    prefs?: Record<string, unknown>
    context?: {
      sections: Record<string, string>
      sectionsBaseline: Record<string, string> | null
      temporary: Record<string, unknown>[]
      knownIds: string[] | null
    }
    calendar?: { childcare_markers: string[]; calendar_keywords: Record<string, string[]>; calendar_ids?: string[] }
    physiology?: Record<string, number>
    goals?: Record<string, unknown>
  } => {
    const prefs: Record<string, unknown> = {}
    if (body.preferences !== undefined && !isPlainObject(body.preferences)) return { error: 'preferences: object required' }
    const p = (body.preferences ?? {}) as Record<string, unknown>
    for (const key of ['training_philosophy', 'weekly_rest_day']) {
      if (p[key] === undefined) continue
      if (typeof p[key] !== 'string' || (p[key] as string).length > 200) return { error: `preferences.${key}: string ≤ 200 chars required` }
      prefs[key] = p[key]
    }
    const numBounds: Record<string, [number, number]> = {
      nutrition_target_kcal_per_hour: [0, 1000],
      heat_threshold_c: [-10, 50],
    }
    for (const [key, [lo, hi]] of Object.entries(numBounds)) {
      if (p[key] === undefined) continue
      const n = p[key]
      if (typeof n !== 'number' || !Number.isFinite(n) || n < lo || n > hi) return { error: `preferences.${key}: number in [${lo}, ${hi}] required` }
      prefs[key] = n
    }
    let context
    if (p.context !== undefined) {
      if (!isPlainObject(p.context)) return { error: 'preferences.context: object required' }
      const ctx = p.context as { sections?: unknown; temporary?: unknown; known_ids?: unknown }
      if (ctx.sections !== undefined && !isPlainObject(ctx.sections)) return { error: 'context.sections: object required' }
      const sections: Record<string, string> = {}
      for (const [key, v] of Object.entries((ctx.sections ?? {}) as Record<string, unknown>)) {
        if (!SECTION_KEYS.includes(key)) return { error: `context.sections.${key}: unknown section` }
        if (typeof v !== 'string' || v.length > 4000) return { error: `context.sections.${key}: string ≤ 4000 chars required` }
        sections[key] = v
      }
      const rawTemp = ctx.temporary ?? []
      if (!Array.isArray(rawTemp) || rawTemp.length > 50) return { error: 'context.temporary: array of ≤ 50 items required' }
      const today = localToday()
      const temporary = []
      for (const [i, raw] of rawTemp.entries()) {
        const t = (raw ?? {}) as Record<string, unknown>
        const text = typeof t.text === 'string' ? t.text.trim() : ''
        if (!text || text.length > 2000) return { error: `context.temporary[${i}].text: non-empty string ≤ 2000 chars required` }
        if (!isValidIsoDate(t.expires)) {
          return { error: `context.temporary[${i}].expires: real YYYY-MM-DD date required` }
        }
        temporary.push({
          id: typeof t.id === 'string' && t.id ? t.id : `ctx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          text,
          added: isValidIsoDate(t.added) ? t.added : today,
          expires: t.expires,
          source: t.source === 'agent' ? 'agent' : 'user',
        })
      }
      if (ctx.known_ids !== undefined && (!Array.isArray(ctx.known_ids) || ctx.known_ids.some((x) => typeof x !== 'string'))) {
        return { error: 'context.known_ids: string array required' }
      }
      // the section text as of the dialog's GET — lets the server detect and
      // re-apply agent appends that landed while the dialog was open
      let sectionsBaseline: Record<string, string> | null = null
      const rawBase = (ctx as { sections_baseline?: unknown }).sections_baseline
      if (rawBase !== undefined) {
        if (!isPlainObject(rawBase)) return { error: 'context.sections_baseline: object required' }
        sectionsBaseline = {}
        for (const [key, v] of Object.entries(rawBase)) {
          if (!SECTION_KEYS.includes(key)) return { error: `context.sections_baseline.${key}: unknown section` }
          if (typeof v !== 'string') return { error: `context.sections_baseline.${key}: string required` }
          sectionsBaseline[key] = v
        }
      }
      context = { sections, sectionsBaseline, temporary, knownIds: (ctx.known_ids as string[] | undefined) ?? null }
    }
    let calendar: { childcare_markers: string[]; calendar_keywords: Record<string, string[]>; calendar_ids?: string[] } | undefined
    if (body.calendar !== undefined) {
      if (!isPlainObject(body.calendar)) return { error: 'calendar: object required' }
      const c = body.calendar as Record<string, unknown>
      const markers = c.childcare_markers ?? []
      if (!Array.isArray(markers) || markers.some((m) => typeof m !== 'string')) return { error: 'calendar.childcare_markers: string array required' }
      const normMarkers = (markers as string[]).map((m) => m.trim().toLowerCase()).filter(Boolean)
      // the calendar classifier matches markers against single WORDS of the
      // event title — a marker containing a space can never match anything
      const spaced = normMarkers.find((m) => /\s/.test(m))
      if (spaced) return { error: `calendar.childcare_markers: "${spaced}" contains a space — markers match single words in event titles` }
      const keywords: Record<string, string[]> = {}
      const rawKw = c.calendar_keywords ?? {}
      if (!isPlainObject(rawKw)) return { error: 'calendar.calendar_keywords: object of string arrays required' }
      for (const [cls, words] of Object.entries(rawKw as Record<string, unknown>)) {
        if (!Array.isArray(words) || words.some((w) => typeof w !== 'string')) return { error: `calendar.calendar_keywords.${cls}: string array required` }
        keywords[cls] = (words as string[]).map((w) => w.trim().toLowerCase()).filter(Boolean)
      }
      calendar = { childcare_markers: normMarkers, calendar_keywords: keywords }
      // Which calendars the sync reads. Optional: a client that never showed
      // the switches (or curl) leaves profile.json's list alone. Never empty —
      // the sync reads an empty list as "primary", which would turn back on
      // the one calendar the athlete may have just switched off.
      if (c.calendar_ids !== undefined) {
        const ids = c.calendar_ids
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100
          || ids.some((id) => typeof id !== 'string' || !id.trim() || id.length > 300)) {
          return { error: 'calendar.calendar_ids: 1–100 non-empty calendar ids required — keep at least one calendar on' }
        }
        let next = [...new Set((ids as string[]).map((id) => id.trim()))]
        // "primary" and the account's own id are the same calendar — keep
        // the alias alone, or the sync reads it twice and the dialog shows
        // one row standing for two ids
        const ownId = readAccountCalendars()?.find((cal) => cal.primary)?.id
        if (ownId && next.includes('primary')) next = next.filter((id) => id !== ownId)
        calendar.calendar_ids = next
      }
    }
    // physiology: the athlete's own numbers (tt-yib.9). A partial block is
    // fine — only the keys sent are written, so a dialog that learns a third
    // field later can't blank the two it already knew.
    let physiology
    if (body.physiology !== undefined) {
      if (!isPlainObject(body.physiology)) return { error: 'physiology: object required' }
      const ph = body.physiology as Record<string, unknown>
      const next: Record<string, number> = {}
      for (const [key, v] of Object.entries(ph)) {
        const field = (PHYSIOLOGY_FIELDS as Record<string, { lo: number; hi: number } | undefined>)[key]
        if (!field) return { error: `physiology.${key}: unknown field` }
        const { lo, hi } = field
        if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) {
          return { error: `physiology.${key}: number in [${lo}, ${hi}] required` }
        }
        next[key] = v
      }
      physiology = next
    }
    let goals
    if (body.goals !== undefined) {
      if (!isPlainObject(body.goals)) return { error: 'goals: object required' }
      const g = body.goals as Record<string, unknown>
      const strings: Record<string, number> = { event_class: 200, horizon: 200, notes: 2000 }
      const next: Record<string, unknown> = {}
      for (const [key, max] of Object.entries(strings)) {
        const v = g[key] ?? ''
        if (typeof v !== 'string' || v.length > max) return { error: `goals.${key}: string ≤ ${max} chars required` }
        next[key] = v.trim()
      }
      if (!next.event_class) return { error: 'goals.event_class: non-empty string required' }
      if (!(GOAL_PHASES as readonly string[]).includes(g.phase as string)) {
        return { error: `goals.phase must be one of ${GOAL_PHASES.join(' | ')}` }
      }
      next.phase = g.phase
      if (!isPlainObject(g.weekly_volume_band)) return { error: 'goals.weekly_volume_band: object required' }
      const band: Record<string, number[]> = {}
      for (const [key, max] of Object.entries(BAND_BOUNDS)) {
        const pair = (g.weekly_volume_band as Record<string, unknown>)[key]
        if (!Array.isArray(pair) || pair.length !== 2
          || pair.some((n) => typeof n !== 'number' || !Number.isFinite(n) || n < 0 || n > max)) {
          return { error: `goals.weekly_volume_band.${key}: [lo, hi] numbers in [0, ${max}] required` }
        }
        // a reversed band would silently invert the rolling window's target
        if ((pair[0] as number) > (pair[1] as number)) {
          return { error: `goals.weekly_volume_band.${key}: lo ${pair[0]} is above hi ${pair[1]}` }
        }
        band[key] = pair as number[]
      }
      next.weekly_volume_band = band
      goals = next
    }
    return { prefs, context, calendar, physiology, goals }
  }

  return {
    name: 'trail-train-settings-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/settings', async (req, res) => {
        const json = (code: number, payload: unknown) => {
          res.statusCode = code
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(payload))
        }
        try {
          const stateMod = await import(path.join(projectRoot, 'scripts/state.mjs')) as {
            loadState: (root: string) => Promise<{ preferences?: Record<string, unknown> }>
            saveState: (root: string, s: unknown) => Promise<{ preferences?: Record<string, unknown> }>
          }
          const goalsMod = await import(path.join(projectRoot, 'scripts/goals.mjs')) as {
            loadGoals: (root: string) => Promise<{ goals: Record<string, unknown>; errors: string[] }>
            saveGoals: (root: string, g: unknown) => Promise<string>
          }
          const profileMod = await import(path.join(projectRoot, 'scripts/profile.mjs')) as {
            // home_elevation_ft normalizes to NULL when unset — the loader has
            // no honest stand-in for where somebody lives (scripts/profile.mjs)
            normalizePhysiology: (raw: unknown) => { physiology: Record<string, number | null>; warnings: string[] }
          }
          if (req.method === 'GET') {
            // PR #23 review round 1, finding 2: only the PUT branch used to
            // call this. This GET now returns physiology and goals too, so a
            // cross-site page's plain GET (no preflight needed) must not be
            // able to trigger it — including the loadGoals side effect below,
            // which bootstraps config/goals.json from the example on first
            // call.
            if (crossSiteBlocked(req, res)) return
            const state = await stateMod.loadState(projectRoot)
            const { profile, corrupt } = readProfile()
            // bootstraps config/goals.json from the example on first open —
            // the dialog is the surface the athlete edits it through
            const { goals, errors: goalsErrors } = await goalsMod.loadGoals(projectRoot)
            // Physiology is always complete on the way out: the loader's
            // documented defaults fill the gaps, and `physiology_warnings`
            // says which numbers are stand-ins — the race plan reads these
            // through this same endpoint (web/src/race/useRaceData.ts).
            const { physiology, warnings: physiologyWarnings } = profileMod.normalizePhysiology(profile.physiology)
            json(200, {
              preferences: state.preferences ?? {},
              goals,
              goals_error: goalsErrors.length
                ? `config/goals.json: ${goalsErrors.join('; ')} — fix it here${FRIEND ? '' : ' or by hand'}`
                : null,
              calendar: {
                childcare_markers: profile.childcare_markers ?? [],
                calendar_keywords: profile.calendar_keywords ?? {},
                // what the sync reads now — same fallback as the sync's own
                calendar_ids: Array.isArray(profile.calendar_ids) && profile.calendar_ids.length
                  ? (profile.calendar_ids as unknown[]).map(String)
                  : ['primary'],
                available: readAccountCalendars(),
              },
              calendar_error: corrupt
                ? `config/profile.json exists but failed to parse — calendar edits are disabled until it is fixed ${FRIEND ? `(${ASK_OWNER})` : 'by hand'}`
                : null,
              physiology,
              physiology_warnings: physiologyWarnings,
              today: localToday(),
              // behind the accounts gate (TRAIL_GATED=1): the connections UI
              // offers in-browser connect flows instead of terminal commands
              gated: GATED,
            })
            return
          }
          if (req.method !== 'PUT') { res.statusCode = 405; res.end('GET or PUT required'); return }
          if (crossSiteBlocked(req, res)) return
          // PR #24 review round 4: the body must be fully read (and size
          // capped) BEFORE the lock below is acquired — otherwise a slow or
          // oversized client (e.g. a multi-MB paste into a context/notes
          // field) would hold SETTINGS_LOCK_KEY for however long buffering
          // and parsing takes, 409ing every other tab's save for that whole
          // span. Same streamed 413-before-parse shape as every other
          // body-reading route in this file — raceSwitchApi/ACTIVATE_LOCK_KEY
          // is this lock's own precedent, though that route's cap runs
          // inside its lock; here the read happens first so an oversized
          // request never holds the lock at all.
          const BODY_MAX_BYTES = 512 * 1024
          const chunks: Buffer[] = []
          let total = 0
          for await (const c of req) {
            total += (c as Buffer).byteLength
            if (total > BODY_MAX_BYTES) { json(413, { error: 'request body too large' }); return }
            chunks.push(c as Buffer)
          }
          let body: Record<string, unknown>
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
          catch { json(400, { error: 'bad json' }); return }

          // PR #24 review round 3: config/state.json, config/profile.json and
          // config/goals.json are each read-modify-written here; without a
          // lock two concurrent PUTs (two tabs, or a double-submit) both read
          // the same pre-write state and the second's merge silently drops
          // the first's edit. Same acquire/409/finally-release shape as
          // ACTIVATE_LOCK_KEY above.
          if (!acquireSlugLock(SETTINGS_LOCK_KEY, 'settings')) {
            json(409, { error: 'another settings save is already in progress — try again' })
            return
          }
          try {
            const { error, prefs, context, calendar, physiology, goals } = validate(body)
            if (error) { json(400, { error }); return }

            // refuse the whole write BEFORE touching anything if a profile.json
            // edit (calendar or physiology) would be based on a corrupt file
            if ((calendar || physiology) && readProfile().corrupt) {
              json(409, { error: `config/profile.json exists but could not be parsed — ${FRIEND ? ASK_OWNER : 'fix it by hand first'}; refusing to overwrite it` })
              return
            }

            const fresh = await stateMod.loadState(projectRoot)
            const freshPrefs = (fresh.preferences ?? {}) as Record<string, unknown>
            let nextContext = freshPrefs.context
            if (context) {
              const freshCtx = (freshPrefs.context ?? {}) as { sections?: Record<string, string>; temporary?: { id: string }[] }
              // Merge, don't replace: the coach/chat may have appended items
              // while the dialog was open. The client's list wins for every id
              // it KNEW about (edits and deletions); ids it never saw are
              // preserved. known_ids is the snapshot from the dialog's GET;
              // absent (curl), fall back to the sent ids — then nothing can be
              // deleted implicitly, only via an explicit known_ids.
              const knownIds = new Set(context.knownIds ?? context.temporary.map((t) => t.id as string))
              const clientIds = new Set(context.temporary.map((t) => t.id as string))
              const preserved = (freshCtx.temporary ?? []).filter((t) => !knownIds.has(t.id) && !clientIds.has(t.id))
              // Sections: the client's text wins, but an agent append that
              // landed AFTER the dialog's GET (fresh = baseline + tail) is
              // re-applied on top so it isn't silently clobbered. Without a
              // baseline (curl), the client's text simply wins.
              const mergedSections: Record<string, string> = { ...(freshCtx.sections ?? {}) }
              for (const [key, clientText] of Object.entries(context.sections)) {
                const freshText = mergedSections[key] ?? ''
                const base = context.sectionsBaseline?.[key]
                if (typeof base === 'string' && freshText !== base && freshText.startsWith(base)) {
                  mergedSections[key] = clientText + freshText.slice(base.length)
                } else {
                  mergedSections[key] = clientText
                }
              }
              nextContext = {
                sections: mergedSections,
                temporary: [...context.temporary, ...preserved],
              }
            }
            fresh.preferences = { ...freshPrefs, ...prefs, ...(nextContext !== undefined ? { context: nextContext } : {}) }
            const saved = await stateMod.saveState(projectRoot, fresh)

            // both profile-owned sections go out in ONE write: two sequential
            // writeJsonAtomic calls would each be built from a stale read, and
            // the second would silently drop the first's edit
            let savedCalendar = null
            let savedPhysiology = null
            if (calendar || physiology) {
              try {
                const { writeJsonAtomic } = await import(path.join(projectRoot, 'scripts/lib.mjs')) as {
                  writeJsonAtomic: (p: string, v: unknown) => Promise<void>
                }
                // gitignored — creating it from the example content is safe
                const current = readProfile().profile
                const nextProfile: Record<string, unknown> = { ...current, ...(calendar ?? {}) }
                let mergedPhysiology: Record<string, number> | null = null
                if (physiology) {
                  // merge, don't replace: a PUT that only carries body_kg must
                  // not blank long_run_ref_mi
                  const prev = (current.physiology ?? {}) as Record<string, number>
                  mergedPhysiology = { ...prev, ...physiology }
                  nextProfile.physiology = mergedPhysiology
                }
                await writeJsonAtomic(profilePath, nextProfile)
                savedCalendar = calendar ?? null
                savedPhysiology = mergedPhysiology
              } catch (e) {
                // state.json already committed — report the partial write
                // honestly instead of a blanket failure
                console.warn(`[settings] profile.json write failed: ${(e as Error).message}`)
                json(500, {
                  error: `preferences were saved, but writing config/profile.json failed: ${(e as Error).message}`,
                  preferences: saved.preferences,
                })
                return
              }
            }
            // goals last: it is a standalone file, so a failure here leaves
            // state.json and profile.json correctly saved and says so
            let savedGoals = null
            if (goals) {
              try {
                await goalsMod.saveGoals(projectRoot, goals)
                savedGoals = goals
              } catch (e) {
                console.warn(`[settings] goals.json write failed: ${(e as Error).message}`)
                json(500, {
                  error: `preferences were saved, but writing config/goals.json failed: ${(e as Error).message}`,
                  preferences: saved.preferences,
                  calendar: savedCalendar,
                  physiology: savedPhysiology,
                })
                return
              }
            }
            json(200, { preferences: saved.preferences, calendar: savedCalendar, physiology: savedPhysiology, goals: savedGoals })
          } finally {
            releaseSlugLock(SETTINGS_LOCK_KEY)
          }
        } catch (e) {
          json(500, { error: (e as Error).message })
        }
      })
    },
  }
}

// Dev-only middleware: GET /api/races/:slug/asset/:name — one file out of a
// race folder, for the hero image behind the elevation ribbon (PRD §7).
//
// This is a path-traversal endpoint by construction, so it owns none of the
// decisions: scripts/race-asset.mjs says whether a request may be served and
// from which absolute path (four gates, node --test covers them), and this
// middleware only opens what it was handed. The race's own visual.hero is the
// allow-list — the folder is not a static mount, and race.json, course.gpx and
// the plan are not reachable through here.
//
// It shares the /api/races mount with the race LIST, so it must be registered
// BEFORE raceSwitchApi and hand anything that is not an asset path to next().
function raceAssetApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  type AssetMod = {
    parseAssetUrl: (rest: string) => { slug: string; name: string } | null
    checkAssetRequest: (root: string, slug: string, name: string) =>
      | { ok: true; slug: string; name: string; file: string; contentType: string }
      | { ok: false; status: number; error: string }
    resolveRaceAsset: (root: string, slug: string, name: string, hero: unknown) =>
      | { ok: true; slug: string; name: string; file: string; contentType: string }
      | { ok: false; status: number; error: string }
    ASSET_MAX_BYTES: number
  }
  return {
    name: 'trail-train-race-asset-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/races', async (req, res, next) => {
        const json = (code: number, body: unknown) => {
          res.statusCode = code
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Cache-Control', 'no-store')
          res.end(JSON.stringify(body))
        }
        try {
          // vite.config.ts can't statically import from scripts/ (it is ESM
          // JS outside the TS project), so the loader is imported per
          // request — inside the try: an import() rejection here (a
          // transient fs error, a bad checkout mid-pull, a syntax error
          // introduced while iterating on race-asset.mjs) must become this
          // plugin's own 500, not an unhandled promise rejection that
          // crashes the whole Vite dev server (PR #23 review round 1,
          // finding 3 — every other request-time import() in this file is
          // already inside its try/catch).
          const asset = await import(path.join(projectRoot, 'scripts/race-asset.mjs')) as AssetMod
          const parsed = asset.parseAssetUrl(req.url ?? '')
          // not an asset path — that is the race list's request, not ours
          if (!parsed) { next(); return }

          if (req.method !== 'GET') { res.statusCode = 405; res.end('GET required'); return }
          if (crossSiteBlocked(req, res)) return

          // Gates 1/2/4 FIRST: the slug has to be proven a slug before it can
          // be joined onto a path to read the folder's race.json.
          const checked = asset.checkAssetRequest(projectRoot, parsed.slug, parsed.name)
          if (!checked.ok) { json(checked.status, { error: checked.error }); return }

          const { loadRaceFolder } = await import(path.join(projectRoot, 'scripts/race-config.mjs')) as {
            loadRaceFolder: (root: string, slug: string) => Promise<{ race: { visual?: { hero?: string } } | null }>
          }
          let hero: string | undefined
          try {
            hero = (await loadRaceFolder(projectRoot, checked.slug)).race?.visual?.hero
          } catch {
            json(404, { error: `races/${checked.slug} has no readable race.json` })
            return
          }

          // Gate 3: the name must be the race's OWN declared hero.
          const allowed = asset.resolveRaceAsset(projectRoot, parsed.slug, parsed.name, hero)
          if (!allowed.ok) { json(allowed.status, { error: allowed.error }); return }

          let stat: fs.Stats
          try {
            stat = await fs.promises.stat(allowed.file)
          } catch {
            json(404, { error: `races/${allowed.slug}/${allowed.name} is declared as the hero but is not in the folder` })
            return
          }
          if (!stat.isFile()) { json(404, { error: 'not a file' }); return }
          if (stat.size > asset.ASSET_MAX_BYTES) {
            json(413, { error: `hero image is ${(stat.size / 1048576).toFixed(1)} MB — the cap is ${asset.ASSET_MAX_BYTES / 1048576} MB` })
            return
          }

          res.statusCode = 200
          res.setHeader('Content-Type', allowed.contentType)
          res.setHeader('Content-Length', String(stat.size))
          // the file can be replaced in place while the server is up, and a
          // hero is fetched once per page load — revalidating is cheap
          res.setHeader('Cache-Control', 'no-cache')
          fs.createReadStream(allowed.file).on('error', () => res.destroy()).pipe(res)
        } catch (e) {
          json(500, { error: (e as Error).message })
        }
      })
    },
  }
}

/* Dev-only middleware: the tune-up quick form (PRD-v2 §3).
     POST /api/races — { name, date, distance_mi, gain_ft, parent_slug,
       timezone?, gpx? } writes a B-race folder (slug derived from the name
       and the date's year) and, when a GPX came with it, builds its course.

   Intake without the agent: five typed fields, no sources, no `claude -p`
   turn and no spend. The rules — parent must be a readable A race, a tune-up
   is never "active", provenance is the athlete's — live in
   scripts/race-intake.mjs's quickCreateRace under `node --test`; this is the
   HTTP skin over it.

   `gpx` is a path from POST /api/race-intake/upload (or a file already in the
   project): the same two-step the intake's own uploads use, so this endpoint
   stays JSON and needs no multipart parser. It is re-checked against the same
   safe roots here — a POST must never be able to ask the server to copy an
   arbitrary file off the disk into a race folder.

   MUST be registered BEFORE raceSwitchApi(): connect matches middleware by
   path prefix in registration order and raceSwitchApi's GET /api/races
   answers every method it sees with the race list or a 405. Anything that is
   not a POST to the bare prefix is handed straight on — the slug sub-paths
   belong to the result / asset / refresh / edit plugins. */
function raceCreateApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* Five fields and a file path; a body bigger than this is not one. */
  const BODY_MAX_BYTES = 64 * 1024
  /* Same rule as the intake's uploads: a path the server will read has to be
     under a directory the upload endpoint writes to, or inside the repo. */
  const insideSafeRoot = uploadReadable(projectRoot)
  /* GPX bytes of creates still copying: several at once can name one upload,
     and none of their copies is on disk yet when the next one asks. */
  let copying = 0
  type QuickCreate = (opts: Record<string, unknown>) => Promise<{
    slug: string
    dir: string
    race: Record<string, unknown>
    gpx: boolean
  }>
  type BuildRace = (opts: Record<string, unknown>) => Promise<{
    slug: string
    unresolved: string[]
    warnings: string[]
    course: unknown
  }>

  return {
    name: 'trail-train-race-create-api',
    apply: 'serve',
    configureServer(server) {
      const json = (res: ServerResponse, code: number, payload: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(payload))
      }

      server.middlewares.use('/api/races', async (req, res, next) => {
        // connect strips the mount path: "" or "/" IS /api/races. A sub-path
        // is somebody else's route, and a GET here is the switcher's list.
        const rest = (req.url ?? '/').split('?')[0]
        if (rest !== '' && rest !== '/') { next(); return }
        if (req.method !== 'POST') { next(); return }
        if (crossSiteBlocked(req, res)) return

        const chunks: Buffer[] = []
        let total = 0
        for await (const c of req) {
          total += (c as Buffer).byteLength
          if (total > BODY_MAX_BYTES) { json(res, 413, { error: 'request body too large' }); return }
          chunks.push(c as Buffer)
        }
        let body: {
          name?: unknown; date?: unknown; distance_mi?: unknown; gain_ft?: unknown
          parent_slug?: unknown; timezone?: unknown; gpx?: unknown
        }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
        catch { json(res, 400, { error: 'bad json' }); return }

        const parentSlug = parseSlugParam(typeof body.parent_slug === 'string' ? body.parent_slug.trim() : '')
        if (!parentSlug) { json(res, 400, { error: 'parent_slug: the A race this tune-up sits inside is required (lowercase kebab-case)' }); return }
        const distance = typeof body.distance_mi === 'number' ? body.distance_mi : Number(body.distance_mi)
        const gain = typeof body.gain_ft === 'number' ? body.gain_ft : Number(body.gain_ft)
        if (!Number.isFinite(distance) || distance <= 0) { json(res, 400, { error: 'distance_mi: positive number required' }); return }
        if (!Number.isFinite(gain) || gain < 0) { json(res, 400, { error: 'gain_ft: non-negative number required' }); return }

        /* The upload's path, checked twice: the shape here, the safe roots
           below — neither alone keeps this from becoming a file-copy API. */
        const rawGpx = body.gpx as { path?: unknown } | string | undefined
        const sentGpx = typeof rawGpx === 'string'
          ? rawGpx
          : typeof rawGpx?.path === 'string' ? rawGpx.path : null
        const gpxPath = sentGpx ? resolveUpload(projectRoot, sentGpx) : null
        if (gpxPath) {
          if (path.extname(gpxPath).toLowerCase() !== '.gpx') {
            json(res, 415, { error: 'gpx: a .gpx file from /api/race-intake/upload is expected' })
            return
          }
          if (!insideSafeRoot(gpxPath)) {
            json(res, 400, { error: `gpx: must be a file from /api/race-intake/upload${FRIEND ? '' : ' (or inside the project)'}: ${sentGpx}${USED_UPLOAD}` })
            return
          }
        }

        // refused before the upload is used, so it is kept for another try
        let gpxBytes = 0
        try { if (gpxPath) gpxBytes = fs.statSync(gpxPath).size } catch { /* quickCreateRace says it is not there */ }
        if (overQuota(res, copying + gpxBytes)) return
        copying += gpxBytes

        let created: Awaited<ReturnType<QuickCreate>>
        try {
          const { quickCreateRace } = await import(path.join(projectRoot, 'scripts/race-intake.mjs')) as {
            quickCreateRace: QuickCreate
          }
          created = await quickCreateRace({
            root: projectRoot,
            name: typeof body.name === 'string' ? body.name : '',
            date: typeof body.date === 'string' ? body.date : '',
            distance_mi: distance,
            gain_ft: gain,
            parent_slug: parentSlug,
            timezone: typeof body.timezone === 'string' ? body.timezone : null,
            gpxPath,
          })
        } catch (e) {
          // quickCreateRace tags its refusals the way archiveRace does.
          const code = (e as { code?: string }).code
          const status = code === 'conflict' ? 409 : code === 'not_found' ? 404 : code === 'bad_request' ? 400 : 500
          if (status === 500) console.error(`[race-create] ${(e as Error).message}`)
          json(res, status, { error: (e as Error).message })
          return
        } finally {
          copying -= gpxBytes
          // the race folder has its own course.gpx; the build reads that one
          if (gpxPath) discardUploads(projectRoot, [gpxPath])
        }

        // The folder is already valid and already answers the switcher; the
        // course build is the optional second half. A build that fails (an
        // unparseable GPX, a track with no points) must NOT undo the race —
        // it comes back as `build.error` for the form to show, with the
        // folder left in place to fix by hand or rebuild.
        let build: { ok: boolean; unresolved?: string[]; warnings?: string[]; error?: string } | null = null
        if (created.gpx) {
          if (!acquireSlugLock(created.slug, 'build')) {
            build = { ok: false, error: `${slugLockLabel(created.slug, 'build')} for "${created.slug}" is already running` }
          } else {
            try {
              const { buildRace } = await import(path.join(projectRoot, 'scripts/race-build.mjs')) as { buildRace: BuildRace }
              const result = await buildRace({ root: projectRoot, slug: created.slug })
              build = { ok: true, unresolved: result.unresolved, warnings: result.warnings }
            } catch (e) {
              console.error(`[race-create] course build for ${created.slug}: ${(e as Error).message}`)
              build = { ok: false, error: (e as Error).message }
            } finally {
              releaseSlugLock(created.slug)
            }
          }
        }
        json(res, 201, { slug: created.slug, race: created.race, build })
      })
    },
  }
}

// Dev-only middleware: the race switcher's two endpoints (PRD §7).
//   GET  /api/races          — every folder under races/, as the menu shows
//                              them: slug, name, short, status, date.
//   POST /api/race/activate  — { slug: string|null, mode?: "train"|"view" }
//                              moves config/active-race.json. The rules live
//                              in scripts/race-config.mjs's validateActivation
//                              (node --test covers them), so "one race in
//                              train mode, and only an active folder" is
//                              enforced HERE and not merely in the menu.
// Both refuse cross-site callers: the list carries local config, and the POST
// changes what the coach trains for.
function raceSwitchApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* A slug and a mode; a body bigger than this is not one. */
  const BODY_MAX_BYTES = 16 * 1024
  type RaceRow = {
    slug: string
    kind: string
    parent_slug: string | null
    date: string | null
    [k: string]: unknown
  }
  type RaceConfigMod = {
    listRaces: (root: string) => Promise<{ slug: string; race: Record<string, unknown> | null; error: string | null }[]>
    setActivePointer: (root: string, req: unknown) => Promise<{ slug: string | null; mode: string }>
    readActivePointer: (root: string) => Promise<{ slug: string | null; mode: string }>
    groupRaces: (rows: RaceRow[]) => (RaceRow & { b_races: RaceRow[] })[]
    raceKind: (race: Record<string, unknown> | null) => 'a' | 'b'
  }
  return {
    name: 'trail-train-race-switch-api',
    apply: 'serve',
    configureServer(server) {
      const raceConfig = () =>
        // vite.config.ts can't statically import from scripts/ (it is ESM JS
        // outside the TS project), so the loader is imported per request.
        import(path.join(projectRoot, 'scripts/race-config.mjs')) as Promise<RaceConfigMod>
      const json = (res: ServerResponse, code: number, body: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(body))
      }

      server.middlewares.use('/api/races', async (req, res) => {
        if (req.method !== 'GET') { res.statusCode = 405; res.end('GET required'); return }
        if (crossSiteBlocked(req, res)) return
        try {
          const { listRaces, readActivePointer, groupRaces, raceKind } = await raceConfig()
          const [races, pointer] = await Promise.all([listRaces(projectRoot), readActivePointer(projectRoot)])
          const rows = races.map((r) => ({
              slug: r.slug,
              // A folder whose race.json is broken still appears, named after
              // itself and carrying its error: hiding it would look like the
              // race was deleted.
              name: (r.race?.name as string) ?? r.slug,
              short: (r.race?.short as string) ?? r.slug,
              status: (r.race?.status as string) ?? null,
              date: (r.race?.date as string) ?? null,
              // the folder's whole `visual` block — the menu draws a swatch
              // of each race's palette, which needs the preset and accent
              // BEFORE the race is switched to (tt-yib.16)
              visual: (r.race?.visual as Record<string, unknown>) ?? null,
              // A tune-up and the A race it hangs off (PRD-v2 §3). A folder
              // written before v2 has no `kind` and reads as "a" — raceKind
              // is the one place that default lives.
              kind: raceKind(r.race),
              parent_slug: (r.race?.parent_slug as string) ?? null,
              error: r.error,
            }))
          json(res, 200, {
            // Flat, exactly as before — status, errors and the palette
            // swatch are read off this list.
            races: rows,
            // The same rows nested: each A race carrying its tune-ups, which
            // is how the switcher draws them. Derived server-side so the menu
            // and the coach agree on what hangs off what; an orphan B (its
            // parent folder is gone) stays at the top level rather than
            // vanishing from the menu.
            groups: groupRaces(rows),
            pointer,
          })
        } catch (e) {
          json(res, 500, { error: (e as Error).message })
        }
      })

      server.middlewares.use('/api/race/activate', async (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
        if (crossSiteBlocked(req, res)) return
        // Global, not per-slug (PR #23 review round 1, resilience findings 1
        // & 2): config/active-race.json is ONE file regardless of which slug
        // each request names, so two activations racing each other — even
        // for two different races — must serialize on it. Refuses with 409
        // rather than queuing: the loser's click is stale the instant it is
        // rejected (the switcher/review dialog both re-read on the next
        // render), so making it wait to overwrite whatever won would just
        // reproduce the "last click silently wins, UI disagrees" bug this
        // fixes.
        if (!acquireSlugLock(ACTIVATE_LOCK_KEY, 'activate')) {
          json(res, 409, { error: 'another race activation is already in progress — try again' })
          return
        }
        try {
          const chunks: Buffer[] = []
          let size = 0
          for await (const c of req) {
            size += (c as Buffer).length
            if (size > BODY_MAX_BYTES) { json(res, 413, { error: 'body too large' }); return }
            chunks.push(c as Buffer)
          }
          let body: unknown
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
          catch { json(res, 400, { error: 'bad json' }); return }

          const { setActivePointer } = await raceConfig()
          const pointer = await setActivePointer(projectRoot, body)
          json(res, 200, { pointer })
        } catch (e) {
          // validateActivation tags its refusals; anything untagged is ours.
          const code = (e as { code?: string }).code
          if (code === 'not_found') { json(res, 404, { error: (e as Error).message }); return }
          if (code === 'bad_request') { json(res, 400, { error: (e as Error).message }); return }
          json(res, 500, { error: (e as Error).message })
        } finally {
          releaseSlugLock(ACTIVATE_LOCK_KEY)
        }
      })
    },
  }
}

// Dev-only middleware: results capture (PRD §10).
//   POST /api/races/:slug/archive — { activity_id, official?, notes?, status? }
//                                   links a Strava activity to a finished
//                                   race: derives the per-station splits from
//                                   its GPS track, writes result.json, flips
//                                   race.json to "archived" and releases the
//                                   pointer. The rules (race-day guard,
//                                   official overrides, what a re-archive
//                                   keeps) live in scripts/race-result.mjs
//                                   under `node --test`.
//   GET  /api/races/:slug/result   — that race's result.json, or null.
// MUST be registered before raceSwitchApi: connect matches by path prefix, and
// its GET /api/races would otherwise answer /api/races/<slug>/result with the
// race LIST. Anything under /api/races that is not one of these two routes is
// passed straight through to it.
function raceResultApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* An activity id, a handful of official splits and a note. */
  const BODY_MAX_BYTES = 64 * 1024
  type RaceResultMod = {
    archiveRace: (o: Record<string, unknown>) => Promise<{ slug: string; result: unknown; pointer: unknown; warning?: string }>
    loadResult: (root: string, slug: string) => Promise<unknown>
  }
  return {
    name: 'trail-train-race-result-api',
    apply: 'serve',
    configureServer(server) {
      const json = (res: ServerResponse, code: number, body: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(body))
      }
      // scripts/ is ESM JS outside the TS project, so it is imported per
      // request rather than statically — same as the other race endpoints.
      const raceResult = () =>
        import(path.join(projectRoot, 'scripts/race-result.mjs')) as Promise<RaceResultMod>
      // archiveRace tags its refusals; anything untagged is ours.
      const fail = (res: ServerResponse, e: unknown) => {
        const code = (e as { code?: string }).code
        const status = code === 'not_found' ? 404 : code === 'bad_request' ? 400 : 500
        json(res, status, { error: (e as Error).message })
      }

      server.middlewares.use('/api/races', async (req, res, next) => {
        // req.url is the remainder after the mount point: "/<slug>/archive".
        const m = /^\/([^/?]+)\/(archive|result)(?:\?.*)?$/.exec(req.url ?? '')
        if (!m) { next(); return }
        const [, rawSlug, route] = m
        if (crossSiteBlocked(req, res)) return
        // PR #23 review round 1, finding 1: the capture above allows any
        // non-"/",non-"?" character, so a traversal or non-kebab slug must be
        // rejected HERE, before it reaches raceDir/loadResult/archiveRace —
        // the same guard every sibling /api/races/:slug/* endpoint applies.
        const slug = parseSlugParam(rawSlug)
        if (!slug) { json(res, 400, { error: 'slug: lowercase kebab-case required' }); return }

        if (route === 'result') {
          if (req.method !== 'GET') { res.statusCode = 405; res.end('GET required'); return }
          try {
            const { loadResult } = await raceResult()
            json(res, 200, { slug, result: await loadResult(projectRoot, slug) })
          } catch (e) {
            fail(res, e)
          }
          return
        }

        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
        // See inFlightSlugs above (PR #23 review round 2, scripts finding
        // "archive endpoint holds no lock"): archiveRace flips race.json's
        // status and writes result.json — a build/plan/refresh/edit for the
        // same slug finishing after (or starting during) an archive must not
        // silently interleave with it.
        if (!acquireSlugLock(slug, 'archive')) {
          json(res, 409, { error: `${slugLockLabel(slug, 'archive')} for "${slug}" is already running` })
          return
        }
        try {
          const chunks: Buffer[] = []
          let size = 0
          for await (const c of req) {
            size += (c as Buffer).length
            if (size > BODY_MAX_BYTES) { json(res, 413, { error: 'body too large' }); return }
            chunks.push(c as Buffer)
          }
          let body: { activity_id?: unknown; official?: unknown; notes?: unknown; status?: unknown }
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
          catch { json(res, 400, { error: 'bad json' }); return }

          const { archiveRace } = await raceResult()
          const { result, pointer, warning } = await archiveRace({
            root: projectRoot,
            slug,
            activityId: body.activity_id,
            official: body.official ?? null,
            notes: body.notes,
            status: body.status,
          })
          json(res, 200, { slug, result, pointer, ...(warning ? { warning } : {}) })
        } catch (e) {
          fail(res, e)
        } finally {
          releaseSlugLock(slug)
        }
      })
    },
  }
}

/* TEST-ONLY static route: scripts/fixtures/trackers/* at
     GET /__fixtures__/trackers/<file>

   Gated on TRAIL_TEST_FIXTURES=1 and mounted nowhere at all without it.
   Race day's whole feature is a page that polls a live timing site, and the
   only honest proof that the polling works is to actually poll something
   over HTTP — so the Playwright run points a race folder's `tracking.url`
   at this route and the committed, scrubbed OpenSplitTime spread answers
   instead of the network. scripts/trackers/fixture.mjs is the adapter that
   claims these URLs, registered under the same flag.

   `no-store`, deliberately: a test that rewrites the fixture between two
   polls must see the new page on the next one, which is exactly how "the
   hold updates from the tracker" gets proved rather than asserted.

   Read-only, GET/HEAD only, and the filename is a single path segment
   matched against a strict pattern — no traversal, no directories, no
   dotfiles — because this is still a route on a server that also holds the
   athlete's private race folders. */
const TEST_FIXTURES = process.env.TRAIL_TEST_FIXTURES === '1'
const FIXTURE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const FIXTURE_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
}

function trackerFixtureApi(): Plugin {
  const dir = path.join(PROJECT_ROOT, 'scripts', 'fixtures', 'trackers')
  return {
    name: 'trail-train-tracker-fixtures',
    apply: 'serve',
    configureServer(server) {
      if (!TEST_FIXTURES) return
      console.log(`[dev-api] TRAIL_TEST_FIXTURES=1 — serving ${dir} at /__fixtures__/trackers/`)
      server.middlewares.use('/__fixtures__/trackers', (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') { next(); return }
        if (crossSiteBlocked(req, res)) return
        let name: string
        try {
          name = decodeURIComponent((req.url ?? '').split('?')[0].replace(/^\//, ''))
        } catch { name = '' }
        if (!FIXTURE_NAME.test(name)) { res.statusCode = 400; res.end('fixture: one plain filename required'); return }
        const file = path.join(dir, name)
        // The pattern already forbids "/" and a leading dot; this is the
        // assertion that says so out loud.
        if (path.dirname(file) !== dir) { res.statusCode = 400; res.end('fixture: no path traversal'); return }
        fs.promises.readFile(file).then(
          (buf) => {
            res.statusCode = 200
            res.setHeader('Content-Type', FIXTURE_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream')
            res.setHeader('Cache-Control', 'no-store')
            res.end(req.method === 'HEAD' ? undefined : buf)
          },
          () => { res.statusCode = 404; res.end(`fixture: scripts/fixtures/trackers/${name} not found`) },
        )
      })
    },
  }
}

/* Dev-only middleware for race day's live tracker (PRD §4):
     GET /api/races/:slug/tracker — poll the race's configured tracker and
       answer with the runner's last checkpoint.

   Read-only and idempotent, so unlike its /api/races siblings it takes no
   slug lock: it writes nothing, spawns nothing and holds no `claude` turn.

   Everything that could be tested is in scripts/trackers/index.mjs —
   adapter detection, the parse, and the 60 s TTL (pollTracker takes an
   injected clock and an injected fetch, and scripts/trackers.test.mjs
   drives both against a committed fixture). What is left here is the HTTP
   shell: the guard, the slug, the race.json read and the error mapping.

   NOTHING POLLS ON A TIMER. The tracker is asked only inside this handler,
   i.e. only when a browser asked, and at most once a minute per race —
   pointing a 5-second client poll at a volunteer-run timing site is exactly
   the thing the cache exists to prevent. The cache is one Map for the dev
   server's lifetime, keyed by slug + url + bib + name, so editing the bib
   in the review screen invalidates it with no manual clear.

   MUST be registered before raceSwitchApi, with the other /api/races/<slug>
   routes: connect matches by path prefix, and the switcher's GET /api/races
   would otherwise answer this with the race LIST. It next()s anything that
   is not its own route. */
function raceTrackerApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  type TrackersMod = {
    pollTracker: (o: Record<string, unknown>) => Promise<unknown>
    createTrackerCache: () => Map<string, unknown>
  }
  return {
    name: 'trail-train-race-tracker-api',
    apply: 'serve',
    configureServer(server) {
      let cache: Map<string, unknown> | null = null
      const json = (res: ServerResponse, code: number, body: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        // Never let a browser or proxy hold a checkpoint: the 60 s TTL
        // above is the ONLY cache this endpoint wants, and it is the one
        // that can be invalidated.
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(body))
      }
      const trackers = () =>
        import(path.join(projectRoot, 'scripts/trackers/index.mjs')) as Promise<TrackersMod>

      server.middlewares.use('/api/races', async (req, res, next) => {
        const m = /^\/([^/?]+)\/tracker(?:\?.*)?$/.exec(req.url ?? '')
        if (!m) { next(); return }
        if (crossSiteBlocked(req, res)) return
        const slug = parseSlugParam(m[1])
        if (!slug) { json(res, 400, { error: 'slug: lowercase kebab-case required' }); return }
        if (req.method !== 'GET') { res.statusCode = 405; res.end('GET required'); return }

        try {
          const { loadRaceFolder } = (await import(
            path.join(projectRoot, 'scripts/race-config.mjs')
          )) as { loadRaceFolder: (root: string, slug: string) => Promise<{ race: unknown }> }
          let race: unknown
          try {
            race = (await loadRaceFolder(projectRoot, slug)).race
          } catch {
            json(res, 404, { error: `races/${slug}/race.json not found` })
            return
          }
          const { pollTracker, createTrackerCache } = await trackers()
          if (!cache) cache = createTrackerCache()
          json(res, 200, await pollTracker({ slug, race, cache }))
        } catch (e) {
          // The adapters tag every refusal the same way race-result.mjs
          // does. `unsupported` is its own status rather than a 404 or a
          // 500: the tracker was RECOGNISED (MAProgress) and cannot be
          // read, which is a different thing for the client to say than
          // "no tracker here" or "we broke". `ambiguous` is its own status
          // too: a name that ties across two or more entrants is a request
          // the athlete has to resolve (set a bib), not a server failure.
          const code = (e as { code?: string }).code
          const status =
            code === 'not_found' ? 404
            : code === 'bad_request' ? 400
            : code === 'unsupported' ? 501
            : code === 'bad_gateway' ? 502
            : code === 'ambiguous' ? 409
            : 500
          json(res, status, {
            error: (e as Error).message,
            code: code ?? null,
            ...(code === 'ambiguous' ? { candidates: (e as { candidates?: number }).candidates ?? null } : {}),
          })
        }
      })
    },
  }
}

/* Dev-only middleware backing the review screen of the "New race…" dialog
   (PRD §8, "Review dialog"), one path segment deeper than the switcher's list:
     GET  /api/races/:slug         — everything the review screen renders, in
       one read: race.json, block.json, nutrition.json, the built course
       profile, the GPX waypoint list, the matcher's ranked candidates per
       station, the merged unresolved[] and whether Activate may light up.
     PUT  /api/races/:slug         — the validated edit. A whitelist: the aid
       fields the table renders, the date, the theme preset, the block targets
       and the unresolved acknowledgement. Everything else is refused BY NAME.
     POST /api/races/:slug/status  — draft → active, and nothing else.

   Registered BEFORE raceSwitchApi() in the plugins array: connect matches
   middleware by path prefix in registration order, so /api/races would
   otherwise answer "GET required" to every call here. The exact path
   /api/races is handed straight back with next() — that one is the switcher's.

   Neither write touches config/active-race.json. Editing a folder says
   nothing about which race the athlete trains for, and the review dialog moves
   the pointer through POST /api/race/activate like everything else does. */
function raceEditApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* A folder's editable subset: an aid table, a block and a few scalars. */
  const BODY_MAX_BYTES = 512 * 1024

  type RaceEditMod = {
    validateRaceEdit: (body: unknown, ctx: { stationCount: number; unresolved: string[]; aidStations?: unknown[] }) => { ok: boolean; errors: string[]; code: string | null }
    applyRaceEdit: (race: Record<string, unknown>, body: Record<string, unknown>, opts: { at: string; currentUnresolved?: string[] }) =>
      { race: Record<string, unknown>; written: string[]; block_targets: Record<string, number>[] | null }
    applyBlockTargetsEdit: (block: Record<string, unknown>, targets: Record<string, number>[], opts: { at: string }) =>
      Record<string, unknown>
    recomputeUnresolved: (race: Record<string, unknown>, prior: string[]) => string[]
    unresolvedFromMatches: (stations: unknown[], matches: unknown[], waypoints: string[]) => string[]
    validateStatusTransition: (race: unknown, req: unknown, ctx: { unresolved?: string[]; otherActive?: string[] }) =>
      { ok: boolean; errors: string[]; code: string | null; status: string | null }
    applyStatus: (race: Record<string, unknown>, status: string, opts: { at: string; unresolved: string[] }) => Record<string, unknown>
    otherActiveSlugs: (races: unknown[], slug: string) => string[]
    loadReview: (root: string, slug: string) => Promise<Record<string, unknown>>
  }

  return {
    name: 'trail-train-race-edit-api',
    apply: 'serve',
    configureServer(server) {
      const raceEdit = () =>
        // vite.config.ts can't statically import from scripts/ (it is ESM JS
        // outside the TS project), so the module is imported per request.
        import(path.join(projectRoot, 'scripts/race-edit.mjs')) as Promise<RaceEditMod>
      const json = (res: ServerResponse, code: number, payload: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      const readBody = async (req: IncomingMessage): Promise<Record<string, unknown> | null | undefined> => {
        const chunks: Buffer[] = []
        let total = 0
        for await (const c of req) {
          total += (c as Buffer).byteLength
          if (total > BODY_MAX_BYTES) return undefined
          chunks.push(c as Buffer)
        }
        try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> }
        catch { return null }
      }

      server.middlewares.use('/api/races', async (req, res, next) => {
        // connect strips the mount path: "" or "/" IS /api/races, which is the
        // switcher's list endpoint and none of our business.
        const rest = (req.url ?? '/').split('?')[0]
        if (rest === '' || rest === '/') { next(); return }
        /* The slug becomes a path segment, so the kebab shape is the guard as
           much as the schema: no dots, no separators, nothing to traverse. */
        const m = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)(\/status)?\/?$/.exec(rest)
        // Not one of ours: /api/races/<slug>/result, /archive and
        // /asset/<name> belong to the other plugins on this prefix, so an
        // unrecognized sub-path is handed on rather than 404'd.
        if (!m) { next(); return }
        const [, slug, statusPath] = m
        if (crossSiteBlocked(req, res)) return
        if (!fs.existsSync(path.join(projectRoot, 'races', slug, 'race.json'))) {
          json(res, 404, { error: `no race folder "${slug}" — races/${slug}/race.json is not there` })
          return
        }

        // GET is read-only (loadReview never writes) — answered without
        // touching the lock, so an athlete can still open the review screen
        // while a build/plan/refresh/archive is running for that slug.
        if (!statusPath && req.method === 'GET') {
          try {
            const mod = await raceEdit()
            json(res, 200, await mod.loadReview(projectRoot, slug))
          } catch (e) {
            const message = (e as Error).message || String(e)
            console.error(`[race-edit] ${message}`)
            json(res, 500, { error: message })
          }
          return
        }

        // Everything else here writes race.json (status promotion, or the
        // PUT edit, plus block.json for a block-target edit) — see
        // inFlightSlugs above (PR #23 review round 2, scripts finding
        // "raceEditApi PUT/status unlocked"): must serialize against a
        // concurrent build/plan/refresh/archive/intake on the same slug, not
        // just win a race with `writeJsonAtomic` and lose silently.
        if (!acquireSlugLock(slug, 'edit')) {
          json(res, 409, { error: `${slugLockLabel(slug, 'edit')} for "${slug}" is already running` })
          return
        }
        try {
          const mod = await raceEdit()
          const { writeJsonAtomic } = await import(path.join(projectRoot, 'scripts/lib.mjs')) as {
            writeJsonAtomic: (p: string, data: unknown) => Promise<void>
          }
          const dir = path.join(projectRoot, 'races', slug)
          const at = new Date().toISOString()

          if (statusPath) {
            if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
            const body = await readBody(req)
            if (body === undefined) { json(res, 413, { error: 'request body too large' }); return }
            if (body === null) { json(res, 400, { error: 'bad json' }); return }

            const review = await mod.loadReview(projectRoot, slug)
            const race = review.race as Record<string, unknown>
            const { listRaces } = await import(path.join(projectRoot, 'scripts/race-config.mjs')) as {
              listRaces: (root: string) => Promise<unknown[]>
            }
            const otherActive = mod.otherActiveSlugs(await listRaces(projectRoot), slug)
            const check = mod.validateStatusTransition(race, body, { unresolved: review.unresolved as string[], otherActive })
            if (!check.ok) { json(res, 400, { error: check.errors.join('\n'), errors: check.errors }); return }

            const unresolved = review.unresolved as string[]
            await writeJsonAtomic(path.join(dir, 'race.json'), mod.applyStatus(race, check.status as string, { at, unresolved }))
            json(res, 200, { slug, status: check.status })
            return
          }

          if (req.method !== 'PUT') { res.statusCode = 405; res.end('GET or PUT required'); return }

          const body = await readBody(req)
          if (body === undefined) { json(res, 413, { error: 'request body too large' }); return }
          if (body === null) { json(res, 400, { error: 'bad json' }); return }

          /* The whole review payload, not just race.json: `unresolved_fills`
             may only name a path the folder CURRENTLY declares open, and that
             list includes the GPX-derived holes only loadReview knows about. */
          const review = await mod.loadReview(projectRoot, slug)
          const before = review.race as Record<string, unknown>
          const stationCount = Array.isArray(before.aid_stations) ? before.aid_stations.length : 0
          const shape = mod.validateRaceEdit(body, {
            stationCount,
            unresolved: review.unresolved as string[],
            aidStations: Array.isArray(before.aid_stations) ? before.aid_stations : [],
          })
          if (!shape.ok) { json(res, 400, { error: shape.errors.join('\n'), errors: shape.errors }); return }

          const applied = mod.applyRaceEdit(before, body, { at, currentUnresolved: review.unresolved as string[] })
          const next_ = applied.race
          /* Recomputed, then persisted: the review screen's red list has to be
             a fact about the folder on disk, not something the client
             remembers. A field the human just filled stops being a hole here
             and nowhere else. */
          next_.unresolved = mod.recomputeUnresolved(next_, (before.unresolved as string[]) ?? [])

          const { draftValidationErrors } = await import(path.join(projectRoot, 'scripts/race-intake.mjs')) as {
            draftValidationErrors: (race: unknown, unresolved: string[]) => { errors: string[]; excused: string[] }
          }
          /* Draft rules, not active-race rules: a hole the folder DECLARES is
             still legal here — that is what the review screen is for. A mile
             that runs backwards is not, and never becomes one. */
          const { errors } = draftValidationErrors(next_, next_.unresolved as string[])
          if (errors.length) { json(res, 400, { error: errors.join('\n'), errors }); return }

          if (applied.block_targets) {
            const blockPath = path.join(dir, 'block.json')
            if (!fs.existsSync(blockPath)) {
              json(res, 400, { error: `races/${slug}/block.json does not exist yet — run the plan stage before editing block targets` })
              return
            }
            const block = JSON.parse(fs.readFileSync(blockPath, 'utf8')) as Record<string, unknown>
            await writeJsonAtomic(blockPath, mod.applyBlockTargetsEdit(block, applied.block_targets, { at }))
          }
          await writeJsonAtomic(path.join(dir, 'race.json'), next_)

          // Answer with the same payload a GET would give, so the client never
          // has to guess what its own write did.
          json(res, 200, { ...(await mod.loadReview(projectRoot, slug)), written: applied.written })
        } catch (e) {
          const message = (e as Error).message || String(e)
          console.error(`[race-edit] ${message}`)
          json(res, 500, { error: message })
        } finally {
          releaseSlugLock(slug)
        }
      })
    },
  }
}

// Dev-only middleware: GET /api/race/active answers "which race, and what is
// in it?" for the client — the pointer (config/active-race.json) plus the
// folder it names, merged into one payload. `active: null` is generic mode,
// and it is described just as fully: the goals, the rolling 12-week block and
// the generic plan, so the client never has to re-derive a window the coach
// already computed. Read-only, but it still refuses cross-site callers: the
// reply carries local config a hostile tab has no business reading.
function raceApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  return {
    name: 'trail-train-race-api',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/api/race/active', async (req, res) => {
        if (req.method !== 'GET') { res.statusCode = 405; res.end('GET required'); return }
        if (crossSiteBlocked(req, res)) return
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        try {
          // vite.config.ts can't statically import from scripts/ (it is ESM
          // JS outside the TS project), so the loader is imported per request
          // — same as scripts/facts.mjs in the chat endpoint.
          const { activeRacePayload } = await import(path.join(projectRoot, 'scripts/race-payload.mjs')) as {
            activeRacePayload: (root: string, now?: number) => Promise<Record<string, unknown>>
          }
          res.statusCode = 200
          res.end(JSON.stringify(await activeRacePayload(projectRoot)))
        } catch (e) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: (e as Error).message }))
        }
      })
    },
  }
}

// Dev-only middleware: GET /nutrition.json. The fueling config used to be a
// static file in web/public; tt-yib.2 moved it into the race folder, so it is
// served from the active race — or, with none active, the most recent one —
// and the client's fetch keeps working unchanged.
// Still its own endpoint rather than a field the client reads off
// /api/race/active, which is where it belongs — one fetch, one pointer read,
// and no second way for the two to disagree about which race is being shown.
//
// `?slug=<slug>` pins the read to that folder regardless of the pointer (PR
// #23 review round 2, resilience finding 1): without it, a request that is
// still in flight when a switcher click flips config/active-race.json
// resolves against the NEW pointer instead of the race the caller actually
// meant — the classic "answer arrives, but for a different question" race.
// The client (useNutrition, race/nutrition.ts) always sends it now; the
// pointer-based fallback stays for any caller that doesn't (a bare curl).
function nutritionFile(): Plugin {
  const projectRoot = PROJECT_ROOT
  return {
    name: 'trail-train-nutrition-file',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/nutrition.json', async (req, res) => {
        if (req.method !== 'GET') { res.statusCode = 405; res.end('GET required'); return }
        if (crossSiteBlocked(req, res)) return
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        try {
          const { loadRaceOrMostRecent, loadRaceFolder } = await import(path.join(projectRoot, 'scripts/race-config.mjs')) as {
            loadRaceOrMostRecent: (root: string) => Promise<{ slug: string; nutrition: unknown } | null>
            loadRaceFolder: (root: string, slug: string) => Promise<{ slug: string; nutrition: unknown }>
          }
          const slugParam = new URL(req.url ?? '', 'http://internal').searchParams.get('slug')
          let folder: { slug: string; nutrition: unknown } | null
          if (slugParam != null) {
            const slug = parseSlugParam(slugParam)
            if (!slug) { res.statusCode = 400; res.end(JSON.stringify({ error: 'slug: malformed' })); return }
            folder = await loadRaceFolder(projectRoot, slug).catch(() => null)
          } else {
            folder = await loadRaceOrMostRecent(projectRoot)
          }
          if (!folder?.nutrition) {
            // The nutrition page falls back to its own DEFAULTS, but it should
            // say why rather than quietly showing somebody else's numbers.
            res.statusCode = 404
            res.end(JSON.stringify({ error: 'no race folder carries a nutrition.json' }))
            return
          }
          res.statusCode = 200
          res.end(JSON.stringify(folder.nutrition))
        } catch (e) {
          res.statusCode = 500
          res.end(JSON.stringify({ error: (e as Error).message }))
        }
      })
    },
  }
}

/* ----------------------------- race intake ------------------------------ */

/* Dev-only middleware backing the "New race…" dialog (PRD §8 steps 1-5):
     POST /api/race-intake/build — { slug } → stage 2 (raceBuildApi below).
     POST /api/race-intake/plan — { slug } → stage 3 (racePlanApi below).
     POST /api/race-intake/upload — raw file bytes plus an `X-Filename` header,
       saved under uploadDir() (os.tmpdir(), or a friend's <root>/.trail/uploads);
       answers { name, path } to hand to the intake.
       Raw body rather than multipart on purpose: multipart needs a parser
       dependency, and this endpoint carries exactly one file and no fields.
     POST /api/race-intake — { site_url, extra_urls[], year, uploads[], notes,
       refresh } → SSE progress like /api/refresh, then a final `done` with the
       slug and the unresolved-field list the review dialog works from.
   The intake writes ONLY races/<slug>/: never config/active-race.json, never
   web/public. The draft is inert until a human activates it. */
const UPLOAD_MAX_BYTES = 64 * 1024 * 1024
/* What the intake can actually use. An upload endpoint that accepts anything
   is a file-drop service; this one takes race sources. */
const UPLOAD_EXTS = new Set(['.pdf', '.gpx', '.kml', '.txt', '.html', '.htm'])

/* POST /api/race-intake/build — { slug } → SSE progress, then a final `done`
   carrying scripts/race-build.mjs's result.

   Stage 2 of the intake, and the only half a human can ask for again: it
   validates the folder, matches its aid stations to the course GPX, computes
   sun and rebuilds build/course.json. Deterministic — no agent turn, so no
   cost and no `claude` CLI — but slow enough (a GPX fetch, a 6k-point profile)
   to want the same streamed progress the agent stage has.

   Registered from its OWN plugin, placed BEFORE raceIntakeApi() in the plugins
   array: connect matches middleware by path prefix in registration order, so
   /api/race-intake would otherwise swallow this path the way it would an
   upload. Nothing here touches config/active-race.json — rebuilding a folder
   says nothing about which race the athlete is training for. */
function raceBuildApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* A slug and nothing else; a body bigger than this is not one. */
  const BODY_MAX_BYTES = 64 * 1024

  return {
    name: 'trail-train-race-build-api',
    apply: 'serve',
    configureServer(server) {
      const json = (res: ServerResponse, code: number, payload: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(payload))
      }

      server.middlewares.use('/api/race-intake/build', async (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
        if (crossSiteBlocked(req, res)) return

        const chunks: Buffer[] = []
        let total = 0
        for await (const c of req) {
          total += (c as Buffer).byteLength
          if (total > BODY_MAX_BYTES) { json(res, 413, { error: 'request body too large' }); return }
          chunks.push(c as Buffer)
        }
        let body: { slug?: unknown }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
        catch { json(res, 400, { error: 'bad json' }); return }

        const slug = parseSlugParam(typeof body.slug === 'string' ? body.slug.trim() : '')
        if (!slug) {
          json(res, 400, { error: 'slug: lowercase kebab-case required' })
          return
        }
        if (!fs.existsSync(path.join(projectRoot, 'races', slug, 'race.json'))) {
          json(res, 404, { error: `no race folder "${slug}" — races/${slug}/race.json is not there` })
          return
        }
        // See inFlightSlugs above (PR #23 review round 1 finding 4; round 2
        // finding 3): a build/plan/refresh for the same slug — whichever
        // one — while one is already running is refused rather than started,
        // since any of them can write this same race.json.
        if (overQuota(res)) return
        if (!acquireSlugLock(slug, 'build')) {
          json(res, 409, { error: `${slugLockLabel(slug, 'build')} for "${slug}" is already running` })
          return
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        const send = (event: string, data: unknown) => {
          if (res.writableEnded) return
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        /* The course build is one long quiet stretch of CPU; keep the stream
           warm the way the intake and chat endpoints do. */
        const hb = setInterval(() => send('heartbeat', { t: Date.now() }), 4000)
        /* A disconnect is not an abort: race.json and build/ are written
           atomically and a half-finished build helps nobody. Let it finish. */
        req.on('close', () => { clearInterval(hb) })

        try {
          const { buildRace } = await import(path.join(projectRoot, 'scripts/race-build.mjs')) as {
            buildRace: (opts: Record<string, unknown>) => Promise<{
              slug: string
              dir: string
              unresolved: string[]
              warnings: string[]
              matched: unknown[]
              course: unknown
              sun: unknown
            }>
          }
          const result = await buildRace({
            root: projectRoot,
            slug,
            onProgress: (e: { step: string; status: string; label?: string; message?: string; stream?: string }) => {
              if (e.status === 'log') send('log', { id: e.step, line: e.message ?? '', stream: e.stream })
              else send('step', { id: e.step, status: e.status, label: e.label })
            },
          })
          send('done', {
            ok: true,
            slug: result.slug,
            dir: path.relative(projectRoot, result.dir),
            unresolved: result.unresolved,
            warnings: result.warnings,
            matched: result.matched,
            course: result.course,
            sun: result.sun,
          })
        } catch (e) {
          const message = (e as Error).message || String(e)
          console.error(`[race-build] ${message}`)
          send('error', { message })
          send('done', { ok: false, error: message })
        } finally {
          releaseSlugLock(slug)
          clearInterval(hb)
          if (!res.writableEnded) res.end()
        }
      })
    },
  }
}

/* POST /api/race-intake/plan — { slug } → SSE progress, then a final `done`
   carrying scripts/race-plan.mjs's result.

   Stage 3 of the intake (PRD §8 step 5): one headless agent turn that writes
   the folder's block.json, nutrition.json and the generated half of its
   race.json. Unlike stage 2 this one COSTS — a `claude -p` call against the
   coach model — so it is its own button in the review dialog rather than
   something stage 2 chains into.

   Its own plugin, registered BEFORE raceIntakeApi() for the same reason
   raceBuildApi is: connect matches middleware by path prefix in registration
   order, so /api/race-intake would otherwise swallow this path. Nothing here
   touches config/active-race.json — planning a folder says nothing about which
   race the athlete is training for. */
function racePlanApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* A slug and a flag; a body bigger than this is not one. */
  const BODY_MAX_BYTES = 64 * 1024

  return {
    name: 'trail-train-race-plan-api',
    apply: 'serve',
    configureServer(server) {
      const json = (res: ServerResponse, code: number, payload: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(payload))
      }

      server.middlewares.use('/api/race-intake/plan', async (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
        if (crossSiteBlocked(req, res)) return

        const chunks: Buffer[] = []
        let total = 0
        for await (const c of req) {
          total += (c as Buffer).byteLength
          if (total > BODY_MAX_BYTES) { json(res, 413, { error: 'request body too large' }); return }
          chunks.push(c as Buffer)
        }
        let body: { slug?: unknown; dry_run?: unknown }
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
        catch { json(res, 400, { error: 'bad json' }); return }

        const slug = parseSlugParam(typeof body.slug === 'string' ? body.slug.trim() : '')
        if (!slug) {
          json(res, 400, { error: 'slug: lowercase kebab-case required' })
          return
        }
        if (!fs.existsSync(path.join(projectRoot, 'races', slug, 'race.json'))) {
          json(res, 404, { error: `no race folder "${slug}" — races/${slug}/race.json is not there` })
          return
        }
        const dryRun = body.dry_run === true
        // See inFlightSlugs above (PR #23 review round 1 finding 4; round 2
        // finding 3): shared with build/refresh — it spawns a paid
        // `claude -p` turn AND writes race.json, so it must not overlap
        // with either of them for the same slug, not just with itself.
        if (overQuota(res)) return
        if (!acquireSlugLock(slug, 'plan')) {
          json(res, 409, { error: `${slugLockLabel(slug, 'plan')} for "${slug}" is already running` })
          return
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        const send = (event: string, data: unknown) => {
          if (res.writableEnded) return
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        /* The agent turn is minutes of silence; keep the stream warm the way
           the intake and chat endpoints do. */
        const hb = setInterval(() => send('heartbeat', { t: Date.now() }), 4000)
        /* A disconnect is not an abort: the three files are written atomically
           at the end and a half-planned folder helps nobody. Let it finish —
           the agent turn has already been paid for. */
        req.on('close', () => { clearInterval(hb) })

        try {
          const { planRace } = await import(path.join(projectRoot, 'scripts/race-plan.mjs')) as {
            planRace: (opts: Record<string, unknown>) => Promise<{
              slug: string
              dir: string
              prompt: string
              dryRun: boolean
              wrote: string[]
              unresolved: string[]
              warnings: string[]
              skipped: string[]
              block: unknown
              nutrition: unknown
              race: unknown
              agent: unknown
            }>
          }
          const result = await planRace({
            root: projectRoot,
            slug,
            dryRun,
            onProgress: (e: { step: string; status: string; label?: string; message?: string; stream?: string }) => {
              if (e.status === 'log') send('log', { id: e.step, line: e.message ?? '', stream: e.stream })
              else send('step', { id: e.step, status: e.status, label: e.label })
            },
          })
          send('done', {
            ok: true,
            slug: result.slug,
            dir: path.relative(projectRoot, result.dir),
            dry_run: result.dryRun,
            /* The prompt goes back only on a dry run: on a real run it is a
               few KB the review dialog has no use for. */
            prompt: result.dryRun ? result.prompt : undefined,
            wrote: result.wrote,
            unresolved: result.unresolved,
            warnings: result.warnings,
            kept_user_fields: result.skipped,
            block: result.block,
            nutrition: result.nutrition,
            race: result.race,
            agent: result.agent,
          })
        } catch (e) {
          const message = (e as Error).message || String(e)
          console.error(`[race-plan] ${message}`)
          send('error', { message })
          send('done', { ok: false, error: message })
        } finally {
          releaseSlugLock(slug)
          clearInterval(hb)
          if (!res.writableEnded) res.end()
        }
      })
    },
  }
}

/* Dev-only middleware: re-intake, the "Refresh from sources" half of PRD §8.
     POST /api/race-intake/refresh        — { slug, uploads[], notes, site_url,
       extra_urls } → SSE progress like the other three stage endpoints, then a
       final `done` carrying the diff. This is the expensive one: it runs stage
       1 (one agent turn) and stage 3 (another) into races/<slug>/.refresh/.
     GET  /api/races/:slug/refresh        — the diff waiting for review, or 404
       when there is none.
     POST /api/races/:slug/refresh/accept — apply the merge, delete the shadow.
     POST /api/races/:slug/refresh/reject — delete the shadow. Nothing else.

   The live folder is not written until accept, which is scripts/race-refresh.mjs's
   guarantee and not this middleware's: everything here does is route, guard the
   slug and stream. Nothing touches config/active-race.json — a race being
   refreshed is still the race the athlete is training for.

   TWO mounts, one plugin, and the registration order matters twice over:
   /api/race-intake/refresh must be registered before raceIntakeApi (connect
   matches by path prefix in registration order, so /api/race-intake would
   otherwise swallow it), and /api/races/<slug>/refresh before raceSwitchApi,
   whose GET /api/races answers the race LIST for anything on that prefix. */
function raceRefreshApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* A slug, a note and a handful of upload paths; a body bigger than this is
     not one. */
  const BODY_MAX_BYTES = 1024 * 1024
  /* The same pin raceIntakeApi puts on upload paths: a POST must not be able
     to name any file on the disk for the intake to copy into a race folder. */
  const insideSafeRoot = uploadReadable(projectRoot)

  type RefreshMod = {
    runRefresh: (opts: Record<string, unknown>) => Promise<{ slug: string; dir: string; shadow: string; diff: Record<string, unknown> }>
    readRefresh: (root: string, slug: string) => Promise<Record<string, unknown> | null>
    acceptRefresh: (opts: Record<string, unknown>) => Promise<{ slug: string; wrote: string[]; sources: string | null; conflicts: unknown[] }>
    rejectRefresh: (opts: Record<string, unknown>) => Promise<{ slug: string; removed: boolean }>
  }

  return {
    name: 'trail-train-race-refresh-api',
    apply: 'serve',
    configureServer(server) {
      const json = (res: ServerResponse, code: number, payload: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(payload))
      }
      const refreshMod = () =>
        // vite.config.ts can't statically import from scripts/ (ESM JS outside
        // the TS project), so the module is imported per request.
        import(path.join(projectRoot, 'scripts/race-refresh.mjs')) as Promise<RefreshMod>
      const readBody = async (req: IncomingMessage): Promise<Record<string, unknown> | null | undefined> => {
        const chunks: Buffer[] = []
        let total = 0
        for await (const c of req) {
          total += (c as Buffer).byteLength
          if (total > BODY_MAX_BYTES) return undefined
          chunks.push(c as Buffer)
        }
        try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown> }
        catch { return null }
      }
      // The route match on the review mount below already proves its slug
      // kebab-shaped; this also covers the body-supplied slug on the run
      // endpoint, which has not been validated yet when it calls this.
      const raceExists = (slug: string) =>
        parseSlugParam(slug) !== null && fs.existsSync(path.join(projectRoot, 'races', slug, 'race.json'))

      /* ---- the run: POST /api/race-intake/refresh ---- */
      server.middlewares.use('/api/race-intake/refresh', async (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
        if (crossSiteBlocked(req, res)) return

        const body = await readBody(req)
        if (body === undefined) { json(res, 413, { error: 'request body too large' }); return }
        if (body === null) { json(res, 400, { error: 'bad json' }); return }

        const slug = parseSlugParam(typeof body.slug === 'string' ? body.slug.trim() : '')
        if (!slug) { json(res, 400, { error: 'slug: lowercase kebab-case required' }); return }
        if (!raceExists(slug)) {
          json(res, 404, { error: `no race folder "${slug}" — races/${slug}/race.json is not there` })
          return
        }
        const uploads: { name: string; path: string }[] = []
        for (const u of Array.isArray(body.uploads) ? body.uploads : []) {
          const up = (u ?? {}) as { name?: unknown; path?: unknown }
          if (typeof up.path !== 'string' || !up.path) { json(res, 400, { error: 'uploads[].path: string required' }); return }
          const file = resolveUpload(projectRoot, up.path)
          if (!insideSafeRoot(file)) {
            json(res, 400, { error: `uploads[].path must be a file from /api/race-intake/upload${FRIEND ? '' : ' (or inside the project)'}: ${up.path}${USED_UPLOAD}` })
            return
          }
          uploads.push({ name: typeof up.name === 'string' && up.name ? path.basename(up.name) : path.basename(up.path), path: file })
        }
        const siteUrl = typeof body.site_url === 'string' && /^https?:\/\/\S+$/i.test(body.site_url.trim())
          ? body.site_url.trim()
          : null
        const extraUrls = Array.isArray(body.extra_urls)
          ? body.extra_urls.filter((u): u is string => typeof u === 'string' && /^https?:\/\/\S+$/i.test(u))
          : []
        const notes = typeof body.notes === 'string' ? body.notes.slice(0, 8000) : ''
        const skipPlan = body.skip_plan === true

        // See inFlightSlugs above (PR #23 review round 1 finding 4; round 2
        // finding 3): shared with build/plan — a refresh spawns two paid
        // `claude -p` turns and its accept step writes race.json, so it must
        // not overlap with a build or plan on the same slug either.
        if (overQuota(res)) return
        if (!acquireSlugLock(slug, 'refresh')) {
          json(res, 409, { error: `${slugLockLabel(slug, 'refresh')} for "${slug}" is already running` })
          return
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        const send = (event: string, data: unknown) => {
          if (res.writableEnded) return
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        /* Two agent turns and a fetch pass: minutes of silence, so keep the
           stream warm the way the intake and chat endpoints do. */
        const hb = setInterval(() => send('heartbeat', { t: Date.now() }), 4000)
        /* A disconnect is not an abort. The agent turns are paid for either
           way and everything lands in .refresh/, where the dialog finds it
           again through GET /api/races/:slug/refresh. */
        req.on('close', () => { clearInterval(hb) })

        try {
          const { runRefresh } = await refreshMod()
          const result = await runRefresh({
            root: projectRoot,
            slug,
            siteUrl,
            extraUrls,
            uploads,
            notes,
            skipPlan,
            onProgress: (e: { step: string; status: string; label?: string; message?: string; stream?: string }) => {
              if (e.status === 'log') send('log', { id: e.step, line: e.message ?? '', stream: e.stream })
              else send('step', { id: e.step, status: e.status, label: e.label })
            },
          })
          send('done', {
            ok: true,
            slug: result.slug,
            shadow: path.relative(projectRoot, result.shadow),
            diff: result.diff,
          })
        } catch (e) {
          const message = (e as Error).message || String(e)
          console.error(`[race-refresh] ${message}`)
          send('error', { message })
          send('done', { ok: false, error: message })
        } finally {
          discardUploads(projectRoot, uploads.map((u) => u.path))
          releaseSlugLock(slug)
          clearInterval(hb)
          if (!res.writableEnded) res.end()
        }
      })

      /* ---- the review: /api/races/:slug/refresh[/accept|/reject] ---- */
      server.middlewares.use('/api/races', async (req, res, next) => {
        const rest = (req.url ?? '/').split('?')[0]
        const m = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)\/refresh(\/accept|\/reject)?\/?$/.exec(rest)
        // Anything else on this prefix belongs to another plugin (the list,
        // the review edit, the result, the hero asset) — hand it straight on.
        if (!m) { next(); return }
        const [, slug, action] = m
        if (crossSiteBlocked(req, res)) return
        if (!raceExists(slug)) {
          json(res, 404, { error: `no race folder "${slug}" — races/${slug}/race.json is not there` })
          return
        }

        try {
          const mod = await refreshMod()
          if (!action) {
            if (req.method !== 'GET') { res.statusCode = 405; res.end('GET required'); return }
            const pending = await mod.readRefresh(projectRoot, slug)
            if (!pending) { json(res, 404, { error: `no refresh waiting for ${slug}` }); return }
            json(res, 200, pending)
            return
          }
          if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
          // accept rewrites race/block/nutrition + course files and reject
          // deletes the shadow: both must serialize against a running build,
          // plan, refresh or edit on this slug — and against each other (a
          // double-clicked Accept would otherwise interleave two applies).
          if (!acquireSlugLock(slug, 'refresh-review')) {
            json(res, 409, { error: `${slugLockLabel(slug, 'refresh-review')} for "${slug}" is already running` })
            return
          }
          try {
            if (action === '/reject') {
              json(res, 200, await mod.rejectRefresh({ root: projectRoot, slug }))
              return
            }
            json(res, 200, await mod.acceptRefresh({ root: projectRoot, slug }))
          } finally {
            releaseSlugLock(slug)
          }
        } catch (e) {
          const message = (e as Error).message || String(e)
          console.error(`[race-refresh] ${message}`)
          // "no refresh waiting" is the client asking about something that is
          // not there, not a server fault.
          json(res, /no refresh waiting/.test(message) ? 404 : 500, { error: message })
        }
      })
    },
  }
}

function raceIntakeApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* The intake call takes absolute upload paths from the client, so pin them
     to the dirs the upload endpoint writes to (plus the repo, for a file the
     owner already keeps in the project). Without this, a POST could ask the
     server to copy any file on the disk into a race folder. */
  const insideSafeRoot = uploadReadable(projectRoot)

  const readBody = async (req: IncomingMessage, limit: number): Promise<Buffer | null> => {
    const chunks: Buffer[] = []
    let total = 0
    for await (const c of req) {
      total += (c as Buffer).byteLength
      if (total > limit) return null
      chunks.push(c as Buffer)
    }
    return Buffer.concat(chunks)
  }

  return {
    name: 'trail-train-race-intake-api',
    apply: 'serve',
    configureServer(server) {
      const json = (res: ServerResponse, code: number, payload: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(payload))
      }

      // Uploads nothing ever used (a closed dialog, a killed backend).
      if (FRIEND) sweepUploads(uploadDir(projectRoot))

      // Registered BEFORE /api/race-intake: connect matches by prefix in
      // registration order, so the intake handler never sees an upload.
      server.middlewares.use('/api/race-intake/upload', async (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
        if (crossSiteBlocked(req, res)) return
        const raw = String(req.headers['x-filename'] ?? '')
        // basename first, then a character whitelist: neither alone stops
        // "..%2f..%2fetc%2fpasswd" from becoming a path once decoded
        const name = path.basename(decodeURIComponent(raw)).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
        if (!name || name.startsWith('.')) { json(res, 400, { error: 'X-Filename header with a plain file name required' }); return }
        const ext = path.extname(name).toLowerCase()
        if (!UPLOAD_EXTS.has(ext)) {
          json(res, 415, { error: `${ext || 'that file type'} is not an intake source — expected one of ${[...UPLOAD_EXTS].join(', ')}` })
          return
        }
        const body = await readBody(req, UPLOAD_MAX_BYTES)
        if (body === null) { json(res, 413, { error: `upload exceeds ${UPLOAD_MAX_BYTES / (1024 * 1024)} MB` }); return }
        if (body.byteLength === 0) { json(res, 400, { error: 'empty upload' }); return }
        try {
          // One dir per upload: two manuals named manual.pdf must not collide,
          // and the intake copies out of here rather than moving.
          if (FRIEND) {
            // no await from here to the write, so two uploads cannot both fit
            sweepUploads(uploadDir(projectRoot))
            if (uploadsBytes(uploadDir(projectRoot)) + body.byteLength > FRIEND_UPLOADS_MAX_BYTES) {
              json(res, 413, { error: `your uploads are full (${FRIEND_UPLOADS_MAX_BYTES / (1024 * 1024)} MB of unused files) — run the intake with the files already added, or try again in an hour` })
              return
            }
          }
          if (overQuota(res, body.byteLength)) return
          const dir = fs.mkdtempSync(path.join(uploadDir(projectRoot), 'trail-train-intake-upload-'))
          const dest = path.join(dir, name)
          fs.writeFileSync(dest, body)
          json(res, 200, { name, path: FRIEND ? path.relative(projectRoot, dest) : dest, bytes: body.byteLength })
        } catch (e) {
          json(res, 500, { error: `could not save the upload: ${(e as Error).message}` })
        }
      })

      server.middlewares.use('/api/race-intake', async (req, res) => {
        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }
        if (crossSiteBlocked(req, res)) return
        const raw = await readBody(req, 1024 * 1024)
        if (raw === null) { json(res, 413, { error: 'request body too large' }); return }
        let body: {
          site_url?: string
          extra_urls?: unknown
          year?: unknown
          uploads?: unknown
          notes?: unknown
          refresh?: unknown
          slug?: unknown
        }
        try { body = JSON.parse(raw.toString('utf8') || '{}') }
        catch { json(res, 400, { error: 'bad json' }); return }

        const siteUrl = String(body.site_url ?? '').trim()
        if (!/^https?:\/\/\S+$/i.test(siteUrl)) { json(res, 400, { error: 'site_url: an http(s) URL is required' }); return }
        const year = String(body.year ?? '').trim()
        if (!/^\d{4}$/.test(year)) { json(res, 400, { error: 'year: a 4-digit edition year is required' }); return }
        const extraUrls = Array.isArray(body.extra_urls)
          ? body.extra_urls.filter((u): u is string => typeof u === 'string' && /^https?:\/\/\S+$/i.test(u))
          : []
        const uploads: { name: string; path: string }[] = []
        for (const u of Array.isArray(body.uploads) ? body.uploads : []) {
          const up = (u ?? {}) as { name?: unknown; path?: unknown }
          if (typeof up.path !== 'string' || !up.path) { json(res, 400, { error: 'uploads[].path: string required' }); return }
          const file = resolveUpload(projectRoot, up.path)
          if (!insideSafeRoot(file)) {
            json(res, 400, { error: `uploads[].path must be a file from /api/race-intake/upload${FRIEND ? '' : ' (or inside the project)'}: ${up.path}${USED_UPLOAD}` })
            return
          }
          uploads.push({ name: typeof up.name === 'string' && up.name ? path.basename(up.name) : path.basename(up.path), path: file })
        }
        const notes = typeof body.notes === 'string' ? body.notes.slice(0, 8000) : ''
        const refresh = body.refresh === true
        // Optional: the folder to write, when the caller already knows it (a
        // re-intake of an existing race). Checked before the agent runs.
        const rawSlugHint = typeof body.slug === 'string' && body.slug ? body.slug : null
        const slugHint = rawSlugHint ? parseSlugParam(rawSlugHint) : null
        if (rawSlugHint && !slugHint) {
          json(res, 400, { error: 'slug: lowercase kebab-case required' })
          return
        }
        // See inFlightSlugs above (PR #23 review round 1 finding 4; round 2
        // findings 2 and 3): a second intake for the same target while one
        // is already running is refused rather than started (it spawns a
        // paid `claude -p` turn). A brand-new race has no slug yet, so the
        // (normalized) site_url stands in for it — a trivially different URL
        // for the same event is still "the same target". slugHint, when
        // given, both replaces the URL key (an exact re-intake target beats
        // a URL guess) AND additionally takes the shared per-slug lock, so
        // this run is also mutually exclusive with a concurrent build/plan/
        // refresh on that folder, not just with another intake of it.
        if (overQuota(res)) return
        const intakeTargetKey = `intake:${slugHint ?? normalizeUrlForLock(siteUrl)}`
        if (inFlightSlugs.has(intakeTargetKey)) {
          json(res, 409, { error: `an intake for "${slugHint ?? siteUrl}" is already running` })
          return
        }
        if (slugHint && !acquireSlugLock(slugHint, 'intake')) {
          json(res, 409, { error: `${slugLockLabel(slugHint, 'intake')} for "${slugHint}" is already running` })
          return
        }
        inFlightSlugs.add(intakeTargetKey)

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        const send = (event: string, data: unknown) => {
          if (res.writableEnded) return
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
        // The intake's own steps are slow and quiet (a fetch pass, a PDF
        // render, one long agent turn), so keep the stream warm the way the
        // chat endpoint does or a proxy/browser can time the request out.
        const hb = setInterval(() => send('heartbeat', { t: Date.now() }), 4000)
        /* A disconnect is NOT an abort: the agent run is already in flight and
           a half-written cache helps nobody. The run finishes and the draft
           lands in races/<slug>/, where the dialog will find it. */
        req.on('close', () => { clearInterval(hb) })

        try {
          const { runIntake } = await import(path.join(projectRoot, 'scripts/race-intake.mjs')) as {
            runIntake: (opts: Record<string, unknown>) => Promise<{
              slug: string
              dir: string
              unresolved: string[]
              warnings: string[]
              race: { aid_stations?: unknown[] }
              agent: Record<string, unknown>
            }>
          }
          const result = await runIntake({
            root: projectRoot,
            siteUrl,
            extraUrls,
            year,
            uploads,
            notes,
            refresh,
            slugHint,
            onProgress: (e: { step: string; status: string; label?: string; message?: string; stream?: string }) => {
              if (e.status === 'log') send('log', { id: e.step, line: e.message ?? '', stream: e.stream })
              else send('step', { id: e.step, status: e.status, label: e.label })
            },
          })
          send('done', {
            ok: true,
            slug: result.slug,
            dir: path.relative(projectRoot, result.dir),
            aid_stations: result.race.aid_stations?.length ?? 0,
            unresolved: result.unresolved,
            warnings: result.warnings,
            agent: result.agent,
          })
        } catch (e) {
          // runIntake rejects with a sentence meant for a human — the shared
          // classifier in scripts/agent-run.mjs has already turned an expired
          // sign-in or a spent usage limit into what to do about it.
          const message = (e as Error).message || String(e)
          console.error(`[race-intake] ${message}`)
          send('error', { message })
          send('done', { ok: false, error: message })
        } finally {
          discardUploads(projectRoot, uploads.map((u) => u.path))
          inFlightSlugs.delete(intakeTargetKey)
          if (slugHint) releaseSlugLock(slugHint)
          clearInterval(hb)
          if (!res.writableEnded) res.end()
        }
      })
    },
  }
}

// Dev-only middleware: GET /course.json and GET /crew-base.json. Both used to
// be static files in web/public; tt-yib.5 made them per-race generated output
// (races/<slug>/build/, written by scripts/build-course.mjs), so they are read
// from the active race — or, with none active, the most recent one — and the
// client's fetches keep working unchanged. Same shape as nutritionFile().
//
// `?slug=<slug>` pins the read to that folder, same reason and same client
// convention as nutritionFile() above: `loadRaceOrMostRecent` re-reads the
// mutable pointer file on every call, so a course.json request left in flight
// across a race switch used to resolve against whichever folder the pointer
// named by the time this handler's own await finally got to it — not the one
// the caller's `viewing` slug was fetched for. That mismatched response then
// got cached under the ORIGINAL (correct) slug's offline key (useRaceData.ts),
// silently poisoning it with the other race's course until the next online
// fetch happened to overwrite it — PR #23 review round 2, resilience finding
// 1 (a trained race's header paired with a browsed race's aid stations once
// offline). Pinning the read to an explicit slug closes the race outright:
// the response can no longer depend on when the pointer happened to change.
function courseFiles(): Plugin {
  const projectRoot = PROJECT_ROOT
  const serve = (name: 'course.json' | 'crew-base.json') =>
    async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== 'GET') { res.statusCode = 405; res.end('GET required'); return }
      if (crossSiteBlocked(req, res)) return
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Cache-Control', 'no-store')
      try {
        const { loadRaceOrMostRecent, raceDir } = await import(path.join(projectRoot, 'scripts/race-config.mjs')) as {
          loadRaceOrMostRecent: (root: string) => Promise<{ slug: string; dir: string } | null>
          raceDir: (root: string, slug: string) => string
        }
        const slugParam = new URL(req.url ?? '', 'http://internal').searchParams.get('slug')
        let folder: { slug: string; dir: string } | null
        if (slugParam != null) {
          const slug = parseSlugParam(slugParam)
          if (!slug) { res.statusCode = 400; res.end(JSON.stringify({ error: 'slug: malformed' })); return }
          folder = { slug, dir: raceDir(projectRoot, slug) }
        } else {
          folder = await loadRaceOrMostRecent(projectRoot)
        }
        if (!folder) {
          // Generic mode with no race folders at all: 404 is what the client's
          // `missing` path already means ("not generated yet"), not an error.
          res.statusCode = 404
          res.end(JSON.stringify({ error: 'no race folder under races/' }))
          return
        }
        let body: string
        try {
          body = await fs.promises.readFile(path.join(folder.dir, 'build', name), 'utf8')
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
          // crew-base.json is ONLY written when the folder has a
          // crew.private.json (PR #23 review round 1, draft finding 13) — a
          // fresh intake never has one, so its absence is the ordinary "this
          // race has no crew info" case, not a build the athlete forgot to
          // run. course.json's absence stays a 404 (that really is "not
          // built yet" and drives the client's own empty state), but
          // crew-base.json answers with an empty, valid payload so it does
          // not read as a server error in the console on every render.
          if (name === 'crew-base.json') {
            res.statusCode = 200
            res.end(JSON.stringify({}))
            return
          }
          res.statusCode = 404
          res.end(JSON.stringify({
            error: `races/${folder.slug}/build/${name} has not been generated — ${FRIEND ? ASK_OWNER : `run \`npm run course:build -- --race ${folder.slug}\``}`,
          }))
          return
        }
        res.statusCode = 200
        res.end(body)
      } catch (e) {
        res.statusCode = 500
        res.end(JSON.stringify({ error: (e as Error).message }))
      }
    }
  return {
    name: 'trail-train-course-files',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/course.json', serve('course.json'))
      server.middlewares.use('/crew-base.json', serve('crew-base.json'))
    },
  }
}

/* ------------------------------------------------------------------ */
/*  Single-file build for the crew export (PRD v2 §5, bead tt-cv1b0.7). */
/*                                                                     */
/*  The crew page is a second entry (crew.html) that has to leave the  */
/*  build as ONE file: it is written into races/<slug>/build/ by       */
/*  scripts/crew-export.mjs, AirDropped to a crew chief, and opened    */
/*  from a phone in a canyon. A sibling assets/ folder would not       */
/*  survive that trip, and a font or preconnect URL would hang the     */
/*  paint offline.                                                     */
/*                                                                     */
/*  Rather than take vite-plugin-singlefile as a dependency (the bead  */
/*  says no new deps), this inlines the emitted JS/CSS itself and      */
/*  then THROWS if anything in the HTML still points at an emitted     */
/*  asset or an http(s) URL. A silently half-inlined crew sheet would  */
/*  look fine on the laptop that built it and be blank in the field,   */
/*  so the failure has to happen at build time, loudly.                */
/*                                                                     */
/*  Only vite.crew.config.ts uses it. The main `npm run build` emits   */
/*  crew.html the ordinary way (second entry, shared chunks), which is */
/*  what keeps the crew page type-checked and bundled by the normal    */
/*  build even when nobody exports.                                    */
/* ------------------------------------------------------------------ */
/* Dev-only middleware: POST /api/races/:slug/crew-export (PRD v2 §5).

   Runs scripts/crew-export.mjs for the folder with the planner's LIVE knobs
   in the request body — the same fatigue/calibration/restraint/goal/stop
   values the athlete has on screen — writes races/<slug>/build/crew-<date>.html
   and streams the same bytes straight back as a download. One press, one file,
   identical to what the CLI writes.

   The body is the knobs and nothing else; anything unrecognised in it is
   dropped by sanitizeKnobs, so a hand-rolled POST cannot reach into the
   exporter. The response is text/html with a Content-Disposition filename,
   which is what lets the button hand the browser a real download instead of
   navigating the app away to a 150 KB page.

   Registered inside the /api/races prefix group (see the plugins array): the
   switcher's list endpoint answers every GET it sees, so each deeper
   /api/races/<slug>/... route has to be given the request first.

   It takes the shared per-slug lock ('crew-export'): the export reads the
   folder's build/course.json, and a build rewriting that file underneath it
   would export a sheet half from one course and half from another. Nothing
   here writes race.json. */
function crewExportApi(): Plugin {
  const projectRoot = PROJECT_ROOT
  /* Seven knobs and a handful of per-station stop overrides. */
  const BODY_MAX_BYTES = 64 * 1024

  type CrewExportMod = {
    crewExport: (
      root: string,
      slug: string,
      opts: { knobs?: unknown },
    ) => Promise<{ html: string; outPath: string; bytes: number; filename: string }>
  }

  return {
    name: 'trail-train-crew-export-api',
    apply: 'serve',
    configureServer(server) {
      const json = (res: ServerResponse, code: number, payload: unknown) => {
        res.statusCode = code
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(payload))
      }

      server.middlewares.use('/api/races', async (req, res, next) => {
        const m = /^\/([^/?]+)\/crew-export(?:\?.*)?$/.exec(req.url ?? '')
        if (!m) { next(); return }
        if (crossSiteBlocked(req, res)) return
        const slug = parseSlugParam(m[1])
        if (!slug) { json(res, 400, { error: 'slug: lowercase kebab-case required' }); return }
        if (req.method !== 'POST') { res.statusCode = 405; res.end('POST required'); return }

        const chunks: Buffer[] = []
        let total = 0
        for await (const c of req) {
          total += (c as Buffer).byteLength
          if (total > BODY_MAX_BYTES) { json(res, 413, { error: 'request body too large' }); return }
          chunks.push(c as Buffer)
        }
        let knobs: unknown
        try { knobs = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
        catch { json(res, 400, { error: 'bad json' }); return }

        if (overQuota(res)) return
        if (!acquireSlugLock(slug, 'crew-export')) {
          json(res, 409, { error: `${slugLockLabel(slug, 'crew-export')} for "${slug}" is already running` })
          return
        }
        try {
          const { crewExport } = await import(
            path.join(projectRoot, 'scripts/crew-export.mjs')
          ) as CrewExportMod
          const out = await crewExport(projectRoot, slug, { knobs })
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`)
          // The sheet is a snapshot of knobs that change on the next slider
          // drag — nothing downstream may keep it.
          res.setHeader('Cache-Control', 'no-store')
          // Where it also landed, so the client can say so without guessing.
          res.setHeader('X-Crew-Export-Path', path.relative(projectRoot, out.outPath))
          res.end(out.html)
        } catch (e) {
          const code = (e as { code?: string }).code
          const status =
            code === 'not_found' ? 404
            : code === 'no_course' || code === 'no_fit' ? 409
            : code === 'too_big' ? 507
            : 500
          const message = (e as Error).message || String(e)
          console.error(`[crew-export] ${message}`)
          json(res, status, { error: message, code: code ?? null })
        } finally {
          releaseSlugLock(slug)
        }
      })
    },
  }
}

export function inlineSingleFile(): Plugin {
  // `</script` is the ONLY sequence that can end a script element early, so
  // it is the only one that has to be neutralised in inlined JS. Inside a
  // JS string literal `<\/script` is the same string; inside a comment or a
  // regex it is inert either way.
  const safeScript = (code: string) => code.replace(/<\/script/gi, '<\\/script')
  const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  return {
    name: 'trail-train-inline-single-file',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const inlined = new Set<string>()
      for (const [name, asset] of Object.entries(bundle)) {
        if (asset.type !== 'asset' || !name.endsWith('.html')) continue
        let html = String(asset.source)

        for (const [key, out] of Object.entries(bundle)) {
          if (out.type === 'chunk' && key.endsWith('.js')) {
            const tag = new RegExp(`<script[^>]*\\bsrc=["'][^"']*${escapeRe(key)}["'][^>]*></script>`, 'g')
            if (!tag.test(html)) continue
            html = html.replace(tag, `<script type="module">${safeScript(out.code)}</script>`)
            inlined.add(key)
          } else if (out.type === 'asset' && key.endsWith('.css')) {
            const tag = new RegExp(`<link[^>]*\\bhref=["'][^"']*${escapeRe(key)}["'][^>]*>`, 'g')
            if (!tag.test(html)) continue
            html = html.replace(tag, `<style>${String(out.source)}</style>`)
            inlined.add(key)
          }
        }
        // modulepreload hints point at chunks that are no longer separate files
        html = html.replace(/<link[^>]*\brel=["']modulepreload["'][^>]*>\s*/g, '')

        // What the file still POINTS AT — attribute targets and CSS url()s,
        // not any mention of a filename (the shell's own comments name its
        // sources, and a substring check reads those as references).
        const targets = [
          ...html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)["']/g),
          ...html.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/g),
        ].map((m) => m[1].trim()).filter((v) => !v.startsWith('data:') && !v.startsWith('#'))

        const leftover = targets.filter((t) =>
          Object.keys(bundle).some((k) => k !== name && (t === k || t.endsWith(`/${k}`))))
        if (leftover.length > 0) {
          this.error(`${name} still points at emitted assets after inlining: ${leftover.join(', ')}`)
        }
        const external = targets.filter((t) => /^(?:https?:)?\/\//i.test(t))
        if (external.length > 0) {
          this.error(`${name} must not reference the network: ${external.join(', ')}`)
        }
        asset.source = html
      }
      // Drop what is now embedded so the build directory holds ONE file.
      for (const key of inlined) delete bundle[key]
    },
  }
}

export default defineConfig({
  // raceBuildApi and racePlanApi BEFORE raceIntakeApi: connect matches by path
  // prefix in registration order, and /api/race-intake would otherwise swallow
  // /api/race-intake/build and /api/race-intake/plan. raceSwitchApi sits
  // before raceApi for the same reason (/api/race/activate vs
  // /api/race/active) — connect's own boundary check makes that safe either
  // way, but the order says the intent. raceResultApi, raceAssetApi and
  // Everything before raceSwitchApi is NOT cosmetic: /api/races/<slug>,
  // /api/races/<slug>/status, /api/races/<slug>/result,
  // /api/races/<slug>/tracker, /api/races/<slug>/refresh and
  // /api/races/<slug>/asset/<name> are all under /api/races, and the list
  // endpoint answers every GET it sees, so each has to be given the request
  // first. They all call next() for a path that is not theirs, which is what
  // lets them share one prefix in any order.
  // raceRefreshApi is also why it sits ahead of raceIntakeApi: its other mount
  // is /api/race-intake/refresh, which the intake's own prefix would swallow.
  // raceTrackerApi (/api/races/<slug>/tracker) and crewExportApi
  // (/api/races/<slug>/crew-export) join that same group — two more
  // /api/races routes that the list endpoint would otherwise answer.
  // trackerFixtureApi is first and owns a prefix nothing else touches
  // (/__fixtures__/trackers); under TRAIL_TEST_FIXTURES=1 it has to be ahead
  // of Vite's own SPA fallback, which would otherwise answer a fixture
  // request with index.html.
  // raceCreateApi is the only one mounted on the BARE prefix: POST /api/races
  // (the tune-up quick form) has to be given the request before raceSwitchApi,
  // whose list endpoint answers — or 405s — every method it sees there. It
  // hands on everything else, so the slug-path plugins above are unaffected by
  // where it sits among them.
  // missingSnapshot404 is last on purpose: a root-level *.json nobody above
  // answered, and that is not in publicDir, is a 404 (see its note).
  // backendToken guards the HTTP server itself (see its note); friendStaticGuard
  // is the first middleware: on a friend's backend it has to see every request
  // before any other plugin's or Vite's own (see its note).
  plugins: [backendToken(), friendStaticGuard(), gatedFlag(), react(), trackerFixtureApi(), refreshApi(), chatApi(), settingsApi(), calendarSyncApi(), raceResultApi(), raceTrackerApi(), crewExportApi(), raceAssetApi(), raceRefreshApi(), raceEditApi(), raceCreateApi(), raceSwitchApi(), raceApi(), nutritionFile(), courseFiles(), raceBuildApi(), racePlanApi(), raceIntakeApi(), missingSnapshot404()],
  // The snapshots the dashboard fetches statically (/strava.json, /state.json,
  // /oura.json, /coach.json, …) live in web/public, so the static side has to
  // follow TRAIL_PROJECT_ROOT exactly like the API side does — otherwise a
  // Playwright run pointed at a temp root would still serve the developer's
  // real snapshots to the page. Identical to vite's default (<root>/public)
  // whenever the variable is unset.
  publicDir: path.join(PROJECT_ROOT, 'web', 'public'),
  // A friend's backend has its own dependency cache (TRAIL_VITE_CACHE_DIR,
  // above); everyone else keeps Vite's default.
  ...(VITE_CACHE_DIR ? { cacheDir: VITE_CACHE_DIR } : {}),
  // Two entries. index.html is the app; crew.html is the crew export's shell
  // (PRD v2 §5) — built here so `npm run build` type-checks and bundles it
  // like everything else, and built AGAIN as one inlined file by
  // vite.crew.config.ts when an export actually needs a shell.
  build: {
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        crew: path.resolve(__dirname, 'crew.html'),
      },
    },
  },
  // Fixed, memorable, deliberately unusual port. The 5173 default collides
  // with every other Vite project on the machine, and a colliding neighbor
  // silently claims the port so this app hops to 5174+ — which breaks the
  // Trail Train.app launcher's health check and any bookmark. strictPort makes a
  // genuine conflict fail LOUDLY instead of hopping; if 38100 is ever taken,
  // something is actually wrong. Behind the accounts gate the gate owns 38100
  // and hands each backend its own TRAIL_PORT (PORT above); strictPort holds
  // there too.
  server: {
    port: PORT,
    strictPort: true,
    // `host` stays unset: loopback-only by default, and `npx vite --host`
    // is the deliberate opt-in (README → "Race day on your phone").
    //
    // Vite's own Host-header check already accepts bare IPs, so a LAN
    // address needs nothing here; a NAME (trail-train.local) does, and only
    // the ones TRAIL_ALLOWED_ORIGINS already named get it. Omitted entirely
    // when the list is empty so the default config is byte-identical.
    ...(ALLOWED_HOSTS.size > 0 ? { allowedHosts: [...ALLOWED_HOSTS] } : {}),
    // A friend's backend serves only the app, never the checkout's data
    // (FRIEND_FS above), and watches only the app's code and config — not
    // the owner's files, whose changes Vite would otherwise announce to the
    // friend's page by name (backend-env.ts friendWatchIgnored). Omitted for
    // everyone else: Vite's defaults.
    ...(FRIEND ? { fs: FRIEND_FS, watch: { ignored: [friendWatchIgnored(__dirname)] } } : {}),
  },
  preview: { port: PORT, strictPort: true },
})
