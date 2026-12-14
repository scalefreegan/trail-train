// The Dock launcher's handling of backends a killed gate left behind
// (macos/TrailTrain.applescript: orphanPattern and orphanStop). The
// AppleScript itself is never run here — it acts on the live app — but the
// two strings it hands the shell are, for real, with the checkout's path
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
 *  TERM, with a child of its own), writing "<run> <child>" there. */
const VITE_STANDIN = `
const { spawn } = require('node:child_process')
const file = process.env.FAKE_DETACHED_PIDFILE
if (file) {
  const run = "process.on('SIGTERM', () => {}); const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(" + JSON.stringify(file) + ", process.pid + ' ' + g.pid); setInterval(() => {}, 1000)"
  spawn(process.execPath, ['-e', run], { stdio: 'ignore', detached: true }).unref()
}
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
  const left = await orphan(viteCommand(co)({ port: 48110 }), { FAKE_DETACHED_PIDFILE: runFile })
  const friendLeft = await orphan(viteCommand(co)({ port: 51234 }))
  await until('the detached run', () => fs.existsSync(runFile) && fs.readFileSync(runFile, 'utf8').includes(' '))
  const [run, runChild] = fs.readFileSync(runFile, 'utf8').split(' ').map(Number)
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

  const t0 = Date.now()
  execFileSync('/bin/sh', ['-c', stop, 'sh', here])
  const took = Date.now() - t0
  for (const [what, pid] of [['the owner\'s leftover vite', left], ['a friend\'s', friendLeft], ['its detached run, which ignores TERM', run], ['what the run started', runChild]]) {
    await until(`${what} to be gone`, () => !alive(pid), 2000)
  }
  assert.ok(took < 8000, `returns once they are gone (${took} ms)`)
  for (const [what, pid] of [['a live gate\'s backend', live.pid], ['npm run dev\'s vite', npmDev], ['vite build', build], ['another worktree\'s', worktree]]) {
    assert.ok(alive(pid), `${what} is left alone`)
  }
  assert.equal(execFileSync('/bin/sh', ['-c', `${stop}; echo ok`, 'sh', here], { encoding: 'utf8' }).trim(), 'ok', 'with none left, a no-op')
})
