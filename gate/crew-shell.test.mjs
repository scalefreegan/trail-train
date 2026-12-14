// The crew export's shell for invited people: built from this checkout into
// the gate's home (never the checkout's own web/dist-crew), a failed build
// said loudly and left unset, and a friend's backend — never the owner's —
// started with it.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { buildCrewShell } from './crew-shell.mjs'
import { startGate } from './harness.mjs'
import { CHECKOUT, FRIEND, OWNER, tmpDir } from './testkit.mjs'

const FETCH = { 'sec-fetch-mode': 'cors', accept: 'application/json' }

// The real build needs the checkout's web deps, which `npm ci` in gate/ alone
// does not install: skipped (and said why) rather than failed without them.
const VITE = path.join(CHECKOUT, 'web', 'node_modules', 'vite', 'bin', 'vite.js')
const NO_WEB_DEPS = !fs.existsSync(VITE) && `needs web deps (${VITE} is missing) — run \`npm ci\` in web/`

test('the shell is built from the checkout into the gate home, one self-contained file', { timeout: 180_000, skip: NO_WEB_DEPS }, async (t) => {
  const home = await tmpDir(t)
  const checkoutShell = path.join(CHECKOUT, 'web', 'dist-crew', 'crew.html')
  const before = fs.statSync(checkoutShell, { throwIfNoEntry: false })?.mtimeMs ?? null
  const logs = []
  const shell = await buildCrewShell({ checkout: CHECKOUT, outDir: path.join(home, 'crew-shell'), log: (m) => logs.push(m) })
  assert.equal(shell, path.join(home, 'crew-shell', 'crew.html'), logs.join('\n'))
  const html = fs.readFileSync(shell, 'utf8')
  assert.match(html, /id="crew-data"/, 'the block crew-export.mjs fills in')
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+stylesheet/, 'nothing left pointing outside the file')
  assert.deepEqual(fs.readdirSync(path.join(home, 'crew-shell')), ['crew.html'])
  assert.equal(fs.statSync(checkoutShell, { throwIfNoEntry: false })?.mtimeMs ?? null, before, 'the checkout\'s own dist-crew is not touched')
})

test('a build that cannot run says so loudly and leaves the shell unset', async (t) => {
  const home = await tmpDir(t)
  const logs = []
  const shell = await buildCrewShell({ checkout: path.join(home, 'no-checkout'), outDir: path.join(home, 'crew-shell'), log: (m) => logs.push(m) })
  assert.equal(shell, null)
  assert.match(logs.join('\n'), /!! could not build the crew export's shell/)
  assert.match(logs.join('\n'), /the owner's is not affected/)
})

test('a friend\'s backend waits for the shell and is started with it and a Vite cache of its own; the owner\'s with neither', async (t) => {
  let built
  const crewShell = new Promise((r) => { built = r })
  const g = await startGate(t, { crewShell })
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const { id } = JSON.parse(fs.readFileSync(path.join(g.home, 'users.json'), 'utf8'))['friend-sub']
  const early = await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })
  assert.equal(early.status, 503, 'told it is starting, not held open until the build ends')
  assert.equal(early.json.code, 'starting')
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(g.supervisor.specs.find((s) => s.key === id), undefined, 'not started before the shell is ready')
  built('/gate-home/crew-shell/crew.html')
  await g.gate.idle()
  assert.equal((await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })).status, 200)
  const spec = g.supervisor.specs.find((s) => s.key === id)
  assert.equal(spec.env.TRAIL_CREW_SHELL, '/gate-home/crew-shell/crew.html')
  assert.equal(spec.env.TRAIL_VITE_CACHE_DIR, path.join(g.home, 'users', id, 'root', '.trail', 'vite-cache'))

  await g.signIn({ email: OWNER, sub: 'owner-sub' })
  await g.gate.idle()
  const owner = g.supervisor.specs.find((s) => s.key === 'owner')
  assert.equal(owner.env.TRAIL_CREW_SHELL, undefined, 'the owner\'s export rebuilds from the checkout, as it always has')
  assert.equal(owner.env.TRAIL_VITE_CACHE_DIR, undefined, 'the owner keeps web/node_modules/.vite')
})
