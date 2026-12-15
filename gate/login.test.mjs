// The sign-in page's script (public/login.js), run in a bare VM context with
// stand-ins for the DOM, Google's library and fetch: what it sends the gate
// as `next`. The gate's own check of `next` is in http-util.test.mjs and,
// over HTTP, below.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

import { startGate } from './harness.mjs'
import { OWNER } from './testkit.mjs'

const SCRIPT = fs.readFileSync(path.join(import.meta.dirname, 'public', 'login.js'), 'utf8')

/** Run login.js on a page at `hash` whose server-written next is `next`;
 *  resolves with the body it POSTs once Google hands it a credential, and
 *  where it then sends the browser. */
async function signInFrom({ next, hash, answer = (sent) => ({ ok: true, next: sent.next }) }) {
  let credentialCallback = null
  let posted = null
  const went = []
  const box = { dataset: { clientId: 'cid', nonce: 'n0nce', next }, clientWidth: 320 }
  const status = { textContent: '', hidden: true }
  const google = { accounts: { id: { initialize: (o) => { credentialCallback = o.callback }, renderButton: () => {} } } }
  const session = new Map()
  const window = {
    location: { hash, replace: (u) => went.push({ to: u, marked: session.get('trail-train.signed-in') ?? null }) },
    sessionStorage: { setItem: (k, v) => session.set(k, String(v)) },
  }
  const document = {
    getElementById: (id) => (id === 'google' ? box : id === 'status' ? status : null),
    createElement: () => ({}),
    head: { appendChild: (s) => { window.google = google; queueMicrotask(() => s.onload()) } },
  }
  const fetch = async (_url, init) => {
    posted = JSON.parse(init.body)
    const body = answer(posted)
    return { ok: !body.code, json: async () => body }
  }
  vm.runInNewContext(SCRIPT, { window, document, fetch, Promise, JSON, Math, queueMicrotask })
  for (let i = 0; i < 20 && !credentialCallback; i++) await new Promise((r) => setImmediate(r))
  assert.ok(credentialCallback, 'Google was initialized')
  credentialCallback({ credential: 'id-token' })
  for (let i = 0; i < 20 && !went.length; i++) await new Promise((r) => setImmediate(r))
  return { posted, went: went.map((w) => w.to), marked: went.map((w) => w.marked) }
}

test('a deep link survives sign-in: the fragment the server never saw goes back on `next`', async () => {
  const { posted, went } = await signInFrom({ next: '/', hash: '#/settings/connections' })
  assert.equal(posted.next, '/#/settings/connections')
  assert.deepEqual(went, ['/#/settings/connections'])
})

test('the way back into the app is marked as a fresh sign-in first, so it waits for the gate to name who it is', async () => {
  const { marked } = await signInFrom({ next: '/', hash: '' })
  assert.deepEqual(marked, ['1'])
  const refused = await signInFrom({ next: '/', hash: '', answer: () => ({ code: 'not_invited' }) })
  assert.deepEqual(refused.went, ['/__gate/not-invited'])
  assert.deepEqual(refused.marked, [null], 'no app load follows a refusal')
})

test('a `next` that already carries a fragment (an in-app 401 encodes it) is left alone', async () => {
  const { posted } = await signInFrom({ next: '/#/settings/goals', hash: '#/somewhere-else' })
  assert.equal(posted.next, '/#/settings/goals')
  assert.equal((await signInFrom({ next: '/race?tab=fuel', hash: '' })).posted.next, '/race?tab=fuel', 'no fragment: nothing added')
})

test('the gate still decides: what login.js sends comes back only as a path on this site', async (t) => {
  const g = await startGate(t)
  const back = async (next) => (await g.signIn({ email: OWNER, sub: 'owner-sub' }, { next })).res.json
  assert.deepEqual(await back('/#/settings/connections'), { ok: true, next: '/#/settings/connections' })
  for (const hostile of ['//evil.example/#/settings', '/\\evil.example#/x', 'https://evil.example/#/settings', '/#/x\u0000']) {
    assert.equal((await back(hostile)).next, '/', JSON.stringify(hostile))
  }
})
