// What an edit to gate.json does to what is already running, without
// waiting for anybody's next request: a person taken off the list loses
// their open WebSocket and streams, every session and their backend at once;
// a person whose allowance or origins changed gets their backend restarted
// with the new settings, and nobody else's is touched. Sign-out closes what
// that session had open. Backends are the harness's stub (supervisor.test.mjs
// covers the real one); every port is ephemeral.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { test } from 'node:test'

import { startGate } from './harness.mjs'
import { FRIEND, OWNER } from './testkit.mjs'

const FETCH = { 'sec-fetch-mode': 'cors', accept: 'application/json' }

/** Open a WebSocket through the gate; resolves with the upgraded socket. */
function openSocket(g, session) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: g.port, path: '/',
      headers: { host: g.hostHeader, origin: g.local, cookie: `tt_session=${session}`, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    })
    req.on('upgrade', (_res, socket) => resolve(socket))
    req.on('response', (res) => reject(new Error(`no upgrade: ${res.statusCode}`)))
    req.on('error', reject)
    req.end()
  })
}

/** Open the never-ending stream through the gate; resolves once its first event arrives. */
function openStream(g, session) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: g.port, path: '/hold', headers: { host: g.hostHeader, cookie: `tt_session=${session}`, ...FETCH } }, (res) => {
      res.once('data', () => resolve(res))
    })
    req.on('error', reject)
    req.end()
  })
}

/** Resolves true once `stream` closes, false if it is still open after `ms`. */
const closes = (stream, ms = 2000) => new Promise((resolve) => {
  if (stream.destroyed || stream.closed) return resolve(true)
  const t = setTimeout(() => resolve(false), ms)
  stream.once('close', () => { clearTimeout(t); resolve(true) })
  stream.on('error', () => {})
})

const idOf = (g, sub) => JSON.parse(fs.readFileSync(path.join(g.home, 'users.json'), 'utf8'))[sub].id

test('taken off the list: their open WebSocket and stream close, sessions end, backend stops — with no request of theirs', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const { session: owner } = await g.signIn({ email: OWNER, sub: 'owner-sub' })
  const id = idOf(g, 'friend-sub')
  const ws = await openSocket(g, session)
  const sse = await openStream(g, session)
  const ownerWs = await openSocket(g, owner)

  g.rewriteConfig({ users: [] })
  await g.gate.sweep()

  assert.equal(await closes(ws), true, 'the HMR socket')
  assert.equal(await closes(sse), true, 'the stream')
  assert.equal([...g.store._sessions.values()].filter((s) => s.sub === 'friend-sub').length, 0, 'every session of theirs')
  assert.deepEqual(g.supervisor.stopped, [id], 'their backend, and only theirs')
  assert.equal(await closes(ownerWs, 300), false, 'the owner\'s socket stays up')
  ownerWs.destroy()
})

test('the edit is applied when anyone\'s request makes the gate re-read gate.json, too', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const ws = await openSocket(g, session)
  g.rewriteConfig({ users: [] })
  await g.call({ path: '/__gate/health' })
  assert.equal(await closes(ws), true)
  await g.gate.idle()
  assert.deepEqual(g.supervisor.stopped, [idOf(g, 'friend-sub')])
})

test('a changed allowance restarts that person\'s backend with it; the owner\'s is left alone until its own settings change', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const { session: owner } = await g.signIn({ email: OWNER, sub: 'owner-sub' })
  const id = idOf(g, 'friend-sub')
  assert.equal((await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })).status, 200)
  assert.equal(g.supervisor.get(id).spec.env.TRAIL_AGENT_DAILY_CAP, '3')
  const ws = await openSocket(g, session)

  g.rewriteConfig({ users: [{ email: FRIEND, dailyAgentRuns: 0 }] })
  await g.gate.sweep()
  assert.deepEqual(g.supervisor.stopped, [id], 'the friend\'s backend only')
  assert.equal(g.supervisor.get(id).spec.env.TRAIL_AGENT_DAILY_CAP, '0', 'started again with the new allowance')
  assert.equal(await closes(ws), true, 'what was open to the old process is closed')
  assert.equal((await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })).status, 200, 'still signed in')

  g.supervisor.stopped.length = 0
  await g.gate.sweep()
  assert.deepEqual(g.supervisor.stopped, [], 'no edit, no restart')

  const origins = [g.local, 'https://trail.example-tailnet.ts.net', 'https://second.example-tailnet.ts.net']
  g.rewriteConfig({ origins, users: [{ email: FRIEND, dailyAgentRuns: 0 }] })
  await g.gate.sweep()
  assert.deepEqual(g.supervisor.stopped.sort(), [id, 'owner'].sort(), 'new origins reach every backend')
  assert.equal(g.supervisor.get('owner').spec.env.TRAIL_ALLOWED_ORIGINS, origins.join(','))
  assert.equal((await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${owner}` } })).status, 200)
})

test('sign-out closes what that session had open, and only that', async (t) => {
  const g = await startGate(t)
  const { session: laptop } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const { session: phone } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const laptopWs = await openSocket(g, laptop)
  const phoneWs = await openSocket(g, phone)
  assert.equal((await g.call({ method: 'POST', path: '/__gate/logout', headers: { cookie: `tt_session=${laptop}` } })).status, 200)
  assert.equal(await closes(laptopWs), true)
  assert.equal(await closes(phoneWs, 300), false, 'the other device is still signed in')
  phoneWs.destroy()
})

test('a session that runs out closes its connections at the next sweep', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const ws = await openSocket(g, session)
  for (const s of g.store._sessions.values()) s.expiresAt = Date.now() - 1
  await g.gate.sweep()
  assert.equal(await closes(ws), true)
})

test('a request identified just before the edit does not start the backend the edit stopped', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  await g.gate.idle()
  const id = idOf(g, 'friend-sub')
  await g.supervisor.stop(id)
  const started = g.supervisor.specs.length

  // The edit lands while the request is between identify (old gate.json:
  // still on the list) and starting the backend.
  g.rewriteConfig({ users: [] }, { tick: false })
  const touch = g.store.touchSession
  g.store.touchSession = async (...a) => { const r = await touch(...a); g.tick(); return r }
  const r = await g.call({ path: '/x', headers: { ...FETCH, cookie: `tt_session=${session}` } })
  g.store.touchSession = touch
  await g.gate.idle()

  assert.equal(r.status, 401)
  assert.equal(g.supervisor.specs.length, started, 'nothing started')
  assert.equal(g.supervisor.get(id), null)
})

test('two quick edits — an allowance change, then removal while the restart is still stopping — never start the removed person\'s backend again', async (t) => {
  const g = await startGate(t)
  await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  await g.gate.idle()
  const id = idOf(g, 'friend-sub')
  const realStop = g.supervisor.stop.bind(g.supervisor)
  g.supervisor.stop = async (k) => { await new Promise((r) => setTimeout(r, 200)); return realStop(k) } // a Vite taking a moment to exit
  const before = g.supervisor.specs.filter((s) => s.key === id).length
  g.rewriteConfig({ users: [{ email: FRIEND, dailyAgentRuns: 0 }] })
  const first = g.gate.sweep()
  await new Promise((r) => setTimeout(r, 50))
  g.rewriteConfig({ users: [] })
  await g.gate.sweep()
  await first
  await g.gate.idle()
  assert.equal(g.supervisor.specs.filter((s) => s.key === id).length - before, 0, 'no start for somebody the second edit removed')
  assert.equal(g.supervisor.get(id), null)
})
