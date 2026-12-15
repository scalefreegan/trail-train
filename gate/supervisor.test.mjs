// The supervisor against a fake backend (fixtures/fake-backend.mjs) instead
// of Vite: start and health-wait, the environment each kind of backend gets,
// restart with backoff after a crash, and that stopping one takes what it
// spawned down with it.

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { validateConfig } from './config.mjs'
import { backendSpec, createSupervisor, freePort, portIsFree, probe, viteCommand } from './supervisor.mjs'
import { CLIENT_ID, OWNER, TAILNET, tmpDir } from './testkit.mjs'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const FAKE = path.join(FIXTURES, 'fake-backend.mjs')
const fakeCommand = ({ port }) => ({ command: process.execPath, args: [FAKE, '--port', String(port)], cwd: path.dirname(FAKE) })
const config = validateConfig({ googleClientId: CLIENT_ID, owner: OWNER, origins: ['http://localhost:38100', TAILNET], defaultDailyAgentRuns: 7 })

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
async function until(what, fn, ms = 5000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(`timed out waiting for ${what}`)
}
/** Ask a supervised backend directly, carrying its token as the gate would. */
const getJson = async (b, p = '/') => (await fetch(`http://127.0.0.1:${b.port}${p}`, { headers: { 'x-trail-backend-token': b.token } })).json()

function supervise(t, logsDir, extra = {}) {
  const logs = []
  const sup = createSupervisor({ logsDir, command: fakeCommand, backoffMs: { initial: 50, max: 400, resetAfter: 60_000 }, log: (m) => logs.push(m), ...extra })
  t.after(() => sup.stopAll())
  return { sup, logs }
}

test('a backend starts, is health-waited, gets its environment, logs to logs/<key>.log, and stops', async (t) => {
  const home = await tmpDir(t)
  const { sup } = supervise(t, path.join(home, 'logs'))
  const childPidFile = path.join(home, 'child.pid')
  const spec = backendSpec({
    key: 'a1b2c3d4e5f6', owner: false, config, dailyAgentRuns: 3,
    paths: { root: '/r/root', secrets: '/r/secrets' },
    baseEnv: { PATH: process.env.PATH, FAKE_CHILD_PIDFILE: childPidFile, FAKE_COUNTER: path.join(home, 'starts') },
  })
  const b = sup.ensure(spec)
  assert.equal(b.state, 'starting')
  sup.ensure(spec)
  sup.ensure(spec)
  assert.equal(await sup.waitReady(spec.key, 5000), true)
  assert.equal(b.state, 'ready')
  assert.equal(fs.readFileSync(path.join(home, 'starts'), 'utf8').length, 1, 'ensure is idempotent per key: one process')

  const seen = await getJson(b)
  assert.deepEqual(seen.env, {
    TRAIL_GATED: '1',
    TRAIL_ALLOWED_ORIGINS: `http://localhost:38100,${TAILNET}`,
    TRAIL_PROJECT_ROOT: '/r/root',
    TRAIL_SECRETS_HOME: '/r/secrets',
    TRAIL_AGENT_DAILY_CAP: '3',
    TRAIL_VITE_CACHE_DIR: '/r/root/.trail/vite-cache',
    TRAIL_PORT: String(b.port),
    TRAIL_BACKEND_TOKEN: b.token,
  })
  assert.match(b.token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes')
  const without = await fetch(`http://127.0.0.1:${b.port}/`)
  assert.equal(without.status, 403, 'the backend itself refuses a request that did not come through the gate')
  const log = fs.readFileSync(path.join(home, 'logs', 'a1b2c3d4e5f6.log'), 'utf8')
  assert.match(log, /gate: starting backend "a1b2c3d4e5f6" on 127\.0\.0\.1:\d+ \(root \/r\/root\)/)
  await until('the backend\'s own output in its log', () => fs.readFileSync(path.join(home, 'logs', 'a1b2c3d4e5f6.log'), 'utf8').includes('fake backend listening'))
  assert.equal(fs.statSync(path.join(home, 'logs', 'a1b2c3d4e5f6.log')).mode & 0o777, 0o600)

  await until('the grandchild pid file', () => fs.existsSync(childPidFile))
  const grandchild = Number(fs.readFileSync(childPidFile, 'utf8'))
  assert.ok(alive(grandchild))
  await sup.stop(spec.key)
  assert.equal(sup.get(spec.key), null)
  await until('the backend to be gone', () => !alive(seen.pid))
  await until('what it spawned to be gone too', () => !alive(grandchild))
})

test('a crash is restarted with backoff, on a fresh port, and comes back ready', async (t) => {
  const home = await tmpDir(t)
  const { sup, logs } = supervise(t, path.join(home, 'logs'))
  const b = sup.ensure(backendSpec({ key: 'abcabcabcabc', owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, baseEnv: { PATH: process.env.PATH } }))
  assert.equal(await sup.waitReady(b.key, 5000), true)
  const before = await getJson(b)
  await fetch(`http://127.0.0.1:${b.port}/crash`, { headers: { 'x-trail-backend-token': b.token } }).then((r) => r.text())
  await until('the crash to be noticed', () => b.state !== 'ready')
  assert.equal(await sup.waitReady(b.key, 5000), true)
  const after = await getJson(b)
  assert.notEqual(after.pid, before.pid, 'a new process')
  assert.equal(b.failures, 1)
  assert.ok(logs.some((m) => /exited \(code 7\); restarting in 50 ms/.test(m)), logs.join('\n'))
})

test('a backend that will not boot is retried with growing delays until it does', async (t) => {
  const home = await tmpDir(t)
  const { sup, logs } = supervise(t, path.join(home, 'logs'))
  const counter = path.join(home, 'starts')
  const b = sup.ensure(backendSpec({ key: 'deadbeef0001', owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, baseEnv: { PATH: process.env.PATH, FAKE_COUNTER: counter, FAKE_CRASH_FIRST: '3' } }))
  assert.equal(await sup.waitReady(b.key, 5000), true)
  assert.equal(fs.readFileSync(counter, 'utf8').length, 4, 'three refusals, then up')
  const delays = logs.map((m) => m.match(/restarting in (\d+) ms/)?.[1]).filter(Boolean).map(Number)
  assert.deepEqual(delays, [50, 100, 200], 'doubling each time')
})

test('a stop during the backoff wait means no restart', async (t) => {
  const home = await tmpDir(t)
  const { sup } = supervise(t, path.join(home, 'logs'), { backoffMs: { initial: 300, max: 300, resetAfter: 60_000 } })
  const counter = path.join(home, 'starts')
  const b = sup.ensure(backendSpec({ key: 'feedfeed0001', owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, baseEnv: { PATH: process.env.PATH, FAKE_COUNTER: counter, FAKE_CRASH_FIRST: '99' } }))
  await until('the first failed start', () => b.state === 'backoff')
  await sup.stop(b.key)
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(fs.readFileSync(counter, 'utf8').length, 1, 'never started again')
})

test('stopping a backend takes its detached runs with it — their own session and group, SIGTERM ignored, children and all', async (t) => {
  const home = await tmpDir(t)
  const { sup } = supervise(t, path.join(home, 'logs'), { stopGraceMs: 300 })
  const pidFile = path.join(home, 'run.pids')
  const b = sup.ensure(backendSpec({ key: 'c0ffee000001', owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, baseEnv: { PATH: process.env.PATH, FAKE_DETACHED_PIDFILE: pidFile } }))
  assert.equal(await sup.waitReady(b.key, 5000), true)
  await until('the detached run to be under way', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').includes(' '))
  const [run, child] = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number)
  t.after(() => { for (const p of [run, child]) try { process.kill(p, 'SIGKILL') } catch { /* gone, as it should be */ } })
  assert.ok(alive(run) && alive(child))
  await sup.stop(b.key)
  await until('the detached run to be gone', () => !alive(run))
  await until('and what it started', () => !alive(child))
})

test('a backend that dies on its own takes its detached runs with it too, and is restarted', async (t) => {
  const home = await tmpDir(t)
  const { sup, logs } = supervise(t, path.join(home, 'logs'), { stopGraceMs: 300, treeEveryMs: 100 })
  const pidFile = path.join(home, 'run.pids')
  const b = sup.ensure(backendSpec({ key: 'c0ffee000002', owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, baseEnv: { PATH: process.env.PATH, FAKE_DETACHED_PIDFILE: pidFile } }))
  assert.equal(await sup.waitReady(b.key, 5000), true)
  await until('the detached run to be under way', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').includes(' '))
  const [run, child] = fs.readFileSync(pidFile, 'utf8').split(' ').map(Number)
  t.after(() => { for (const p of [run, child]) try { process.kill(p, 'SIGKILL') } catch { /* gone, as it should be */ } })
  await new Promise((r) => setTimeout(r, 400)) // a reading of the tree or two
  fs.rmSync(pidFile)
  await fetch(`http://127.0.0.1:${b.port}/crash`, { headers: { 'x-trail-backend-token': b.token } }).then((r) => r.text())
  await until('the detached run to be gone', () => !alive(run))
  await until('and what it started', () => !alive(child))
  assert.ok(logs.some((m) => /left \d+ process\(es\) running/.test(m)), logs.join('\n'))
  assert.equal(await sup.waitReady(b.key, 5000), true, 'and the backend is back')
})

test('a backend that stops answering (SIGSTOP) is noticed, no longer ready, killed and restarted — and only that one', async (t) => {
  const home = await tmpDir(t)
  const { sup, logs } = supervise(t, path.join(home, 'logs'), { liveness: { everyMs: 100, timeoutMs: 300, misses: 2 } })
  const spec = (key) => backendSpec({ key, owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, baseEnv: { PATH: process.env.PATH } })
  const hung = sup.ensure(spec('5709ed000001'))
  const other = sup.ensure(spec('5709ed000002'))
  assert.equal(await sup.waitReady(hung.key, 5000), true)
  assert.equal(await sup.waitReady(other.key, 5000), true)
  const [hungPid, otherPid] = [hung.pid, other.pid]
  t.after(() => { try { process.kill(hungPid, 'SIGKILL') } catch { /* gone, as it should be */ } })

  await new Promise((r) => setTimeout(r, 600)) // several healthy checks: nothing restarted
  assert.deepEqual([hung.pid, other.pid], [hungPid, otherPid], 'a backend that answers is left alone')

  process.kill(hungPid, 'SIGSTOP')
  await until('the hung backend to stop counting as ready', () => hung.state !== 'ready', 5000)
  await until('it to be killed', () => !alive(hungPid), 5000)
  assert.equal(await sup.waitReady(hung.key, 5000), true, 'and restarted')
  assert.notEqual(hung.pid, hungPid, 'a new process')
  assert.ok(logs.some((m) => /stopped answering on 127\.0\.0\.1:\d+ \(no answer to 2 checks/.test(m)), logs.join('\n'))
  assert.match(hung.lastError, /stopped answering/)
  assert.deepEqual([other.state, other.pid], ['ready', otherPid], 'the other backend never noticed')
})

/** A server in this process standing in for something left on a port. */
async function squatter(t, port = 0) {
  const srv = http.createServer((_q, r) => r.end('{"stale":true}'))
  await new Promise((r) => srv.listen(port, '127.0.0.1', r))
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()) }))
  return srv
}

test('a fixed port already taken is reported with the pid holding it, never counted ready, and used once it is free', async (t) => {
  const home = await tmpDir(t)
  const stale = await squatter(t)
  const port = stale.address().port
  const { sup, logs } = supervise(t, path.join(home, 'logs'))
  const b = sup.ensure({ key: 'owner', port, env: { PATH: process.env.PATH } })
  await until('the clash to be logged', () => logs.some((m) => m.includes(`127.0.0.1:${port} is already taken by pid ${process.pid}`)))
  await new Promise((r) => setTimeout(r, 400))
  assert.notEqual(b.state, 'ready', 'the leftover is not this person\'s app')
  await new Promise((r) => { stale.closeAllConnections?.(); stale.close(r) })
  assert.equal(await sup.waitReady('owner', 5000), true)
  const seen = await getJson(b)
  assert.equal(seen.port, port, 'the backend the supervisor started answers there now')
  assert.equal(seen.pid, b.pid)
})

test('something else answering on a backend\'s port never makes it ready', async (t) => {
  const home = await tmpDir(t)
  const logs = []
  // The port is free when picked; something else grabs it before the
  // backend (which here never listens at all) gets to.
  const command = ({ port }) => {
    squatter(t, port)
    return { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: home }
  }
  const sup = createSupervisor({ logsDir: path.join(home, 'logs'), command, stopGraceMs: 200, log: (m) => logs.push(m) })
  t.after(() => sup.stopAll())
  const b = sup.ensure({ key: 'abcdef000001', port: null, env: { PATH: process.env.PATH } })
  await until('the impostor to be noticed', () => logs.some((m) => /something else answers on 127\.0\.0\.1:\d+, not the process just started/.test(m)))
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(b.state, 'starting')
  assert.equal(await sup.waitReady(b.key, 50), false)
})

test('each spawn has a token of its own, and a listener that refuses it is not ready', async (t) => {
  const home = await tmpDir(t)
  const { sup } = supervise(t, path.join(home, 'logs'))
  const b = sup.ensure(backendSpec({ key: 'abcabc000002', owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, baseEnv: { PATH: process.env.PATH } }))
  assert.equal(await sup.waitReady(b.key, 5000), true, 'the health probe carries the token')
  const first = b.token
  await fetch(`http://127.0.0.1:${b.port}/crash`, { headers: { 'x-trail-backend-token': first } }).then((r) => r.text())
  await until('the crash to be noticed', () => b.state !== 'ready')
  assert.equal(await sup.waitReady(b.key, 5000), true)
  assert.notEqual(b.token, first, 'a restart is a new token')
  assert.equal((await getJson(b)).env.TRAIL_BACKEND_TOKEN, b.token)

  // A leftover backend holds some other gate's token: it answers, but only
  // with a refusal.
  const other = http.createServer((q, r) => { r.statusCode = q.headers['x-trail-backend-token'] === 'theirs' ? 200 : 403; r.end() })
  await new Promise((r) => other.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => other.close(r)))
  assert.equal(await probe(other.address().port, '/', 'theirs'), true)
  assert.equal(await probe(other.address().port, '/', 'ours'), false)
})

test('the owner\'s backend runs on the checkout with machine-level stores and no cap; inherited TRAIL_* never leak in', () => {
  const inherited = { TRAIL_BACKEND_TOKEN: 'stale', PATH: '/bin', HOME: '/Users/owner', TRAIL_PROJECT_ROOT: '/stale/export', TRAIL_SECRETS_HOME: '/stale', TRAIL_AGENT_DAILY_CAP: '0', TRAIL_ALLOWED_ORIGINS: 'http://evil.example', TRAIL_GATE_HOME: '/x', TRAIL_FAKE_AGENT: '/keep/me.json', TRAIL_VITE_CACHE_DIR: '/stale/cache', TRAIL_CREW_SHELL: '/stale/crew.html' }
  const owner = backendSpec({ key: 'owner', owner: true, config, dailyAgentRuns: null, crewShell: '/gate/crew-shell/crew.html', baseEnv: inherited })
  assert.equal(owner.port, 38110, 'the owner\'s fixed port from gate.json')
  assert.deepEqual(owner.env, {
    PATH: '/bin', HOME: '/Users/owner', TRAIL_FAKE_AGENT: '/keep/me.json',
    TRAIL_GATED: '1', TRAIL_ALLOWED_ORIGINS: `http://localhost:38100,${TAILNET}`,
  })
  const friend = backendSpec({ key: 'a1', owner: false, config, dailyAgentRuns: null, paths: { root: '/r', secrets: '/s' }, baseEnv: inherited })
  assert.equal(friend.port, null, 'an ephemeral port, picked at each start')
  assert.equal(friend.env.TRAIL_AGENT_DAILY_CAP, '7', 'the default cap when the person has none of their own')
  assert.equal(friend.env.HOME, '/Users/owner', 'HOME stays: `claude -p` runs on the owner\'s account by design')
  assert.equal(friend.env.TRAIL_VITE_CACHE_DIR, '/r/.trail/vite-cache', 'a Vite dependency cache of their own, not the checkout\'s')
  assert.equal(friend.env.TRAIL_CREW_SHELL, undefined, 'no shell built, none passed — never the inherited one')
  const withShell = backendSpec({ key: 'a1', owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, crewShell: '/gate/crew-shell/crew.html', baseEnv: inherited })
  assert.equal(withShell.env.TRAIL_CREW_SHELL, '/gate/crew-shell/crew.html')
  assert.throws(() => backendSpec({ key: 'a1', owner: false, config, dailyAgentRuns: 1 }), /root and secrets/)
})

test('the real command is the checkout\'s own vite, loopback only, strict port', () => {
  const c = viteCommand('/co')({ port: 40001 })
  assert.equal(c.command, process.execPath)
  assert.deepEqual(c.args, ['/co/web/node_modules/vite/bin/vite.js', '--port', '40001', '--host', '127.0.0.1', '--strictPort'])
  assert.equal(c.cwd, '/co/web')
})

test('a restart on the owner\'s fixed port waits for the old process to be gone: no false "already taken", no backoff', async (t) => {
  const home = await tmpDir(t)
  const port = await freePort()
  const { sup, logs } = supervise(t, path.join(home, 'logs'), { backoffMs: { initial: 1000, max: 1000, resetAfter: 60_000 } })
  const spec = { key: 'owner', port, env: { PATH: process.env.PATH } }
  sup.ensure(spec)
  assert.equal(await sup.waitReady('owner', 5000), true)
  const before = sup.get('owner').pid
  // An edit to gate.json restarts the owner's backend; the browser's HMR
  // client reconnects at once, which asks for the backend again while the
  // old Vite still holds the port.
  const stopped = sup.stop('owner')
  const b = sup.ensure(spec)
  assert.equal(await sup.waitReady('owner', 5000), true)
  await stopped
  assert.ok(!logs.some((m) => m.includes('already taken')), logs.join('\n'))
  assert.equal(b.failures, 0, 'no backoff')
  assert.notEqual(b.pid, before, 'a new process')
  assert.equal((await getJson(b)).pid, b.pid)
})

test('each spawn is written down — pid, port, start time, command, mode 600 — and the record goes when it stops', async (t) => {
  const home = await tmpDir(t)
  const pidDir = path.join(home, 'backends')
  const { sup } = supervise(t, path.join(home, 'logs'), { pidDir })
  const spec = backendSpec({ key: 'beef00000001', owner: false, config, dailyAgentRuns: 1, paths: { root: '/r', secrets: '/s' }, baseEnv: { PATH: process.env.PATH } })
  const b = sup.ensure(spec)
  assert.equal(await sup.waitReady(b.key, 5000), true)
  const file = path.join(pidDir, 'beef00000001.json')
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(rec).sort(), ['command', 'lstart', 'pid', 'port'])
  assert.equal(rec.pid, b.pid)
  assert.equal(rec.port, b.port)
  assert.equal(rec.command, `${process.execPath} ${FAKE} --port ${b.port}`)
  assert.match(rec.lstart, /^\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.statSync(pidDir).mode & 0o777, 0o700)

  // A crash: the record follows the new process.
  const first = b.pid
  await fetch(`http://127.0.0.1:${b.port}/crash`, { headers: { 'x-trail-backend-token': b.token } }).then((r) => r.text())
  await until('the crash to be noticed', () => b.state !== 'ready')
  assert.equal(await sup.waitReady(b.key, 5000), true)
  await until('the new process to be written down', () => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).pid === b.pid)
  assert.notEqual(b.pid, first)

  await sup.stop(b.key)
  assert.equal(fs.existsSync(file), false, 'a clean stop leaves no record')
})

/** One column of `ps` for `pid`, or null once it is gone. */
function ps(pid, column) {
  try { return execFileSync('ps', ['-o', `${column}=`, '-ww', '-p', String(pid)], { encoding: 'utf8' }).trim() } catch { return null }
}

/** Start the gate stand-in (fixtures/gate-standin.mjs) and wait for its
 *  backends; everything it started is killed when the test ends, whatever
 *  happens in between. */
async function standInGate(t, { pidDir, logsDir, ownerPort, env = {} }) {
  const gate = spawn(process.execPath, [path.join(FIXTURES, 'gate-standin.mjs'), pidDir, logsDir, String(ownerPort)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } })
  const pids = [gate.pid]
  t.after(() => { for (const p of pids) try { process.kill(p, 'SIGKILL') } catch { /* gone */ } })
  let err = ''
  gate.stderr.on('data', (d) => { err += d })
  const line = await new Promise((resolve, reject) => {
    let out = ''
    gate.stdout.on('data', (d) => { out += d; const m = out.match(/ready (\d+) (\d+)/); if (m) resolve(m) })
    gate.on('exit', (code) => reject(new Error(`the stand-in gate exited (${code}): ${err}`)))
  })
  const [owner, friend] = [Number(line[1]), Number(line[2])]
  pids.push(owner, friend)
  return { gate, owner, friend, pids }
}

/** SIGKILL the stand-in, as Force Quit would; its backends live on, orphaned. */
async function killOutright(standIn) {
  const gone = new Promise((r) => standIn.gate.once('exit', r))
  standIn.gate.kill('SIGKILL')
  await gone
  await until('its backends to be orphaned', () => ps(standIn.owner, 'ppid') === '1' && ps(standIn.friend, 'ppid') === '1')
}

test('a gate killed outright: the next one ends every backend it left running, detached runs too, and the owner starts on its port', async (t) => {
  const home = await tmpDir(t)
  const pidDir = path.join(home, 'backends')
  const logsDir = path.join(home, 'logs')
  const ownerPort = await freePort()
  const runFile = path.join(home, 'run.pids')
  const old = await standInGate(t, { pidDir, logsDir, ownerPort, env: { FAKE_DETACHED_PIDFILE: runFile } })
  await until('the owner\'s detached run to be under way', () => fs.existsSync(runFile) && fs.readFileSync(runFile, 'utf8').includes(' '))
  const [run, runChild] = fs.readFileSync(runFile, 'utf8').split(' ').map(Number)
  old.pids.push(run, runChild)
  await killOutright(old)
  assert.ok(alive(old.owner) && alive(old.friend) && alive(run), 'left running, as a killed gate leaves them')

  const { sup, logs } = supervise(t, logsDir, { pidDir, stopGraceMs: 300 })
  const b = sup.ensure({ key: 'owner', port: ownerPort, env: { PATH: process.env.PATH } })
  assert.equal(await sup.waitReady('owner', 8000), true, logs.join('\n'))
  assert.notEqual(b.pid, old.owner)
  assert.equal((await getJson(b)).pid, b.pid, 'the new backend answers on the owner\'s port')
  for (const [what, pid] of [['the old owner backend', old.owner], ['the friend\'s, on a port nobody asked about', old.friend], ['the detached run, which ignores TERM', run], ['what it started', runChild]]) {
    await until(`${what} to be gone`, () => !alive(pid))
  }
  assert.ok(logs.some((m) => m.includes(`pid ${old.owner} (127.0.0.1:${ownerPort}) was left running by a gate that was killed`)), logs.join('\n'))
  assert.ok(!logs.some((m) => m.includes('already taken')), logs.join('\n'))
  assert.equal(fs.existsSync(path.join(pidDir, 'f00d00000001.json')), false, 'the friend\'s record went with it')
  assert.equal(JSON.parse(fs.readFileSync(path.join(pidDir, 'owner.json'), 'utf8')).pid, b.pid, 'the owner\'s record is the new process')
})

test('the owner\'s port held by another gate\'s live backend is refused and left alone — and ended once that gate is killed', async (t) => {
  const home = await tmpDir(t)
  const pidDir = path.join(home, 'backends')
  const logsDir = path.join(home, 'logs')
  const ownerPort = await freePort()
  const { sup, logs } = supervise(t, logsDir, { pidDir, stopGraceMs: 300, backoffMs: { initial: 100, max: 200, resetAfter: 60_000 } })
  const other = await standInGate(t, { pidDir, logsDir, ownerPort })
  const b = sup.ensure({ key: 'owner', port: ownerPort, env: { PATH: process.env.PATH } })
  await until('the refusal', () => logs.some((m) => m.includes(`is already taken by pid ${other.owner}, the backend of another gate that is still running (pid ${other.gate.pid})`)))
  await new Promise((r) => setTimeout(r, 300))
  assert.ok(alive(other.owner), 'a gate that is still running keeps its backend')
  assert.notEqual(b.state, 'ready')

  await killOutright(other)
  assert.equal(await sup.waitReady('owner', 8000), true, logs.join('\n'))
  await until('the orphan to be gone', () => !alive(other.owner))
  assert.equal((await getJson(b)).pid, b.pid)
})

test('a record that does not match the process now under its pid ends nothing: the holder is refused loudly and left alone', async (t) => {
  const home = await tmpDir(t)
  const pidDir = path.join(home, 'backends')
  const port = await freePort()
  // Something else on the port, with a record that names its pid and
  // command but another start time (a pid the OS handed out again).
  const holder = spawn(process.execPath, ['-e', `require('node:http').createServer((q, r) => r.end()).listen(${port}, '127.0.0.1'); setInterval(() => {}, 1000)`], { stdio: 'ignore' })
  t.after(() => { try { holder.kill('SIGKILL') } catch { /* gone */ } })
  await until('the holder to listen on the port', async () => !(await portIsFree(port)))
  fs.mkdirSync(pidDir, { recursive: true })
  const forged = { pid: holder.pid, port, lstart: 'Mon Jan  1 00:00:00 2024', command: ps(holder.pid, 'command') }
  fs.writeFileSync(path.join(pidDir, 'owner.json'), JSON.stringify(forged))
  const { sup, logs } = supervise(t, path.join(home, 'logs'), { pidDir })
  await until('the stale record to be dropped at startup', () => !fs.existsSync(path.join(pidDir, 'owner.json')))
  assert.ok(alive(holder.pid))
  fs.writeFileSync(path.join(pidDir, 'owner.json'), JSON.stringify(forged))
  const b = sup.ensure({ key: 'owner', port, env: { PATH: process.env.PATH } })
  await until('the refusal', () => logs.some((m) => m.includes(`is already taken by pid ${holder.pid}, which no gate here started — stop it (kill ${holder.pid})`)))
  assert.ok(alive(holder.pid), 'never signalled')
  assert.notEqual(b.state, 'ready')
  assert.match(b.lastError, /already taken by pid/)
})

test('a backend whose log cannot be opened fails on its own, with backoff, and comes up once it can — the gate and other backends carry on', async (t) => {
  const home = await tmpDir(t)
  const logsDir = path.join(home, 'logs')
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(e)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  // Its log file's name is taken by a directory: opening it fails (EISDIR),
  // as it would on a full disk or with every descriptor in use.
  fs.mkdirSync(path.join(logsDir, 'badlog.log'), { recursive: true })
  const { sup, logs } = supervise(t, logsDir)
  const bad = sup.ensure({ key: 'badlog', port: null, env: { PATH: process.env.PATH } })
  const good = sup.ensure({ key: 'goodlog', port: null, env: { PATH: process.env.PATH } })
  assert.equal(await sup.waitReady('goodlog', 5000), true, 'the other backend starts')
  await until('the failure counted as a crash and retried', () => bad.failures >= 2)
  assert.notEqual(bad.state, 'ready')
  assert.match(bad.lastError, /could not open its log .*badlog\.log: EISDIR/)
  assert.ok(logs.some((m) => /backend "badlog" could not open its log .* restarting in \d+ ms/.test(m)), logs.join('\n'))
  assert.equal(good.state, 'ready', 'and stays up')
  fs.rmdirSync(path.join(logsDir, 'badlog.log'))
  assert.equal(await sup.waitReady('badlog', 5000), true, 'once the log can be written it starts')
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(unhandled, [], 'nothing reached the process as an unhandled rejection')
})
