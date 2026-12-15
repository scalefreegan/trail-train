// The registry and the sessions: an account per Google identity, and a
// session's whole life — created, slid forward by use, expired by disuse,
// ended by sign-out — with the files on disk kept private and in step.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { openStore, SESSION_TTL_MS, SLIDE_AFTER_MS } from './store.mjs'
import { tmpDir } from './testkit.mjs'

const DAY = 24 * 3600_000
const mode = (p) => fs.statSync(p).mode & 0o777

test('an account per Google sub: created once, email refreshed, ids distinct and path-safe', async (t) => {
  const home = await tmpDir(t)
  const store = await openStore(home)
  const a = await store.upsertUser({ sub: 'sub-a', email: 'a@example.test' })
  assert.equal(a.created, true)
  assert.match(a.user.id, /^[a-f0-9]{12}$/)
  const again = await store.upsertUser({ sub: 'sub-a', email: 'a.new@example.test' })
  assert.equal(again.created, false)
  assert.equal(again.user.id, a.user.id, 'same Google identity, same account')
  assert.equal(store.userBySub('sub-a').email, 'a.new@example.test')
  const b = await store.upsertUser({ sub: 'sub-b', email: 'a@example.test' })
  assert.notEqual(b.user.id, a.user.id, 'a reused address on a different Google account is a different account')

  await store.flush()
  const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'users.json'), 'utf8'))
  assert.deepEqual(Object.keys(onDisk).sort(), ['sub-a', 'sub-b'])
  assert.equal(mode(path.join(home, 'users.json')), 0o600)
  const reopened = await openStore(home)
  assert.equal(reopened.userBySub('sub-b').id, b.user.id, 'survives a restart')
})

test('an email is pinned to the first Google account that signs in with it; the owner resets the pin in users.json', async (t) => {
  const home = await tmpDir(t)
  let now = Date.UTC(2026, 11, 14, 9)
  const store = await openStore(home, { clock: () => now })
  const a = await store.upsertUser({ sub: 'sub-a', email: 'a@example.test' })
  now += 1000
  const b = await store.upsertUser({ sub: 'sub-b', email: 'a@example.test' })
  assert.deepEqual(b, { taken: { id: a.user.id } }, 'a second Google account with the same address is refused')
  assert.equal(store.userBySub('sub-b'), null, 'and nothing is made for it')
  // An existing account cannot move onto an address another account holds.
  await store.upsertUser({ sub: 'sub-c', email: 'c@example.test' })
  assert.deepEqual(await store.upsertUser({ sub: 'sub-c', email: 'a@example.test' }), { taken: { id: a.user.id } })
  assert.equal(store.userBySub('sub-c').email, 'c@example.test')
  assert.equal((await store.upsertUser({ sub: 'sub-a', email: 'a@example.test' })).user.id, a.user.id, 'the pinned account still signs in')
  await store.flush()
  const file = path.join(home, 'users.json')
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['sub-a', 'sub-c'])

  // Reset by deleting the entry (gate stopped): the next account starts fresh.
  const users = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete users['sub-a']
  fs.writeFileSync(file, JSON.stringify(users))
  const afterDelete = await openStore(home, { clock: () => now })
  const fresh = await afterDelete.upsertUser({ sub: 'sub-b', email: 'a@example.test' })
  assert.equal(fresh.created, true)
  assert.notEqual(fresh.user.id, a.user.id)

  // Handed over by re-keying the entry to the new account's sub: same account, same data.
  const users2 = JSON.parse(fs.readFileSync(file, 'utf8'))
  users2['sub-d'] = users2['sub-b']
  delete users2['sub-b']
  fs.writeFileSync(file, JSON.stringify(users2))
  const afterMove = await openStore(home, { clock: () => now })
  const moved = await afterMove.upsertUser({ sub: 'sub-d', email: 'a@example.test' })
  assert.deepEqual([moved.created, moved.user.id], [false, fresh.user.id])
})

test('two accounts already holding one address (from before the pin): the older keeps it', async (t) => {
  const home = await tmpDir(t)
  fs.writeFileSync(path.join(home, 'users.json'), JSON.stringify({
    'sub-new': { id: 'bbbbbbbbbbbb', email: 'x@example.test', createdAt: '2026-12-02T00:00:00.000Z' },
    'sub-old': { id: 'aaaaaaaaaaaa', email: 'x@example.test', createdAt: '2026-12-01T00:00:00.000Z' },
  }))
  const store = await openStore(home)
  assert.equal((await store.upsertUser({ sub: 'sub-old', email: 'x@example.test' })).user.id, 'aaaaaaaaaaaa')
  assert.deepEqual(await store.upsertUser({ sub: 'sub-new', email: 'x@example.test' }), { taken: { id: 'aaaaaaaaaaaa' } })
})

test('a session: created, found, slid at most hourly, expired after 30 idle days', async (t) => {
  const home = await tmpDir(t)
  let now = Date.UTC(2026, 11, 13, 12)
  const store = await openStore(home, { clock: () => now })
  const token = await store.createSession('sub-a')
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url')

  const first = await store.touchSession(token)
  assert.equal(first.sub, 'sub-a')
  assert.equal(first.slid, false, 'brand new: nothing to slide')
  assert.equal(first.expiresAt, now + SESSION_TTL_MS)

  now += 10 * 60_000
  assert.equal((await store.touchSession(token)).slid, false, 'ten minutes later the expiry is not rewritten')

  now += SLIDE_AFTER_MS
  const slid = await store.touchSession(token)
  assert.equal(slid.slid, true)
  assert.equal(slid.expiresAt, now + SESSION_TTL_MS, 'a request slides the 30 days forward')

  now += 29 * DAY
  assert.ok(await store.touchSession(token), 'used within 30 days: still live')
  now += 30 * DAY + 1
  assert.equal(await store.touchSession(token), null, 'thirty idle days: gone')
  assert.equal(store._sessions.size, 0, 'and removed, not just ignored')
})

test('only the token\'s hash is stored, and the file is private', async (t) => {
  const home = await tmpDir(t)
  const store = await openStore(home)
  const token = await store.createSession('sub-a')
  await store.flush()
  const text = fs.readFileSync(path.join(home, 'sessions.json'), 'utf8')
  assert.ok(!text.includes(token), 'the token itself never reaches disk')
  assert.ok(text.includes(crypto.createHash('sha256').update(token).digest('hex')))
  assert.equal(mode(path.join(home, 'sessions.json')), 0o600)
})

test('sign-out ends one session; removal from the list ends them all', async (t) => {
  const home = await tmpDir(t)
  const store = await openStore(home)
  const laptop = await store.createSession('sub-a')
  const phone = await store.createSession('sub-a')
  const other = await store.createSession('sub-b')

  assert.equal(await store.endSession(laptop), true)
  assert.equal(await store.touchSession(laptop), null)
  assert.ok(await store.touchSession(phone), 'the other device stays signed in')
  assert.equal(await store.endSession(laptop), false, 'ending twice is harmless')

  assert.equal(await store.endSessionsFor('sub-a'), 1)
  assert.equal(await store.touchSession(phone), null)
  assert.ok(await store.touchSession(other), 'nobody else is touched')
})

test('sessions survive a restart; expired ones are dropped on load; junk tokens are not looked up', async (t) => {
  const home = await tmpDir(t)
  let now = Date.UTC(2026, 11, 13)
  const store = await openStore(home, { clock: () => now })
  const keep = await store.createSession('sub-a')
  now += 20 * DAY
  const fresh = await store.createSession('sub-b')
  await store.flush()

  now += 15 * DAY // keep is 35 days old and unused; fresh is 15
  const reopened = await openStore(home, { clock: () => now })
  assert.equal(reopened._sessions.size, 1)
  assert.equal(await reopened.touchSession(keep), null)
  assert.equal((await reopened.touchSession(fresh)).sub, 'sub-b')

  for (const junk of [undefined, '', 'short', 'x'.repeat(43) + '!', '../../etc/passwd']) {
    assert.equal(await reopened.touchSession(junk), null)
  }
})

test('concurrent writes never interleave or leave temp files behind', async (t) => {
  const home = await tmpDir(t)
  const store = await openStore(home)
  await Promise.all(Array.from({ length: 25 }, (_, i) => store.createSession(`sub-${i}`)))
  await store.flush()
  const onDisk = JSON.parse(fs.readFileSync(path.join(home, 'sessions.json'), 'utf8'))
  assert.equal(Object.keys(onDisk).length, 25)
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.includes('.tmp.')), [])
})

test('a corrupt registry stops the gate rather than being guessed at', async (t) => {
  const home = await tmpDir(t)
  fs.writeFileSync(path.join(home, 'users.json'), '{ nope')
  await assert.rejects(openStore(home), /users\.json is not readable JSON/)
})
