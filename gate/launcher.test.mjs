// The Dock launcher's handling of backends a killed gate left behind
// (macos/TrailTrain.applescript: orphanPattern and orphanStop), and of a gate
// that has to be killed (gateStop). The
// AppleScript itself is never run here — it acts on the live app — but the
// strings it hands the shell are, for real, with the checkout's path
// swapped for a scratch one: what the pattern matches among processes this
// test starts, and what the stop does to them.

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { viteCommand } from './supervisor.mjs'
import { CHECKOUT, tmpDir } from './testkit.mjs'

const SCRIPT = path.join(CHECKOUT, 'macos', 'TrailTrain.applescript')
/** The checkout the installed app runs; the launcher's patterns name it. */
const LIVE = '/Users/brooks/Documents/git/trail-train'

/** A `property name : "…"` string from the AppleScript, unescaped. */
function property(name) {
  const m = fs.readFileSync(SCRIPT, 'utf8').match(new RegExp(`^property ${name} : "((?:[^"\\\\]|\\\\.)*)"$`, 'm'))
  assert.ok(m, `TrailTrain.applescript has ${name}`)
  return m[1].replace(/\\(.)/g, '$1')
}

/** Stands in for vite.js: idles, and with FAKE_DETACHED_PIDFILE starts a run
 *  the way the app starts `claude` (its own session and group, ignoring
 *  TERM, with a child of its own), writing "<its parent> <run> <child>"
 *  there; with FAKE_DEEP_PIDFILE, a script (in the vite's own group) that
 *  starts such a run, as agent-run.mjs does — two levels down. */
const VITE_STANDIN = `
const { spawn } = require('node:child_process')
const run = (file) => "process.on('SIGTERM', () => {}); const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(" + JSON.stringify(file) + ", [process.ppid, process.pid, g.pid].join(' ')); setInterval(() => {}, 1000)"
const detached = (file) => "require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(run(file)) + "], { stdio: 'ignore', detached: true }).unref()"
if (process.env.FAKE_DETACHED_PIDFILE) spawn(process.execPath, ['-e', run(process.env.FAKE_DETACHED_PIDFILE)], { stdio: 'ignore', detached: true }).unref()
if (process.env.FAKE_DEEP_PIDFILE) spawn(process.execPath, ['-e', detached(process.env.FAKE_DEEP_PIDFILE) + '; setInterval(() => {}, 1000)'], { stdio: 'ignore' })
setInterval(() => {}, 1000)
`
/** Stands in for gate/server.mjs: starts one backend exactly as the
 *  supervisor does (detached, vite's arguments) and writes its pid to
 *  FAKE_GATE_PIDFILE. Hung — deaf to TERM — with FAKE_GATE_DEAF; otherwise it
 *  exits on TERM (no real gate exits without stopping its backends first). */
const GATE_STANDIN = `
import { spawn } from 'node:child_process'
import fs from 'node:fs'
process.on('SIGTERM', () => { if (!process.env.FAKE_GATE_DEAF) process.exit(0) })
const vite = spawn(process.execPath, [process.env.FAKE_VITE, '--port', '1', '--host', '127.0.0.1', '--strictPort'], { stdio: 'ignore', detached: true, env: process.env })
fs.writeFileSync(process.env.FAKE_GATE_PIDFILE, String(vite.pid))
setInterval(() => {}, 1000)
`

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const ppid = (pid) => { try { return execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim() } catch { return null } }
async function until(what, fn, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(`timed out waiting for ${what}`)
}

test('the launcher ends exactly the vites a killed gate left running — their detached runs first — and nothing else', async (t) => {
  const pattern = property('orphanPattern')
  const stop = property('orphanStop')
  assert.ok(pattern.includes(LIVE), 'the pattern names the live checkout')

  const dir = await tmpDir(t)
  const co = path.join(dir, 'co')
  const other = path.join(dir, 'other-worktree')
  for (const c of [co, other]) {
    for (const f of ['web/node_modules/vite/bin/vite.js', 'web/node_modules/.bin/vite']) {
      fs.mkdirSync(path.dirname(path.join(c, f)), { recursive: true })
      fs.writeFileSync(path.join(c, f), VITE_STANDIN)
    }
  }
  const here = pattern.replace(LIVE, co.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))

  const started = []
  t.after(() => { for (const p of started) { try { process.kill(-p, 'SIGKILL') } catch { /* not a group */ } try { process.kill(p, 'SIGKILL') } catch { /* gone */ } } })
  /** Start `command args` detached from a process that exits at once, so its
   *  parent is launchd — as a SIGKILLed gate leaves its backends. */
  async function orphan({ command, args, cwd }, env = {}) {
    const code = `const c = require('node:child_process').spawn(${JSON.stringify(command)}, ${JSON.stringify(args)}, { cwd: ${JSON.stringify(cwd)}, detached: true, stdio: 'ignore', env: ${JSON.stringify({ PATH: process.env.PATH, ...env })} }); console.log(c.pid); c.unref()`
    const pid = Number(execFileSync(process.execPath, ['-e', code], { encoding: 'utf8' }).trim())
    started.push(pid)
    await until(`pid ${pid} to be orphaned`, () => ppid(pid) === '1')
    return pid
  }

  const runFile = path.join(dir, 'run.pids')
  // Exactly as the gate's supervisor starts a backend.
  const deepFile = path.join(dir, 'deep.pids')
  const left = await orphan(viteCommand(co)({ port: 48110 }), { FAKE_DETACHED_PIDFILE: runFile, FAKE_DEEP_PIDFILE: deepFile })
  const friendLeft = await orphan(viteCommand(co)({ port: 51234 }))
  await until('the detached run', () => fs.existsSync(runFile) && fs.readFileSync(runFile, 'utf8').includes(' '))
  const [, run, runChild] = fs.readFileSync(runFile, 'utf8').split(' ').map(Number)
  started.push(run, runChild)

  // Never these: a live gate's backend (its parent is the gate — here, this
  // test), the checkout's ordinary `npm run dev` vite, a `vite build`, and
  // another worktree's gate-style backend.
  const liveCmd = viteCommand(co)({ port: 48111 })
  const live = spawn(liveCmd.command, liveCmd.args, { cwd: liveCmd.cwd, stdio: 'ignore', detached: true })
  started.push(live.pid)
  const npmDev = await orphan({ command: process.execPath, args: [path.join(co, 'web/node_modules/.bin/vite')], cwd: path.join(co, 'web') })
  const build = await orphan({ command: process.execPath, args: [path.join(co, 'web/node_modules/vite/bin/vite.js'), 'build'], cwd: path.join(co, 'web') })
  const worktree = await orphan(viteCommand(other)({ port: 48112 }))

  const matched = execFileSync('pgrep', ['-P', '1', '-f', here], { encoding: 'utf8' }).trim().split('\n').map(Number).sort()
  assert.deepEqual(matched, [left, friendLeft].sort(), 'pgrep -P 1 -f orphanPattern')

  await until('the run a script started', () => fs.existsSync(deepFile) && fs.readFileSync(deepFile, 'utf8').includes(' '))
  const [script, deepRun, deepChild] = fs.readFileSync(deepFile, 'utf8').split(' ').map(Number)
  started.push(script, deepRun, deepChild)

  const t0 = Date.now()
  execFileSync('/bin/sh', ['-c', stop, 'sh', here])
  const took = Date.now() - t0
  for (const [what, pid] of [['the owner\'s leftover vite', left], ['a friend\'s', friendLeft], ['its detached run, which ignores TERM', run], ['what the run started', runChild],
    ['the script it ran', script], ['the run that script started, two levels down', deepRun], ['and that run\'s child', deepChild]]) {
    await until(`${what} to be gone`, () => !alive(pid), 2000)
  }
  assert.ok(took < 8000, `returns once they are gone (${took} ms)`)
  for (const [what, pid] of [['a live gate\'s backend', live.pid], ['npm run dev\'s vite', npmDev], ['vite build', build], ['another worktree\'s', worktree]]) {
    assert.ok(alive(pid), `${what} is left alone`)
  }
  assert.equal(execFileSync('/bin/sh', ['-c', `${stop}; echo ok`, 'sh', here], { encoding: 'utf8' }).trim(), 'ok', 'with none left, a no-op')
})

test('the launcher\'s KILL of a hung gate takes everything below it first: its vites, and the runs they started detached, one and two levels down', async (t) => {
  const pattern = property('gatePattern')
  const stop = property('gateStop')
  assert.ok(pattern.includes(LIVE), 'the pattern names the live checkout')

  const dir = await tmpDir(t)
  const co = path.join(dir, 'co')
  const other = path.join(dir, 'other-worktree')
  for (const c of [co, other]) {
    fs.mkdirSync(path.join(c, 'gate'), { recursive: true })
    fs.writeFileSync(path.join(c, 'gate', 'server.mjs'), GATE_STANDIN)
    fs.mkdirSync(path.join(c, 'web/node_modules/vite/bin'), { recursive: true })
    fs.writeFileSync(path.join(c, 'web/node_modules/vite/bin/vite.js'), VITE_STANDIN)
  }
  const here = pattern.replace(LIVE, co.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))

  const started = []
  t.after(() => { for (const p of started) { try { process.kill(p, 'SIGCONT') } catch { /* gone */ } try { process.kill(-p, 'SIGKILL') } catch { /* not a group */ } try { process.kill(p, 'SIGKILL') } catch { /* gone */ } } })
  const pids = async (file, n) => {
    await until(file, () => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim().split(' ').length === n)
    const out = fs.readFileSync(file, 'utf8').trim().split(' ').map(Number)
    started.push(...out)
    return out
  }
  /** A gate as the helper starts one: `node <checkout>/gate/server.mjs`, leading its own group. */
  async function gate(c, name, env = {}) {
    const files = { FAKE_GATE_PIDFILE: path.join(dir, `${name}.vite`), FAKE_DETACHED_PIDFILE: path.join(dir, `${name}.run`), FAKE_DEEP_PIDFILE: path.join(dir, `${name}.deep`) }
    const g = spawn(process.execPath, [path.join(c, 'gate', 'server.mjs')], { detached: true, stdio: 'ignore', env: { PATH: process.env.PATH, FAKE_VITE: path.join(c, 'web/node_modules/vite/bin/vite.js'), ...files, ...env } })
    started.push(g.pid)
    const [vite] = await pids(files.FAKE_GATE_PIDFILE, 1)
    const [, run, runChild] = await pids(files.FAKE_DETACHED_PIDFILE, 3)
    const [script, deepRun, deepChild] = await pids(files.FAKE_DEEP_PIDFILE, 3)
    return { gate: g.pid, vite, run, runChild, script, deepRun, deepChild }
  }
  const hung = await gate(co, 'hung', { FAKE_GATE_DEAF: '1' })
  const elsewhere = await gate(other, 'other')
  const pgid = (pid) => execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  assert.equal(pgid(hung.run), String(hung.run), 'a run leads a group of its own, as `claude` does')
  assert.equal(pgid(hung.deepRun), String(hung.deepRun))

  // TERM is the gate's alone: it stops its own backends. A hung one does not.
  execFileSync('/bin/sh', ['-c', stop, 'sh', here, 'TERM'])
  await new Promise((r) => setTimeout(r, 300))
  for (const [what, pid] of Object.entries(hung)) assert.ok(alive(pid), `TERM: ${what} still there`)

  const t0 = Date.now()
  execFileSync('/bin/sh', ['-c', stop, 'sh', here, 'KILL'])
  for (const [what, pid] of Object.entries(hung)) await until(`${what} to be gone`, () => !alive(pid) || ppid(pid) === null, 2000)
  assert.ok(Date.now() - t0 < 3000)
  for (const [what, pid] of Object.entries(elsewhere)) assert.ok(alive(pid), `another worktree's gate is left alone: its ${what}`)
  assert.equal(execFileSync('/bin/sh', ['-c', `${stop}; echo ok`, 'sh', here, 'KILL'], { encoding: 'utf8' }).trim(), 'ok', 'with no gate left, a no-op')
})
