// One app process per person: start each backend (the ordinary Vite dev
// server) on demand, notice when it is ready, restart it with backoff when it
// dies, and take every one of them down with the gate.
//
// A backend is spawned as the leader of its own process group (detached), so
// stopping it can stop what IT spawned too — a `claude -p` coach run or a
// sync script mid-flight — rather than orphaning them. Signalling the group
// is not enough on its own: the app starts each `claude` run detached, in a
// group (and session) of its own, so the run would outlive its Vite. Stopping
// a backend therefore takes a snapshot of its whole process tree first (ps:
// every descendant, and every process group one of them leads) and signals
// all of it, TERM and then, after a grace period, KILL for whatever is left.
// A Vite that dies on its own gives no chance to read its tree, so while it
// runs the tree is re-read every few seconds; when it exits unasked, what is
// left of the last reading (the same pid still in the same group, so a pid
// the OS has since handed to something else is never touched) is ended too
// before the restart.
//
// The cost of detaching is that a gate killed with SIGKILL leaves its
// backends running. So each spawn is written down — <pidDir>/<key>.json:
// its pid, port, start time and command line, as ps reports them — and the
// record is removed when that process exits. A gate starting up ends every
// recorded backend that is still running (same pid, same start time, same
// command: never a process that merely reuses the pid), and so does a launch
// that finds its fixed port (the owner's) held by one. A port held by
// anything else is reported loudly with the pid holding it, and left alone.
// "Ready" is never just "something answers on the port" either: a backend
// only counts as ready once the listener on its port is the process the gate
// started (lsof), so a stray Vite is never proxied to, whatever its port.
//
// Each spawn also gets a fresh random TRAIL_BACKEND_TOKEN. The gate sends it
// as X-Trail-Backend-Token on every request it proxies (proxy.mjs) and on its
// own health probe, and the backend refuses anything without it — so another
// local process cannot talk to a backend behind the gate's back, and a
// leftover backend (whose token was some other gate's) answers the probe
// with a refusal, never "ready".
//
// The spawn command is injectable so the tests can supervise a tiny fake
// backend instead of Vite.

import { execFile, execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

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
const OWNED_ENV = ['TRAIL_PROJECT_ROOT', 'TRAIL_SECRETS_HOME', 'TRAIL_AGENT_DAILY_CAP', 'TRAIL_GATED', 'TRAIL_PORT', 'TRAIL_ALLOWED_ORIGINS', 'TRAIL_GATE_HOME', 'TRAIL_BACKEND_TOKEN',
  'TRAIL_VITE_CACHE_DIR', 'TRAIL_CREW_SHELL']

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
 * Every backend's Vite root is the checkout's web/, so without
 * TRAIL_VITE_CACHE_DIR they would all share one dependency cache
 * (web/node_modules/.vite), and one re-optimizing it would pull the chunks
 * out from under the others' open pages. Everyone but the owner gets one in
 * their own root (.trail/ — left out of backups); the owner keeps the
 * default, exactly as `npm run dev` has it. TRAIL_CREW_SHELL is the crew
 * export's prebuilt shell (crew-shell.mjs), when the gate could build one.
 *
 * @param {{key: string, owner: boolean, config: object, dailyAgentRuns: number|null,
 *   paths?: {root: string, secrets: string}, crewShell?: string|null, baseEnv?: NodeJS.ProcessEnv}} p
 */
export function backendSpec({ key, owner, config, dailyAgentRuns, paths, crewShell = null, baseEnv = process.env }) {
  const env = { ...baseEnv }
  for (const k of OWNED_ENV) delete env[k]
  env.TRAIL_GATED = '1'
  env.TRAIL_ALLOWED_ORIGINS = config.origins.join(',')
  if (!owner) {
    if (!paths) throw new Error('a non-owner backend needs its root and secrets paths')
    env.TRAIL_PROJECT_ROOT = paths.root
    env.TRAIL_SECRETS_HOME = paths.secrets
    env.TRAIL_AGENT_DAILY_CAP = String(dailyAgentRuns ?? config.defaultDailyAgentRuns)
    env.TRAIL_VITE_CACHE_DIR = path.join(paths.root, '.trail', 'vite-cache')
    if (crewShell) env.TRAIL_CREW_SHELL = crewShell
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

/** Whether nothing listens on 127.0.0.1:`port` right now (a test bind). */
export function portIsFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.unref()
    srv.once('error', () => resolve(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)))
  })
}

/**
 * The pids listening on 127.0.0.1:`port` (lsof), [] for none, or null when
 * that cannot be found out (no lsof) — the caller decides what null means.
 */
export async function listenerPids(port) {
  const pidsIn = (stdout) => String(stdout ?? '').split('\n').map(Number).filter((n) => n > 0)
  try {
    return pidsIn((await execFileP('lsof', ['-nP', '-t', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN'], { timeout: 5000 })).stdout)
  } catch (e) {
    // lsof ran but exited non-zero: nothing it can see matched (a warning on
    // stderr does not change that). Not ours, then — never "unknown".
    if (typeof e.code === 'number') return pidsIn(e.stdout)
    return null
  }
}

function parsePs(stdout) {
  /** @type {Map<number, {ppid: number, pgid: number}>} */
  const table = new Map()
  for (const line of stdout.split('\n')) {
    const [pid, ppid, pgid] = line.trim().split(/\s+/).map(Number)
    if (pid > 0) table.set(pid, { ppid, pgid })
  }
  return table
}

const PS_ARGS = ['-A', '-o', 'pid=,ppid=,pgid=']

/** Every process's parent and group, from ps; empty when ps cannot run. */
async function processTable() {
  try { return parsePs((await execFileP('ps', PS_ARGS, { timeout: 5000 })).stdout) } catch { return new Map() }
}
function processTableSync() {
  try { return parsePs(execFileSync('ps', PS_ARGS, { encoding: 'utf8', timeout: 5000 })) } catch { return new Map() }
}

/**
 * `pid` and everything below it — children that put themselves in a group
 * or session of their own included — and every process group any of them
 * is in. Never the gate's own group, nor init's.
 */
export function treeOf(pid, table) {
  const children = new Map()
  for (const [p, { ppid }] of table) {
    if (!children.has(ppid)) children.set(ppid, [])
    children.get(ppid).push(p)
  }
  const pids = new Set([pid])
  const queue = [pid]
  while (queue.length) for (const c of children.get(queue.shift()) ?? []) if (!pids.has(c)) { pids.add(c); queue.push(c) }
  const own = table.get(process.pid)?.pgid ?? process.pid
  const groups = new Set([pid])
  for (const p of pids) {
    const g = table.get(p)?.pgid
    if (g > 1 && g !== own) groups.add(g)
  }
  groups.delete(own)
  return { pids, groups }
}

/** Signal a whole tree: each group, then each pid (one may have left its group). */
function signalTree({ pids, groups }, signal) {
  for (const g of groups) { try { process.kill(-g, signal) } catch { /* gone */ } }
  for (const p of pids) { try { process.kill(p, signal) } catch { /* gone */ } }
}

const alive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

/**
 * A running process's start time and command line, exactly as ps prints them
 * (C locale, so the two always compare equal for the same process), and its
 * parent; null when there is no such process. Together with the pid, the
 * start time and command name one process: a pid the OS has since handed to
 * something else has another start time or command.
 * @returns {Promise<null | {ppid: number, lstart: string, command: string}>}
 */
export async function processIdentity(pid) {
  let out
  try {
    out = (await execFileP('ps', ['-o', 'ppid=,lstart=,command=', '-ww', '-p', String(pid)], { timeout: 5000, env: { ...process.env, LC_ALL: 'C' } })).stdout
  } catch { return null }
  const m = String(out).trim().match(/^(\d+) +(\S+ \S+ +\d+ \d\d:\d\d:\d\d \d{4}) +(.+)$/)
  return m ? { ppid: Number(m[1]), lstart: m[2], command: m[3] } : null
}

/** Write `data` to `file` (mode 600), whole or not at all. */
function writePrivateSync(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`
  fs.writeFileSync(tmp, JSON.stringify(data) + '\n', { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** The header that carries a backend's per-spawn token (see the top). */
export const BACKEND_TOKEN_HEADER = 'x-trail-backend-token'

/** One health probe: does `port` answer, with a success or a redirect, a
 *  request carrying `token`? A refusal (a backend holding some other token)
 *  is not an answer. */
export function probe(port, pathName, token) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: 2000, headers: { host: `127.0.0.1:${port}`, [BACKEND_TOKEN_HEADER]: token } }, (res) => {
      res.resume()
      resolve(res.statusCode >= 200 && res.statusCode < 400)
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
  })
}

/** Is anything at all answering on `port` — any status, the backend's own
 *  refusal included — within `timeoutMs`? A process that is alive but stuck
 *  (an endless loop, SIGSTOP) still has its port accepting connections in
 *  the kernel, so only an answer counts. */
export function answers(port, pathName, token, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, agent: false, timeout: timeoutMs, headers: { host: `127.0.0.1:${port}`, [BACKEND_TOKEN_HEADER]: token } }, (res) => {
      res.resume()
      resolve(true)
    })
    const t = setTimeout(() => req.destroy(), timeoutMs)
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(false))
    // (no answer by the time it closes, however it closed: none came)
    req.on('close', () => { clearTimeout(t); resolve(false) })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Resolves once `proc` has exited, or after `ms` regardless. */
function exited(proc, ms) {
  if (proc.exitCode != null || proc.signalCode != null) return Promise.resolve()
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    proc.once('exit', () => { clearTimeout(t); resolve() })
  })
}

/**
 * `pidDir` is where each running backend is written down (see the top); the
 * gate passes <home>/backends. Without one, nothing is recorded and nothing an
 * earlier gate left running is ended.
 *
 * A ready backend is asked every `liveness.everyMs` whether it still
 * answers. One that gives no answer at all `liveness.misses` times running
 * (each allowed `liveness.timeoutMs`; a miss is asked again at once) is
 * hung — an endless loop, a SIGSTOP — not slow: it stops being "ready" (so
 * nobody is sent there), and is killed and restarted like a crash. That
 * takes about ten seconds and touches nobody else's backend.
 *
 * @param {{logsDir: string, pidDir?: string|null, command: (o: {port: number}) => {command: string, args: string[], cwd: string},
 *   healthPath?: string, readyTimeoutMs?: number, stopGraceMs?: number, treeEveryMs?: number, backoffMs?: {initial: number, max: number, resetAfter: number},
 *   liveness?: {everyMs: number, timeoutMs: number, misses: number}, log?: (m: string) => void}} opts
 */
export function createSupervisor({
  logsDir,
  pidDir = null,
  command,
  healthPath = '/',
  readyTimeoutMs = 90_000,
  stopGraceMs = 5000,
  treeEveryMs = 5000,
  backoffMs = { initial: 1000, max: 30_000, resetAfter: 60_000 },
  liveness = { everyMs: 2000, timeoutMs: 3000, misses: 3 },
  log = (m) => console.error(m),
}) {
  /** @type {Map<string, any>} */
  const backends = new Map()
  /** Stops under way, by key. A launch for that key waits for its stop: the
   *  old process may still hold the port (the owner's is fixed). */
  const stopping = new Map()

  function settleWaiters(b, ok) {
    for (const w of b.waiters) w(ok)
    b.waiters.clear()
  }

  // ---------- what a killed gate left running ----------

  const recordFile = (key) => path.join(pidDir, `${key}.json`)

  /** `key`'s record, or null (none, or not one this code wrote). */
  function readRecord(key) {
    try {
      const r = JSON.parse(fs.readFileSync(recordFile(key), 'utf8'))
      return Number.isInteger(r?.pid) && r.pid > 1 && typeof r.lstart === 'string' && typeof r.command === 'string' ? r : null
    } catch { return null }
  }

  const recordedKeys = () => {
    try { return fs.readdirSync(pidDir).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length)) } catch { return [] }
  }

  /** Remove `key`'s record, unless it is a later spawn's than `pid`'s. */
  function forget(key, pid) {
    if (!pidDir) return
    const r = readRecord(key)
    if (r && pid != null && r.pid !== pid) return
    fs.rmSync(recordFile(key), { force: true })
  }

  /** Write a just-spawned backend down, as ps sees it. */
  async function record(b, proc, port) {
    if (!pidDir) return
    const id = await processIdentity(proc.pid)
    // Gone already, or being stopped: there is nothing to leave behind.
    if (!id || b.proc !== proc || b.exited || b.stopping) return
    writePrivateSync(recordFile(b.key), { pid: proc.pid, port, lstart: id.lstart, command: id.command })
  }

  /**
   * What `rec` says about the process running now under its pid: 'orphan' —
   * that very process (same start time and command), its gate gone (its
   * parent is now launchd, pid 1) — 'owned' when a gate that is still running
   * is its parent, or 'gone'.
   */
  async function standing(rec) {
    const id = await processIdentity(rec.pid)
    if (!id || id.lstart !== rec.lstart || id.command !== rec.command) return { is: 'gone' }
    return id.ppid === 1 ? { is: 'orphan' } : { is: 'owned', by: id.ppid }
  }

  /** End a recorded backend whose gate is gone, and everything it started. */
  async function endOrphan(key, rec) {
    log(`[gate] backend "${key}": pid ${rec.pid}${rec.port ? ` (127.0.0.1:${rec.port})` : ''} was left running by a gate that was killed — ending it`)
    const tree = treeOf(rec.pid, await processTable())
    signalTree(tree, 'SIGTERM')
    const deadline = Date.now() + stopGraceMs
    while (Date.now() < deadline && [...tree.pids].some(alive)) await sleep(50)
    if ([...tree.pids].some(alive)) signalTree(tree, 'SIGKILL')
    forget(key, rec.pid)
  }

  /** At startup: end every recorded backend a killed gate left running, and
   *  drop the records of ones that are gone. One still run by a live gate
   *  (a second gate on the same home) is left alone, record and all. */
  async function sweep() {
    for (const key of recordedKeys()) {
      const rec = readRecord(key)
      const st = rec ? await standing(rec) : { is: 'gone' }
      if (st.is === 'orphan') await endOrphan(key, rec)
      else if (st.is === 'gone') forget(key, null)
      else log(`[gate] backend "${key}" (pid ${rec.pid}) belongs to another gate that is still running (pid ${st.by}) — leaving it alone`)
    }
  }
  const startup = pidDir ? sweep().catch((e) => log(`[gate] ending backends an earlier gate left running: ${e.message}`)) : Promise.resolve()

  /**
   * The fixed `port` is held. If the holder is a recorded backend whose gate
   * is gone, end it and wait for the port; true once it is free. Otherwise
   * false, with why in `why` (for the loud refusal).
   */
  async function reclaim(port) {
    const pids = await listenerPids(port)
    const who = pids?.length ? `pid ${pids.join(', ')}` : 'another process'
    if (pidDir && pids?.length) {
      for (const key of recordedKeys()) {
        const rec = readRecord(key)
        if (!rec || !pids.includes(rec.pid)) continue
        const st = await standing(rec)
        if (st.is === 'owned') return { ok: false, why: `${who}, the backend of another gate that is still running (pid ${st.by}) — quit that gate first` }
        if (st.is !== 'orphan') continue
        await endOrphan(key, rec)
        const until = Date.now() + 2000
        while (Date.now() < until) {
          if (await portIsFree(port)) return { ok: true }
          await sleep(50)
        }
      }
    }
    return { ok: false, why: `${who}, which no gate here started — stop it (kill ${pids?.[0] ?? '<pid>'}) and this one starts by itself` }
  }

  async function launch(b) {
    if (b.stopping) return
    b.state = 'starting'
    b.timer = null
    await startup
    // The previous process under this key may still be on its way out.
    if (stopping.has(b.key)) await stopping.get(b.key)
    if (b.stopping) return
    let port
    try { port = b.spec.port ?? (await freePort()) } catch (e) { return crashed(b, `no free port: ${e.message}`) }
    if (b.stopping) return
    // A fixed port (the owner's) that something already holds: a backend a
    // killed gate left there is ended (see the top); anything else is said
    // out loud, with who holds it. Spawning anyway would only fail on
    // strictPort, and the holder would keep answering in its place.
    if (b.spec.port != null && !(await portIsFree(port))) {
      if (b.stopping) return
      const r = await reclaim(port)
      if (b.stopping) return
      if (!r.ok) return crashed(b, `cannot start: 127.0.0.1:${port} is already taken by ${r.why}`)
    }
    b.port = port
    b.token = crypto.randomBytes(32).toString('base64url')
    const { command: cmd, args, cwd } = command({ port })
    const logFile = path.join(logsDir, `${b.key}.log`)
    // A log that cannot be opened or written (a full disk, too many open
    // files) is this backend's failure, retried with backoff like any other —
    // never a throw out of here, which would end the whole gate.
    let fd
    try {
      fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 })
      fd = fs.openSync(logFile, 'a', 0o600)
      fs.writeSync(fd, `\n--- ${new Date().toISOString()} gate: starting backend "${b.key}" on 127.0.0.1:${port}${b.spec.env.TRAIL_PROJECT_ROOT ? ` (root ${b.spec.env.TRAIL_PROJECT_ROOT})` : ' (root = the checkout)'}\n`)
    } catch (e) {
      if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* already gone */ } }
      return crashed(b, `could not open its log ${logFile}: ${e.message}`)
    }
    let proc
    try {
      // The child writes straight into the log file; the gate never buffers
      // a chatty dev server's output in its own memory.
      proc = spawn(cmd, args, { cwd, env: { ...b.spec.env, TRAIL_PORT: String(port), TRAIL_BACKEND_TOKEN: b.token }, stdio: ['ignore', fd, fd], detached: true })
    } catch (e) {
      return crashed(b, `could not spawn: ${e.message}`)
    } finally {
      // The child holds its own copy of the descriptor.
      try { fs.closeSync(fd) } catch { /* nothing to keep it open for */ }
    }
    b.proc = proc
    b.exited = false
    b.startedAt = Date.now()
    proc.on('error', (e) => onExit(b, proc, null, null, `spawn failed: ${e.message}`))
    proc.on('exit', (code, signal) => onExit(b, proc, code, signal))
    if (proc.pid) await record(b, proc, port).catch((e) => log(`[gate] backend "${b.key}": could not write down pid ${proc.pid}: ${e.message}`))
    b.lastTree = new Map()
    b.treeTimer = setInterval(async () => {
      const table = await processTable()
      if (b.proc !== proc || b.exited) return
      const { pids } = treeOf(proc.pid, table)
      b.lastTree = new Map([...pids].filter((p) => p !== proc.pid && table.has(p)).map((p) => [p, table.get(p).pgid]))
    }, treeEveryMs)
    b.treeTimer.unref()

    const deadline = Date.now() + readyTimeoutMs
    let impostorLogged = false
    while (b.proc === proc && !b.exited && !b.stopping && Date.now() < deadline) {
      if (await probe(port, healthPath, b.token)) {
        if (b.proc !== proc || b.exited || b.stopping) return
        // Something answers — but only the process just started (or one of
        // its own children) counts. Anything else on that port is not this
        // person's app, and nobody is sent there.
        const owner = await listensHere(proc.pid, port)
        if (b.proc !== proc || b.exited || b.stopping) return
        if (owner === false) {
          if (!impostorLogged) log(`[gate] backend "${b.key}": something else answers on 127.0.0.1:${port}, not the process just started (pid ${proc.pid}) — not sending anyone there`)
          impostorLogged = true
          await new Promise((r) => setTimeout(r, 150))
          continue
        }
        b.state = 'ready'
        b.readyAt = Date.now()
        b.notReadySince = null
        log(`[gate] backend "${b.key}" ready on 127.0.0.1:${port}`)
        settleWaiters(b, true)
        watchLiveness(b, proc, port)
        return
      }
      await new Promise((r) => setTimeout(r, 150))
    }
    if (b.proc === proc && !b.exited && !b.stopping) {
      log(`[gate] backend "${b.key}" never answered on :${port} within ${Math.round(readyTimeoutMs / 1000)} s — restarting it (see ${logFile})`)
      signalTree(treeOf(proc.pid, await processTable()), 'SIGKILL')
    }
  }

  /** While `proc` is `b`'s ready process: ask it now and then whether it
   *  still answers, and restart it once it has stopped (see the top). */
  function watchLiveness(b, proc, port) {
    const current = () => b.proc === proc && !b.exited && !b.stopping && b.state === 'ready'
    let misses = 0
    const tick = async () => {
      if (!current()) return
      const ok = await answers(port, healthPath, b.token, liveness.timeoutMs)
      if (!current()) return
      if (ok) {
        misses = 0
        b.livenessTimer = setTimeout(tick, liveness.everyMs)
        b.livenessTimer.unref?.()
        return
      }
      if (++misses < liveness.misses) return tick()
      const why = `stopped answering on 127.0.0.1:${port} (no answer to ${misses} checks of ${liveness.timeoutMs / 1000} s)`
      b.state = 'hung'
      b.notReadySince = Date.now()
      proc.endedBecause = why
      log(`[gate] backend "${b.key}" (pid ${proc.pid}) ${why} — killing it to restart it`)
      // KILL, not TERM: a stopped process acts on nothing else, and one stuck
      // in a loop never reaches its TERM handler. Its exit goes the way of
      // any crash (onExit): leftovers ended, restarted with backoff.
      signalTree(treeOf(proc.pid, await processTable()), 'SIGKILL')
    }
    b.livenessTimer = setTimeout(tick, liveness.everyMs)
    b.livenessTimer.unref?.()
  }

  let lsofMissingLogged = false
  /** Whether the listener on `port` is `pid` or one of its descendants; null
   *  when that cannot be found out (then the port check before the spawn is
   *  all there is, and the log says so once). */
  async function listensHere(pid, port) {
    const pids = await listenerPids(port)
    if (pids === null) {
      if (!lsofMissingLogged) log('[gate] lsof is not available, so a backend\'s port cannot be checked to be its own')
      lsofMissingLogged = true
      return null
    }
    if (pids.includes(pid)) return true
    const { pids: tree } = treeOf(pid, await processTable())
    return pids.some((p) => tree.has(p))
  }

  function onExit(b, proc, code, signal, why) {
    if (b.proc !== proc || proc.handled) return
    proc.handled = true
    b.exited = true
    b.proc = null
    clearInterval(b.treeTimer)
    clearTimeout(b.livenessTimer)
    if (proc.pid) forget(b.key, proc.pid)
    if (b.stopping) return
    reapLeftovers(b, b.lastTree).catch((e) => log(`[gate] backend "${b.key}": ending what it left running: ${e.message}`))
    crashed(b, why ?? proc.endedBecause ?? `exited (${signal ?? `code ${code}`})`)
  }

  /** End what a backend that died on its own left running (see the top):
   *  only processes still in the group they were seen in. */
  async function reapLeftovers(b, seen) {
    if (!seen?.size) return
    const still = async () => {
      const table = await processTable()
      return [...seen].filter(([p, g]) => table.get(p)?.pgid === g)
    }
    const signal = (left, sig) => signalTree({ pids: new Set(left.map(([p]) => p)), groups: new Set() }, sig)
    let left = await still()
    if (!left.length) return
    log(`[gate] backend "${b.key}" left ${left.length} process(es) running (a coach run, a sync) — ending them`)
    signal(left, 'SIGTERM')
    const deadline = Date.now() + stopGraceMs
    while (Date.now() < deadline && (left = await still()).length) await new Promise((r) => setTimeout(r, 100))
    if (left.length) signal(left, 'SIGKILL')
  }

  function crashed(b, why) {
    // A backend that stayed up a while before dying gets a fresh backoff; one
    // that dies on every start waits longer each time, up to the cap.
    if (b.readyAt && Date.now() - b.readyAt >= backoffMs.resetAfter) b.failures = 0
    b.failures += 1
    b.readyAt = null
    b.notReadySince ??= Date.now()
    const delay = Math.min(backoffMs.initial * 2 ** (b.failures - 1), backoffMs.max)
    b.state = 'backoff'
    b.lastError = why
    log(`[gate] backend "${b.key}" ${why}; restarting in ${delay} ms (see ${path.join(logsDir, `${b.key}.log`)})`)
    b.timer = setTimeout(() => start(b), delay)
    b.timer.unref?.()
  }

  /**
   * `launch`, which nobody awaits (ensure returns at once; a restart runs off
   * a timer). Anything it throws that it did not already turn into a crash is
   * made one here, for this backend alone: unhandled, the rejection would
   * reach the gate's uncaughtException handler, which stops everybody's.
   */
  function start(b) {
    launch(b).catch((e) => {
      if (b.stopping) return
      const why = `could not start: ${e.message}`
      // Spawned already: kill it, and its exit is the crash (onExit) — a
      // second process under this key must never be launched beside it.
      if (b.proc) {
        b.proc.endedBecause = why
        log(`[gate] backend "${b.key}" ${why} — killing pid ${b.proc.pid} to start it again`)
        signalTree(treeOf(b.proc.pid, processTableSync()), 'SIGKILL')
        return
      }
      crashed(b, why)
    })
  }

  return {
    /**
     * The backend for `spec.key`, starting it if it is not running. Returns
     * at once; use `waitReady` to wait for it to answer.
     */
    ensure(spec) {
      let b = backends.get(spec.key)
      if (b) return view(b)
      b = { key: spec.key, spec, state: 'starting', port: null, proc: null, exited: false, stopping: false, failures: 0, readyAt: null, notReadySince: Date.now(), timer: null, lastError: null, waiters: new Set() }
      backends.set(spec.key, b)
      start(b)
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

    /** Stop one backend and everything it spawned. Resolves once it is gone
     *  (a second call during a stop waits for the same one). */
    stop(key) {
      const b = backends.get(key)
      if (!b) return stopping.get(key) ?? Promise.resolve()
      backends.delete(key)
      const done = stopOne(b).finally(() => { if (stopping.get(key) === done) stopping.delete(key) })
      stopping.set(key, done)
      return done
    },

    async stopAll() {
      await Promise.all([...backends.keys()].map((k) => this.stop(k)))
      await Promise.all([...stopping.values()])
    },

    /** Last resort from a synchronous process 'exit' handler. */
    killAllSync() {
      const table = processTableSync()
      for (const b of backends.values()) {
        b.stopping = true
        if (b.timer) clearTimeout(b.timer)
        clearTimeout(b.livenessTimer)
        if (b.proc) signalTree(treeOf(b.proc.pid, table), 'SIGTERM')
      }
    },

    keys: () => [...backends.keys()],
  }

  /** The work of `stop`: TERM to the whole tree, KILL to whatever is left. */
  async function stopOne(b) {
    const key = b.key
    b.stopping = true
    b.state = 'stopped'
    if (b.timer) clearTimeout(b.timer)
    clearInterval(b.treeTimer)
    clearTimeout(b.livenessTimer)
    settleWaiters(b, false)
    const proc = b.proc
    if (!proc || proc.exitCode != null || proc.signalCode != null) return
    // The tree is read while Vite still holds it together: once Vite exits,
    // a detached `claude` run is re-parented away and can no longer be found.
    const tree = treeOf(proc.pid, await processTable())
    signalTree(tree, 'SIGTERM')
    const deadline = Date.now() + stopGraceMs
    while (Date.now() < deadline && [...tree.pids].some(alive)) await sleep(50)
    // Whatever ignored TERM; anything Vite started during the grace period too.
    if (proc.exitCode == null && proc.signalCode == null) for (const p of treeOf(proc.pid, await processTable()).pids) tree.pids.add(p)
    signalTree(tree, 'SIGKILL')
    // Gone for certain — its port free, its record removed — before a
    // launch waiting on this stop goes ahead.
    await exited(proc, 2000)
    log(`[gate] backend "${key}" stopped`)
  }

  function view(b) {
    return {
      key: b.key,
      /** What it was started with (the gate compares it after a gate.json edit). */
      spec: b.spec,
      get state() { return b.state },
      get port() { return b.port },
      get pid() { return b.proc?.pid ?? null },
      /** This spawn's token, for the proxy to send on (null between spawns). */
      get token() { return b.token ?? null },
      get lastError() { return b.lastError },
      get failures() { return b.failures },
      /** Since when it has been trying to start without being ready; null while ready. */
      get notReadySince() { return b.notReadySince },
      /** Where its output goes. */
      logFile: path.join(logsDir, `${b.key}.log`),
    }
  }
}
