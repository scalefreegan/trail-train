// The backend environment variables the accounts gate sets
// (docs/PRD-accounts.md, "Backend environment") that web/vite.config.ts reads
// itself, plus the rules every backend shares about WHOSE backend it is. They
// live in their own file so they can be unit-tested — scripts/*.test.mjs
// import this file directly, and vite.config.ts cannot be imported outside
// vite — and so that vite.config.ts (statically) and scripts/ (through Node's
// type stripping, as scripts/race-config.mjs already does for web/src) use
// ONE copy of each rule. The caller passes the environment in; nothing here
// prints or caches.

import fs from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'

/** The port the app has always been pinned to (see `server` in vite.config.ts). */
export const DEFAULT_PORT = 38100

/**
 * TRAIL_PORT: the port vite listens on. The gate owns 38100 and starts each
 * person's backend on a port of its own; unset, it is 38100 as before.
 * Anything but a whole number from 1 to 65535 is ignored with a warning — a
 * typo must not become a different, silently chosen port, and strictPort
 * still makes a taken one fail loudly.
 */
export function parsePort(raw: string | undefined): { port: number; warning: string | null } {
  const spec = (raw ?? '').trim()
  if (!spec) return { port: DEFAULT_PORT, warning: null }
  const n = /^\d+$/.test(spec) ? Number(spec) : NaN
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return { port: n, warning: null }
  return {
    port: DEFAULT_PORT,
    warning: `[dev-api] ignoring TRAIL_PORT="${spec}" — it must be a whole number from 1 to 65535; using ${DEFAULT_PORT}`,
  }
}

/**
 * TRAIL_GATED: true when this backend runs behind the gate, so the UI can
 * offer "Connect" buttons and an account menu instead of terminal
 * instructions nobody reaching it over the tailnet can follow. Exactly "1",
 * like TRAIL_FAKE_SYNC; anything else is today's ungated app.
 */
export function parseGated(raw: string | undefined): boolean {
  return (raw ?? '').trim() === '1'
}

/**
 * TRAIL_VITE_CACHE_DIR: Vite's dependency cache for this backend. The gate
 * gives each friend's backend its own, so two dev servers never re-optimize
 * one directory at once (which leaves open pages on stale chunk hashes).
 * Unset or blank: Vite's default, as always. A relative value is ignored
 * with a warning — resolved against vite's cwd it would land in the shared
 * cache this exists to avoid, which is the failure it was set to prevent but
 * no worse than unset.
 */
export function parseCacheDir(raw: string | undefined): { dir: string | undefined; warning: string | null } {
  const spec = (raw ?? '').trim()
  if (!spec) return { dir: undefined, warning: null }
  if (path.isAbsolute(spec)) return { dir: path.resolve(spec), warning: null }
  return { dir: undefined, warning: `[dev-api] ignoring TRAIL_VITE_CACHE_DIR="${spec}" — it must be an absolute path; using vite's default cache` }
}

/**
 * Is this the backend of a FRIEND — anyone behind the gate who is not its
 * owner?
 *
 * The signal is TRAIL_SECRETS_HOME being set (to anything but blank). The
 * gate gives every non-owner backend its own secrets home and never gives
 * the owner's one (gate/supervisor.mjs backendSpec): the owner's backend is
 * gated (TRAIL_GATED=1) but keeps the machine-level token stores. So
 * TRAIL_GATED says "behind the gate" and this says "not the owner's" — the
 * question every sandbox decision asks (static files, `claude -p` runs,
 * upload roots, which error wording a person can act on).
 *
 * Fails closed: a set-but-malformed TRAIL_SECRETS_HOME still counts as a
 * friend's (scripts/lib.mjs secretsHome() then refuses to run at all).
 */
export function isFriendBackend(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.TRAIL_SECRETS_HOME ?? '').trim() !== ''
}

/** What a friend is told instead of a terminal command they cannot run:
    they reach the app from a browser, and the Mac is the owner's. */
export const ASK_OWNER = 'ask the owner of this trail-train'

/** The one tool a friend's `claude -p` run may have. Everything the
    coach, chat and race-plan runs need is a file in the friend's root. */
export const FRIEND_AGENT_TOOLS: readonly string[] = ['Read']

/**
 * How to spawn `claude -p` for this backend — the ONE place the sandbox is
 * built, used by both spawn points: scripts/agent-run.mjs runClaudeJson
 * (coach, race intake, race plan, race refresh) and the chat endpoint in
 * web/vite.config.ts.
 *
 * The owner's runs are exactly what they always were: `args` plus one
 * `--allowedTools <t>` per tool, in `cwd`, with the inherited environment.
 * (A bare `Read` allow rule pre-approves reads ANYWHERE the owner's macOS
 * account can read — fine for the owner, who is the only person prompting.)
 *
 * A friend's run is confined to their own root, because the friend writes
 * the prompt and the run spends the owner's account on the owner's Mac:
 *
 *   --restricted            no command/code tools, no WebFetch; user, project
 *                           and local settings files ignored (the owner's
 *                           allow rules, hooks and plugins); file tools
 *                           confined to the working directory
 *   --safe-mode             no CLAUDE.md, skills, plugins, hooks, custom
 *                           agents — the owner's personal context never loads
 *   --tools Read            the only built-in tool that exists in the run
 *   --allowedTools Read(//<root>/**)
 *                           pre-approves reads under the root only, by its
 *                           realpath (`//` = absolute in a permission rule). A
 *                           scoped rule needs the requested AND the resolved
 *                           path inside it, so the root's `scripts` symlink
 *                           into the checkout does not match.
 *   --permission-mode dontAsk  anything not pre-approved is denied, not asked
 *   --disallowedTools mcp__*  --strict-mcp-config --mcp-config {"mcpServers":{}}
 *                           no MCP server loads or runs
 *   --setting-sources ""    and none of the settings files is read
 *   --settings {permissions:{blockReadsOutsideWorkingDirectories:true}}
 *   cwd = the root's realpath; ANTHROPIC_API_KEY removed from the env (the run
 *   uses the owner's subscription sign-in, never a key someone exported).
 *
 * Tools a friend may not have (WebFetch, WebSearch for the race intake) are
 * dropped and returned in `droppedTools`, so the caller can say what the run
 * cannot do instead of failing on it.
 *
 * Checked against the installed CLI (2.1.346) with a live canary run from a
 * temp root (2026-12-13): a file in the root is read; a file outside it, and
 * one reached through a symlink in the root that points outside, are refused
 * ("outside … --restricted confines the file tools to the working
 * directory", "resolves through a symlink to … outside"); the run loads no
 * MCP server, only the CLI's builtin plugins, and sees no user CLAUDE.md.
 * scripts/agent-sandbox.test.mjs pins these flags so they cannot drift.
 */
export function agentSpawn(opts: {
  args: string[]
  allowedTools: readonly string[]
  cwd: string
  root: string
  env?: NodeJS.ProcessEnv
}): { args: string[]; cwd: string; env: NodeJS.ProcessEnv; friend: boolean; droppedTools: string[] } {
  const env = opts.env ?? process.env
  if (!isFriendBackend(env)) {
    const args = [...opts.args]
    for (const t of opts.allowedTools) args.push('--allowedTools', t)
    return { args, cwd: opts.cwd, env, friend: false, droppedTools: [] }
  }
  // realpath, so the rule names the directory the CLI will resolve reads to
  // (/tmp → /private/tmp on macOS); throws if the root is gone, which is a
  // refusal — never a fallback to a wider run.
  const root = fs.realpathSync(opts.root)
  const tools = opts.allowedTools.filter((t) => FRIEND_AGENT_TOOLS.includes(t))
  const droppedTools = opts.allowedTools.filter((t) => !FRIEND_AGENT_TOOLS.includes(t))
  const args = [
    ...opts.args,
    '--restricted',
    '--safe-mode',
    '--tools', tools.join(','),
    ...(tools.includes('Read') ? ['--allowedTools', `Read(/${root}/**)`] : []),
    '--permission-mode', 'dontAsk',
    '--disallowedTools', 'mcp__*',
    '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}',
    '--setting-sources', '',
    '--settings', JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true } }),
  ]
  const childEnv: NodeJS.ProcessEnv = { ...env }
  delete childEnv.ANTHROPIC_API_KEY
  return { args, cwd: root, env: childEnv, friend: true, droppedTools }
}

/* ---- what a friend's Vite watches ---- */

/** Top-level files of web/ a friend's Vite still watches: the config and
    what it reads (vite.config.ts, backend-env.ts, tsconfig*.json,
    package.json, …). Not dotfiles, not .html. */
const WATCHED_TOP_LEVEL = /^[^.][^/\\]*\.(?:[cm]?[jt]s|json)$/

/**
 * For `server.watch.ignored` on a friend's backend: which paths under the
 * checkout's web/ (`webDir`, the Vite root every backend shares) its watcher
 * skips. It keeps the app's code — src/, index.html, crew.html — and the
 * config's own files, and skips the rest: public/ holds the OWNER's
 * snapshots, and Vite announces a changed .html it is not serving to every
 * open page by name (`full-reload` with its path), so an owner's file there
 * would be named to every friend. Paths outside web/ (the friend's own
 * public dir, the config's imports) are not this predicate's: kept. The
 * owner's backend sets no such thing.
 */
export function friendWatchIgnored(webDir: string): (p: string) => boolean {
  let real = webDir
  try { real = fs.realpathSync(webDir) } catch { /* not there: the plain path only */ }
  const roots = [...new Set([webDir, real])]
  return (p: string): boolean => {
    for (const root of roots) {
      if (!p.startsWith(root + path.sep)) continue
      const [top, ...below] = p.slice(root.length + 1).split(path.sep)
      if (top === 'src') return false
      if (below.length) return true
      if (top === 'index.html' || top === 'crew.html') return false
      return !WATCHED_TOP_LEVEL.test(top)
    }
    return false
  }
}

/* ---- a friend's uploads ---- */

/** Total a friend's unused uploads may hold on the owner's disk. */
export const FRIEND_UPLOADS_MAX_BYTES = 256 * 1024 * 1024
/** Older than this at a sweep, an upload was abandoned. */
export const UPLOAD_MAX_AGE_MS = 60 * 60 * 1000

export const friendUploadDir = (root: string): string => path.join(root, '.trail', 'uploads')

const entries = (dir: string): string[] => {
  try { return fs.readdirSync(dir) } catch { return [] }
}

/** Bytes held under `dir`, not counting the directory `skip`. Symlinks are
    counted as links and never followed. */
export function uploadsBytes(dir: string, skip?: string): number {
  let total = 0
  for (const name of entries(dir)) {
    const p = path.join(dir, name)
    if (p === skip) continue
    let st: fs.Stats
    try { st = fs.lstatSync(p) } catch { continue }
    total += st.isDirectory() ? uploadsBytes(p, skip) : st.size
  }
  return total
}

/** Remove whatever in `dir` is older than UPLOAD_MAX_AGE_MS. */
export function sweepUploads(dir: string, now: number = Date.now()): void {
  for (const name of entries(dir)) {
    const p = path.join(dir, name)
    try {
      if (now - fs.lstatSync(p).mtimeMs > UPLOAD_MAX_AGE_MS) fs.rmSync(p, { recursive: true, force: true })
    } catch { /* already gone */ }
  }
}

/** Remove the upload holding `file`: the entry of `dir` it is, or is inside.
    Never `dir` itself, and nothing outside it. */
export function removeUpload(dir: string, file: string): void {
  let rel: string
  try { rel = path.relative(fs.realpathSync(dir), fs.realpathSync(file)) } catch { return }
  const top = rel.split(path.sep)[0]
  if (!top || top === '..' || path.isAbsolute(rel)) return
  fs.rmSync(path.join(dir, top), { recursive: true, force: true })
}

/* ---- a friend's storage ---- */

/** What a friend's root may hold when TRAIL_ROOT_QUOTA_MB says nothing: room
    for years of snapshots and race folders (a few MB each, a GPX up to 64)
    and a bound on what one person can take of the owner's disk. */
export const DEFAULT_ROOT_QUOTA_MB = 1024

/** TRAIL_ROOT_QUOTA_MB: a whole number of MB, 1 or more. Blank is the
    default; anything else is the default too, with a warning — a typo must
    not read as "no limit". */
export function parseRootQuota(raw: string | undefined): { mb: number; warning: string | null } {
  const spec = (raw ?? '').trim()
  if (!spec) return { mb: DEFAULT_ROOT_QUOTA_MB, warning: null }
  const n = /^\d+$/.test(spec) ? Number(spec) : NaN
  if (Number.isSafeInteger(n) && n >= 1) return { mb: n, warning: null }
  return {
    mb: DEFAULT_ROOT_QUOTA_MB,
    warning: `[dev-api] ignoring TRAIL_ROOT_QUOTA_MB="${spec}" — it must be a whole number of MB, 1 or more; using ${DEFAULT_ROOT_QUOTA_MB}`,
  }
}

const readableSize = (mb: number) => (mb < 1024 ? `${Math.floor(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`)

/**
 * Why a friend may not add `incoming` more bytes to their root, or null when
 * they may. Asked before anything that adds files; the owner (and the ungated
 * app) is never limited. The backend's own dependency cache
 * (TRAIL_VITE_CACHE_DIR) is not theirs and is not counted. There is no way to
 * delete a race from the app, so the sentence points at the owner.
 */
export function rootQuotaRefusal(root: string, incoming = 0, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!isFriendBackend(env)) return null
  const quota = parseRootQuota(env.TRAIL_ROOT_QUOTA_MB).mb
  const cache = parseCacheDir(env.TRAIL_VITE_CACHE_DIR).dir
  const used = uploadsBytes(path.resolve(root), cache)
  if (used + Math.max(incoming, 1) <= quota * 1024 * 1024) return null
  const state = used >= quota * 1024 * 1024 ? 'is full' : 'does not have room for this'
  return `Your Trail Train storage ${state} (${readableSize(used / (1024 * 1024))} of ${readableSize(quota)} used) — ${ASK_OWNER} for more room.`
}

/* ---- the owner's paths, kept out of a friend's answers ---- */

/** Replaces each directory (where it is a whole path prefix) with its label.
    Works on latin1-decoded bytes too, so binary passes through unchanged. */
export function pathScrubber(dirs: readonly (readonly [string, string])[]): (s: string, encoding?: 'latin1') => string {
  const rules = (enc: 'utf8' | 'latin1') => [...dirs]
    .filter(([d]) => d.length > 1)
    .sort((a, b) => b[0].length - a[0].length) // the root before the home around it
    .map(([d, as]) => {
      const needle = enc === 'utf8' ? d : Buffer.from(d, 'utf8').toString('latin1')
      return [new RegExp(`${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'g'), as] as const
    })
  const byEncoding = { utf8: rules('utf8'), latin1: rules('latin1') }
  return (s, encoding) => byEncoding[encoding ?? 'utf8'].reduce((out, [re, as]) => out.replace(re, () => as), s)
}

/** The directories under the owner's home a friend's answers might name, each
    with what is said instead — as given and by realpath. */
export function ownerPathLabels(root: string, checkout: string, env: NodeJS.ProcessEnv = process.env): [string, string][] {
  const real = (p: string) => { try { return fs.realpathSync(p) } catch { return p } }
  const dirs: [string, string][] = [
    [root, '.'],
    [(env.TRAIL_SECRETS_HOME ?? '').trim(), '(secrets)'],
    [checkout, '(app)'],
    [os.homedir(), '~'],
  ]
  return dirs.flatMap(([d, as]): [string, string][] => (d ? [[path.resolve(d), as], [real(d), as]] : []))
}

const DATA_FILES = new Set(['/nutrition.json', '/course.json', '/crew-base.json'])

/** A content type whose bytes are words. No type at all counts too: that is
    what a bare `res.end('…error…')` sends. */
const TEXT_TYPE = /^\s*(?:text\/|application\/(?:json|javascript|ecmascript|x-javascript|x-ndjson|xml)\b|[\w.-]+\/[\w.-]+\+(?:json|xml)\b)/i

/** Run `scrub` over what this response says, if it is one that reports
    something — /api/, a generated data file, or an error — and says it in
    text. Anything else (a hero image) passes byte for byte. Status, path and
    headers are read at write time, when they are final.

    Scrubbing changes lengths, and only a one-shot `end(body)` knows the new
    total: it gets a new Content-Length, while a body written in pieces loses
    the header and goes out chunked. A path split across two pieces is not
    found; the app writes each message whole. */
export function scrubResponse(req: IncomingMessage, res: ServerResponse, scrub: ReturnType<typeof pathScrubber>): void {
  let route = '/'
  try { route = new URL(req.url ?? '/', 'http://x').pathname.toLowerCase() } catch { /* scrub errors only */ }
  const always = route.startsWith('/api/') || DATA_FILES.has(route)
  // headers handed straight to writeHead() are not always readable back
  let sentType: string | undefined
  const reports = (status: number, type: unknown) =>
    (always || status >= 400) && (!type || TEXT_TYPE.test(String(type)))
  const clean = (chunk: unknown): unknown => {
    if (typeof chunk === 'string') return scrub(chunk)
    if (!(chunk instanceof Uint8Array)) return chunk
    const before = Buffer.from(chunk).toString('latin1')
    const after = scrub(before, 'latin1')
    return after === before ? chunk : Buffer.from(after, 'latin1')
  }
  // true while write()/end() run: the writeHead() they call themselves must
  // keep the length end() just set
  let writing = false
  const methods = res as unknown as Record<string, (...args: unknown[]) => unknown>
  const writeHead = methods.writeHead
  methods.writeHead = function (status: unknown, ...rest: unknown[]) {
    const headers = rest.find((a) => typeof a === 'object' && a !== null) as Record<string, unknown> | undefined
    const named = (name: string) => Object.keys(headers ?? {}).find((k) => k.toLowerCase() === name)
    const typeKey = named('content-type')
    if (headers && typeKey) sentType = String(headers[typeKey])
    // a writeHead() of the handler's own: the body follows in pieces
    if (!writing && reports(Number(status), sentType ?? res.getHeader('content-type'))) {
      res.removeHeader('content-length')
      const lengthKey = named('content-length')
      if (headers && lengthKey) delete headers[lengthKey]
    }
    return writeHead.call(res, status, ...rest)
  }
  const wrap = (name: 'write' | 'end') => {
    const original = methods[name]
    methods[name] = function (chunk: unknown, ...rest: unknown[]) {
      let out = chunk
      if (reports(res.statusCode, sentType ?? res.getHeader('content-type'))) {
        out = clean(chunk)
        if (!res.headersSent && res.getHeader('content-length') !== undefined) {
          if (name === 'write') res.removeHeader('content-length')
          else if (out !== chunk) res.setHeader('content-length', Buffer.byteLength(out as string | Buffer))
        }
      }
      const outer = writing
      writing = true
      try { return original.call(res, out, ...rest) } finally { writing = outer }
    }
  }
  wrap('write')
  wrap('end')
}
