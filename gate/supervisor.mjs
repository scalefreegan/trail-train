// One app process per person: start each backend (the ordinary Vite dev
// server) on demand, notice when it is ready, restart it with backoff when it
// dies, and take every one of them down with the gate.
//
// A backend is spawned as the leader of its own process group (detached), so
// stopping it stops what IT spawned too — a `claude -p` coach run or a sync
// script mid-flight — rather than orphaning them. The cost of detaching is
// that a gate killed with SIGKILL leaves its backends running; the owner's,
// on its fixed port, then makes the next gate's owner backend fail loudly
// (strictPort) instead of silently doubling up. Its log says so.
//
// The spawn command is injectable so the tests can supervise a tiny fake
// backend instead of Vite.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'

/** The real thing: the checkout's own Vite, from web/, loopback only.
 *  --port/--strictPort duplicate TRAIL_PORT on purpose: a checkout whose
 *  vite.config.ts predates TRAIL_PORT still listens where the gate expects. */
export function viteCommand(checkout) {
  const web = path.join(checkout, 'web')
  return ({ port }) => ({
    command: process.execPath,
    args: [path.join(web, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(port), '--host', '127.0.0.1', '--strictPort'],
    cwd: web,
  })
}

// Inherited values of these would be somebody else's (a stale shell export,
// the gate's own test run) — every backend gets exactly the ones it should.
const OWNED_ENV = ['TRAIL_PROJECT_ROOT', 'TRAIL_SECRETS_HOME', 'TRAIL_AGENT_DAILY_CAP', 'TRAIL_GATED', 'TRAIL_PORT', 'TRAIL_ALLOWED_ORIGINS', 'TRAIL_GATE_HOME']

/**
 * What to start for one signed-in person (docs/PRD-accounts.md, "Backend
 * environment").
 *
 * The owner runs against the checkout itself with the machine-level token
 * stores and no cap — exactly today's app. Everyone else gets their own root,
 * their own secrets home and the daily cap from gate.json.
 *
 * TRAIL_ALLOWED_ORIGINS carries the gate's configured origins: the browser's
 * Origin header reaches the backend untouched, and the backend's own
 * crossSiteBlocked guard (web/vite.config.ts) refuses any non-loopback origin
 * it was not told about. The Host it sees is the loopback one the proxy
 * rewrites to, which that guard already accepts.
 *
 * @param {{key: string, owner: boolean, config: object, dailyAgentRuns: number|null,
 *   paths?: {root: string, secrets: string}, baseEnv?: NodeJS.ProcessEnv}} p
 */
export function backendSpec({ key, owner, config, dailyAgentRuns, paths, baseEnv = process.env }) {
  const env = { ...baseEnv }
  for (const k of OWNED_ENV) delete env[k]
  env.TRAIL_GATED = '1'
  env.TRAIL_ALLOWED_ORIGINS = config.origins.join(',')
  if (!owner) {
    if (!paths) throw new Error('a non-owner backend needs its root and secrets paths')
    env.TRAIL_PROJECT_ROOT = paths.root
    env.TRAIL_SECRETS_HOME = paths.secrets
    env.TRAIL_AGENT_DAILY_CAP = String(dailyAgentRuns ?? config.defaultDailyAgentRuns)
  }
  return { key, port: owner ? config.ownerPort : null, env }
}

/** An ephemeral loopback port the OS just said is free (see launch.mjs's twin
 *  for why the race is acceptable: strictPort fails loudly, and a crashed
 *  start retries on a fresh port). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** One health probe: does anything answer HTTP below 500 on `port`? */
function probe(port, pathName) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: 2000, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      res.resume()
      resolve(res.statusCode < 500)
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
  })
}

/**
 * @param {{logsDir: string, command: (o: {port: number}) => {command: string, args: string[], cwd: string},
 *   healthPath?: string, readyTimeoutMs?: number, backoffMs?: {initial: number, max: number, resetAfter: number},
 *   log?: (m: string) => void}} opts
 */
export function createSupervisor({
  logsDir,
  command,
  healthPath = '/',
  readyTimeoutMs = 90_000,
  backoffMs = { initial: 1000, max: 30_000, resetAfter: 60_000 },
  log = (m) => console.error(m),
}) {
  /** @type {Map<string, any>} */
  const backends = new Map()

  function settleWaiters(b, ok) {
    for (const w of b.waiters) w(ok)
    b.waiters.clear()
  }

  async function launch(b) {
    if (b.stopping) return
    b.state = 'starting'
    b.timer = null
    let port
    try { port = b.spec.port ?? (await freePort()) } catch (e) { return crashed(b, `no free port: ${e.message}`) }
    if (b.stopping) return
    b.port = port
    const { command: cmd, args, cwd } = command({ port })
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 })
    const logFile = path.join(logsDir, `${b.key}.log`)
    const fd = fs.openSync(logFile, 'a', 0o600)
    fs.writeSync(fd, `\n--- ${new Date().toISOString()} gate: starting backend "${b.key}" on 127.0.0.1:${port}${b.spec.env.TRAIL_PROJECT_ROOT ? ` (root ${b.spec.env.TRAIL_PROJECT_ROOT})` : ' (root = the checkout)'}\n`)
    let proc
    try {
      // The child writes straight into the log file; the gate never buffers
      // a chatty dev server's output in its own memory.
      proc = spawn(cmd, args, { cwd, env: { ...b.spec.env, TRAIL_PORT: String(port) }, stdio: ['ignore', fd, fd], detached: true })
    } catch (e) {
      return crashed(b, `could not spawn: ${e.message}`)
    } finally {
      // The child holds its own copy of the descriptor.
      fs.closeSync(fd)
    }
    b.proc = proc
    b.exited = false
    b.startedAt = Date.now()
    proc.on('error', (e) => onExit(b, proc, null, null, `spawn failed: ${e.message}`))
    proc.on('exit', (code, signal) => onExit(b, proc, code, signal))

    const deadline = Date.now() + readyTimeoutMs
    while (b.proc === proc && !b.exited && !b.stopping && Date.now() < deadline) {
      if (await probe(port, healthPath)) {
        if (b.proc !== proc || b.exited || b.stopping) return
        b.state = 'ready'
        b.readyAt = Date.now()
        log(`[gate] backend "${b.key}" ready on 127.0.0.1:${port}`)
        settleWaiters(b, true)
        return
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    if (b.proc === proc && !b.exited && !b.stopping) {
      log(`[gate] backend "${b.key}" never answered on :${port} within ${Math.round(readyTimeoutMs / 1000)} s — restarting it (see ${logFile})`)
      killGroup(proc, 'SIGKILL')
    }
  }

  function onExit(b, proc, code, signal, why) {
    if (b.proc !== proc || proc.handled) return
    proc.handled = true
    b.exited = true
    b.proc = null
    if (b.stopping) return
    crashed(b, why ?? `exited (${signal ?? `code ${code}`})`)
  }

  function crashed(b, why) {
    // A backend that stayed up a while before dying gets a fresh backoff; one
    // that dies on every start waits longer each time, up to the cap.
    if (b.readyAt && Date.now() - b.readyAt >= backoffMs.resetAfter) b.failures = 0
    b.failures += 1
    b.readyAt = null
    const delay = Math.min(backoffMs.initial * 2 ** (b.failures - 1), backoffMs.max)
    b.state = 'backoff'
    b.lastError = why
    log(`[gate] backend "${b.key}" ${why}; restarting in ${delay} ms (see ${path.join(logsDir, `${b.key}.log`)})`)
    b.timer = setTimeout(() => launch(b), delay)
    b.timer.unref?.()
  }

  function killGroup(proc, signal) {
    try { process.kill(-proc.pid, signal) } catch {
      try { proc.kill(signal) } catch { /* already gone */ }
    }
  }

  return {
    /**
     * The backend for `spec.key`, starting it if it is not running. Returns
     * at once; use `waitReady` to wait for it to answer.
     */
    ensure(spec) {
      let b = backends.get(spec.key)
      if (b) return view(b)
      b = { key: spec.key, spec, state: 'starting', port: null, proc: null, exited: false, stopping: false, failures: 0, readyAt: null, timer: null, lastError: null, waiters: new Set() }
      backends.set(spec.key, b)
      launch(b)
      return view(b)
    },

    /** The backend for `key` if one is being supervised, else null. */
    get(key) {
      const b = backends.get(key)
      return b ? view(b) : null
    },

    /** Resolve true once `key` answers, false after `ms` (or if it stops). */
    waitReady(key, ms) {
      const b = backends.get(key)
      if (!b) return Promise.resolve(false)
      if (b.state === 'ready') return Promise.resolve(true)
      return new Promise((resolve) => {
        const done = (ok) => { clearTimeout(t); b.waiters.delete(done); resolve(ok) }
        const t = setTimeout(() => done(false), ms)
        b.waiters.add(done)
      })
    },

    /** Stop one backend and everything it spawned. */
    async stop(key) {
      const b = backends.get(key)
      if (!b) return
      backends.delete(key)
      b.stopping = true
      b.state = 'stopped'
      if (b.timer) clearTimeout(b.timer)
      settleWaiters(b, false)
      const proc = b.proc
      if (!proc || proc.exitCode != null || proc.signalCode != null) return
      await new Promise((resolve) => {
        proc.once('exit', resolve)
        killGroup(proc, 'SIGTERM')
        setTimeout(() => { killGroup(proc, 'SIGKILL'); resolve() }, 5000).unref()
      })
      log(`[gate] backend "${key}" stopped`)
    },

    async stopAll() {
      await Promise.all([...backends.keys()].map((k) => this.stop(k)))
    },

    /** Last resort from a synchronous process 'exit' handler. */
    killAllSync() {
      for (const b of backends.values()) {
        b.stopping = true
        if (b.timer) clearTimeout(b.timer)
        if (b.proc) killGroup(b.proc, 'SIGTERM')
      }
    },

    keys: () => [...backends.keys()],
  }

  function view(b) {
    return {
      key: b.key,
      /** What it was started with (the gate compares it after a gate.json edit). */
      spec: b.spec,
      get state() { return b.state },
      get port() { return b.port },
      get pid() { return b.proc?.pid ?? null },
      get lastError() { return b.lastError },
      get failures() { return b.failures },
    }
  }
}
