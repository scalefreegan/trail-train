// The crew export's single-file shell, built once for everyone who is not
// the owner.
//
// scripts/crew-export.mjs builds that shell from <root>/web, and a friend's
// root has none of what the build needs there: no crew.html, no
// vite.crew.config.ts, no node_modules (only web/src, linked). Its own way
// out is TRAIL_CREW_SHELL, a prebuilt shell — web/tests/launch.mjs uses it for
// the test suite the same way. So the gate builds the shell from the checkout
// once, at startup, into its own home rather than the checkout's
// web/dist-crew (which the owner's exports rebuild on their own schedule, and
// empty as they do), and hands the path to every friend's backend.
//
// The owner's backend is not given it: their exports go on rebuilding from
// the checkout whenever its sources are newer, as they always have. A
// friend's shell is as new as the gate's last start.
//
// A build that fails is said loudly and leaves TRAIL_CREW_SHELL unset: the
// gate and everything else still run, only a friend's crew export fails (with
// the build error in that backend's log) until the gate is restarted.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** What the crew build writes (scripts/crew-export.mjs SHELL_FILE). */
export const SHELL_FILE = 'crew.html'

/**
 * Build the shell from `checkout` into `outDir`.
 * @param {{checkout: string, outDir: string, log?: (m: string) => void, timeoutMs?: number,
 *   env?: NodeJS.ProcessEnv}} o
 * @returns {Promise<string|null>} the shell's path, or null when it could not be built
 */
export function buildCrewShell({ checkout, outDir, log = (m) => console.error(m), timeoutMs = 180_000, env = process.env }) {
  const web = path.join(checkout, 'web')
  const shell = path.join(outDir, SHELL_FILE)
  const fail = (why) => {
    log(`[gate] !! could not build the crew export's shell for invited people: ${why}\n[gate] !! their "export for crew" will fail until the gate is restarted; the owner's is not affected`)
    return null
  }
  try {
    fs.mkdirSync(path.dirname(outDir), { recursive: true, mode: 0o700 })
  } catch (e) {
    return Promise.resolve(fail(e.message))
  }
  // Nothing of a person's root or the gate's own settings belongs in a
  // build of the checkout's code.
  const buildEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('TRAIL_')))
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(process.execPath,
        [path.join(web, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--config', 'vite.crew.config.ts', '--outDir', outDir, '--emptyOutDir', '--logLevel', 'warn'],
        { cwd: web, env: buildEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return resolve(fail(e.message))
    }
    let out = ''
    const keep = (d) => { out = (out + d).slice(-2000) }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    timer.unref()
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result())
    }
    child.on('error', (e) => finish(() => fail(e.message)))
    child.on('close', (code, signal) => finish(() => {
      if (code === 0 && fs.existsSync(shell)) {
        log(`[gate] crew export shell for invited people built at ${shell}`)
        return shell
      }
      const last = out.trim().split('\n').slice(-6).join('\n')
      return fail(`vite build ${signal ? `was killed (${signal}${signal === 'SIGKILL' ? `, over ${Math.round(timeoutMs / 1000)} s` : ''})` : `exited ${code}`}${last ? `:\n${last}` : ''}`)
    }))
  })
}
