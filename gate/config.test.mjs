// gate.json: what the gate accepts, what it refuses with a useful message,
// who it lets in, and how an edit takes effect while it runs.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { accessFor, gateHome, originForHost, readConfigFile, validateConfig, watchConfig } from './config.mjs'
import { CLIENT_ID, FRIEND, OWNER, TAILNET, tmpDir, writeGateJson } from './testkit.mjs'

const good = () => ({
  googleClientId: CLIENT_ID,
  owner: OWNER,
  origins: ['http://localhost:38100', TAILNET],
  defaultDailyAgentRuns: 10,
  users: [{ email: FRIEND, dailyAgentRuns: 3 }, { email: 'Other@Example.Test' }],
})

test('a good config is normalized: origins bare, emails lower-case, defaults filled', () => {
  const c = validateConfig({ ...good(), origins: ['http://localhost:38100/', `${TAILNET}/some/path`] })
  assert.deepEqual(c.origins, ['http://localhost:38100', TAILNET])
  assert.deepEqual(c.users, [{ email: FRIEND, dailyAgentRuns: 3 }, { email: 'other@example.test', dailyAgentRuns: null }])
  assert.equal(c.port, 38100)
  assert.equal(c.ownerPort, 38110)
  const bare = validateConfig({ googleClientId: CLIENT_ID, owner: OWNER, origins: ['http://localhost:38100'] })
  assert.equal(bare.defaultDailyAgentRuns, 10)
  assert.deepEqual(bare.users, [])
})

test('every problem is reported at once, by field', () => {
  assert.throws(() => validateConfig({
    googleClientId: 'GOCSPX-a-client-secret',
    owner: 'not an email',
    origins: ['ftp://x', 'localhost:38100'],
    defaultDailyAgentRuns: -1,
    users: [{ email: FRIEND }, { email: 'FRIEND@example.test' }, { name: 'no email' }, { email: 'x@y.z', dailyAgentRuns: 1.5, role: 'admin' }],
    port: 38100,
    ownerPort: 38100,
    extra: true,
  }), (e) => {
    for (const bit of ['googleClientId', '"owner"', 'ftp://x', 'localhost:38100', 'defaultDailyAgentRuns', 'listed twice', 'users[2] needs an "email"', 'users[3].dailyAgentRuns', 'unknown field(s) role', 'must differ', 'unknown field "extra"']) {
      assert.ok(e.message.includes(bit), `mentions ${bit}:\n${e.message}`)
    }
    return true
  })
  assert.throws(() => validateConfig({ ...good(), origins: [] }), /origins/)
  assert.throws(() => validateConfig([]), /JSON object/)
})

test('access: the owner uncapped, listed people with their own or the default cap, nobody else', () => {
  const c = validateConfig(good())
  assert.deepEqual(accessFor(c, OWNER), { email: OWNER, owner: true, dailyAgentRuns: null })
  assert.deepEqual(accessFor(c, ' Owner@Example.TEST '), { email: OWNER, owner: true, dailyAgentRuns: null }, 'case and spaces do not matter')
  assert.deepEqual(accessFor(c, FRIEND), { email: FRIEND, owner: false, dailyAgentRuns: 3 })
  assert.deepEqual(accessFor(c, 'other@example.test'), { email: 'other@example.test', owner: false, dailyAgentRuns: 10 })
  assert.equal(accessFor(c, 'stranger@example.test'), null)
  assert.equal(accessFor(c, ''), null)
  assert.equal(accessFor(c, undefined), null)
})

test('a Host belongs to a configured origin only exactly — the DNS-rebinding check', () => {
  const c = validateConfig(good())
  assert.equal(originForHost(c, 'localhost:38100'), 'http://localhost:38100')
  assert.equal(originForHost(c, 'LOCALHOST:38100'), 'http://localhost:38100')
  assert.equal(originForHost(c, 'trail.example-tailnet.ts.net'), TAILNET, 'https on 443 has no port in Host')
  assert.equal(originForHost(c, 'localhost:38101'), null, 'another port')
  assert.equal(originForHost(c, '127.0.0.1:38100'), null, 'not configured, so not accepted')
  assert.equal(originForHost(c, 'evil.example'), null)
  assert.equal(originForHost(c, 'trail.example-tailnet.ts.net.evil.example'), null)
  assert.equal(originForHost(c, undefined), null)
})

test('a missing gate.json says what to create; a broken one says what is wrong', async (t) => {
  const home = await tmpDir(t)
  assert.throws(() => readConfigFile(path.join(home, 'gate.json')), (e) => {
    assert.match(e.message, /no gate config at/)
    assert.match(e.message, /"googleClientId"/, 'prints a template to fill in')
    return true
  })
  fs.writeFileSync(path.join(home, 'gate.json'), '{ "owner": ')
  assert.throws(() => readConfigFile(path.join(home, 'gate.json')), /not valid JSON/)
})

test('edits are picked up on the next check; a broken edit keeps the last good config', async (t) => {
  const home = await tmpDir(t)
  const file = writeGateJson(home)
  let now = 0
  const logs = []
  const cfg = watchConfig(file, { clock: () => now, log: (m) => logs.push(m) })
  assert.ok(accessFor(cfg.get(), FRIEND))

  const bump = () => {
    const later = new Date(Date.now() + 10_000 + now)
    fs.utimesSync(file, later, later)
  }
  writeGateJson(home, { users: [] })
  bump()
  assert.ok(accessFor(cfg.get(), FRIEND), 'not re-read within the half-second window')
  now += 600
  assert.equal(accessFor(cfg.get(), FRIEND), null, 're-read once the window passes: the friend is out')

  fs.writeFileSync(file, '{ broken')
  now += 600
  bump()
  assert.equal(cfg.get().owner, OWNER, 'the last good config stays in force')
  now += 600
  cfg.get()
  assert.equal(logs.filter((m) => m.includes('not valid JSON')).length, 1, 'logged once per bad edit, not per request')
})

test('TRAIL_GATE_HOME must be absolute; the default is ~/.trail-train', () => {
  assert.equal(gateHome({ TRAIL_GATE_HOME: '/tmp/x' }), '/tmp/x')
  assert.throws(() => gateHome({ TRAIL_GATE_HOME: 'relative/dir' }), /absolute/)
  assert.match(gateHome({}), /\.trail-train$/)
})
