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
