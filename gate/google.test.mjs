// Google ID-token verification: what signs a person in, and everything that
// must not. A key pair generated per run stands in for Google's published
// keys (createLocalJWKSet), so none of this touches the network.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { generateKeyPair, SignJWT } from 'jose'

import { createNonces, makeVerifier, safeEqual, SignInError } from './google.mjs'
import { CLIENT_ID, OWNER, googleStandIn, tmpDir } from './testkit.mjs'

const google = await googleStandIn()
const verify = makeVerifier(google.keys)
const expect = { clientId: CLIENT_ID, nonce: 'n-0' }

const refused = async (credential, code, why, exp = expect) => {
  await assert.rejects(verify(credential, exp), (e) => {
    assert.ok(e instanceof SignInError, `${why}: a SignInError, not ${e}`)
    assert.equal(e.code, code, why)
    return true
  })
}

test('a genuine token for this client, with our nonce and a verified email, signs in', async () => {
  const who = await verify(await google.token({ name: 'Owner Person' }), expect)
  assert.deepEqual(who, { sub: '1000000000001', email: OWNER, name: 'Owner Person', nonce: 'n-0' })
})

test('the cookie may hold several open pages\' nonces: the token\'s must be one of them, and is the one handed back to spend', async () => {
  const several = { clientId: CLIENT_ID, nonce: ['n-2', 'n-1', 'n-0'] }
  assert.equal((await verify(await google.token({ nonce: 'n-1' }), several)).nonce, 'n-1')
  assert.equal((await verify(await google.token(), several)).nonce, 'n-0')
  await refused(await google.token({ nonce: 'n-3' }), 'bad_nonce', 'not one of them', several)
  await refused(await google.token({ nonce: 'n-1' }), 'sign_in_expired', 'an empty list is no cookie', { clientId: CLIENT_ID, nonce: [] })
  await refused(await google.token({ nonce: ['n-1'] }), 'bad_nonce', 'an array in the token matches nothing', several)
})

test('both of Google\'s issuer spellings are accepted', async () => {
  for (const iss of ['https://accounts.google.com', 'accounts.google.com']) {
    assert.equal((await verify(await google.token({ iss }), expect)).sub, '1000000000001', iss)
  }
})

test('the refusal matrix: wrong audience, issuer, key, alg, expiry, email, nonce', async () => {
  const now = Math.floor(Date.now() / 1000)
  const other = await generateKeyPair('RS256')
  await refused(await google.token({ aud: 'someone-else.apps.googleusercontent.com' }), 'bad_token', 'a token minted for another site')
  await refused(await google.token({ iss: 'https://evil.example' }), 'bad_token', 'not issued by Google')
  await refused(await google.token({}, { key: other.privateKey }), 'bad_token', 'signed by a key that is not Google\'s')
  await refused(await google.token({ exp: now - 600, iat: now - 4200 }), 'bad_token', 'expired ten minutes ago')
  await refused(await google.token({ exp: undefined }), 'bad_token', 'no expiry at all')
  await refused(await google.token({ sub: undefined }), 'bad_token', 'no subject')
  await refused(await google.token({ email: undefined }), 'bad_token', 'no email')
  await refused(await google.token({ email_verified: false }), 'email_unverified', 'unverified email')
  await refused(await google.token({ email_verified: 'true' }), 'email_unverified', 'a string is not true')
  await refused(await google.token({ email_verified: undefined }), 'email_unverified', 'missing email_verified')
  await refused(await google.token({ nonce: 'someone-elses-nonce' }), 'bad_nonce', 'a nonce this page did not issue')
  await refused(await google.token({ nonce: undefined }), 'bad_nonce', 'no nonce in the token')
  await refused(await google.token(), 'sign_in_expired', 'no nonce cookie (the page timed out)', { clientId: CLIENT_ID, nonce: null })
  await refused('not.a.jwt', 'bad_token', 'garbage')
  await refused('', 'bad_token', 'empty')
  await refused(undefined, 'bad_token', 'missing')
  await refused('x'.repeat(9000), 'bad_token', 'absurdly long')

  // HS256 with the public key as the "secret" — the classic alg-confusion
  // forgery. Pinning RS256 shuts it out before any key is consulted.
  const forged = await new SignJWT({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: '1', email: OWNER, email_verified: true, nonce: 'n-0', exp: now + 600, iat: now })
    .setProtectedHeader({ alg: 'HS256', kid: 'test-key' })
    .sign(new TextEncoder().encode('any-secret-at-all'))
  await refused(forged, 'bad_token', 'HS256')

  // An unsigned token ("alg": "none") is never a sign-in.
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  await refused(`${enc({ alg: 'none' })}.${enc({ iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: '1', email: OWNER, email_verified: true, nonce: 'n-0', exp: now + 600, iat: now })}.`, 'bad_token', 'alg none')
})

test('a claim the gate reads is taken only as the type Google issues — never coerced', async () => {
  // String(['a@b']) is 'a@b': an array email (or nonce) must not pass as the
  // address (or nonce) it spells.
  await refused(await google.token({ email: [OWNER] }), 'bad_token', 'an array email')
  await refused(await google.token({ email: { address: OWNER } }), 'bad_token', 'an object email')
  await refused(await google.token({ email: 12345 }), 'bad_token', 'a number email')
  await refused(await google.token({ email: '' }), 'bad_token', 'an empty email')
  await refused(await google.token({ nonce: ['n-0'] }), 'bad_nonce', 'an array nonce')
  await refused(await google.token({ sub: 1000000000001 }), 'bad_token', 'a number sub')
  await refused(await google.token({ email_verified: 1 }), 'email_unverified', 'a number is not true')
})

test('a minute of clock skew is tolerated, not more', async () => {
  const now = Math.floor(Date.now() / 1000)
  assert.ok(await verify(await google.token({ exp: now - 30, iat: now - 3630 }), expect), '30 s past exp is skew')
  await refused(await google.token({ exp: now - 120, iat: now - 3720 }), 'bad_token', 'two minutes past exp is expired')
})

test('safeEqual compares strings without a length shortcut leaking content', () => {
  assert.equal(safeEqual('abc', 'abc'), true)
  assert.equal(safeEqual('abc', 'abd'), false)
  assert.equal(safeEqual('abc', 'abcd'), false)
  assert.equal(safeEqual('', ''), true)
  assert.equal(safeEqual(undefined, 'x'), false)
  assert.equal(safeEqual('é', 'e'), false)
})

test('nonces: one this gate issued spends once; a made-up, altered, re-spelled, stale or future one never', async (t) => {
  const home = await tmpDir(t)
  let now = 1_000_000_000_000
  const nonces = createNonces({ home, ttlMs: 60_000, clock: () => now })
  const a = nonces.issue()
  assert.match(a, /^[A-Za-z0-9_-]{54}$/, '40 bytes: random, issue time, signature')
  assert.notEqual(nonces.issue(), a)
  assert.equal(await nonces.spend(a), 'ok', 'issued and fresh')
  assert.equal(await nonces.spend(a), 'expired', 'single use')
  assert.equal(await nonces.spend('made-up'), 'expired', 'never issued')
  assert.equal(await nonces.spend(undefined), 'expired')

  const b = nonces.issue()
  const raw = Buffer.from(b, 'base64url')
  raw[3] ^= 1
  assert.equal(await nonces.spend(raw.toString('base64url')), 'expired', 'its random part altered: the signature no longer matches')
  const later = Buffer.from(b, 'base64url')
  later.writeBigUInt64BE(BigInt(now + 3_600_000), 16)
  assert.equal(await nonces.spend(later.toString('base64url')), 'expired', 'its issue time moved on: the signature no longer matches')
  // The last character of 40 bytes in base64url carries 4 spare bits: a
  // spelling with them set decodes to the very same bytes.
  const last = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const respelled = b.slice(0, -1) + last[last.indexOf(b.at(-1)) + 1]
  assert.deepEqual(Buffer.from(respelled, 'base64url'), Buffer.from(b, 'base64url'), 'the same bytes')
  assert.equal(await nonces.spend(respelled), 'expired', 'only the canonical spelling counts')
  assert.equal(await nonces.spend(b), 'ok', 'and the real one is still good')
  assert.equal(await nonces.spend(respelled), 'expired', 'nor can a re-spelling replay it')

  const c = nonces.issue()
  now += 60_001
  assert.equal(await nonces.spend(c), 'expired', 'past its half hour (here a minute)')
  const other = createNonces({ home: await tmpDir(t), ttlMs: 60_000, clock: () => now })
  assert.equal(await nonces.spend(other.issue()), 'expired', 'signed with another gate\'s key')
  const future = createNonces({ home, ttlMs: 60_000, clock: () => now + 120_000 }).issue()
  assert.equal(await nonces.spend(future), 'expired', 'issued "in the future" (the clock was set back)')
})

test('loading the login page any number of times keeps nothing, and pushes out nobody\'s nonce', async (t) => {
  const home = await tmpDir(t)
  const nonces = createNonces({ home, max: 3 })
  const mine = nonces.issue()
  for (let i = 0; i < 20_000; i++) nonces.issue()
  assert.equal(nonces.spentCount, 0)
  assert.equal(fs.existsSync(path.join(home, 'spent-nonces.json')), false, 'nothing written for a page load')
  assert.equal(await nonces.spend(mine), 'ok')
})

test('used nonces: remembered on disk (mode 600) across a restart, with the key (mode 600) that signs them', async (t) => {
  const home = await tmpDir(t)
  const first = createNonces({ home })
  const used = first.issue()
  const pending = first.issue()
  assert.equal(await first.spend(used), 'ok')
  assert.equal(fs.statSync(path.join(home, 'nonce-key')).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(home, 'nonce-key')).size, 32)
  assert.equal(fs.statSync(path.join(home, 'spent-nonces.json')).mode & 0o777, 0o600)

  const restarted = createNonces({ home })
  assert.equal(await restarted.spend(used), 'expired', 'a replay after a restart is still refused')
  assert.equal(await restarted.spend(pending), 'ok', 'a login page from before the restart still signs in')
  fs.writeFileSync(path.join(home, 'nonce-key'), 'short')
  assert.throws(() => createNonces({ home }), /not a nonce key/)
})

test('the same nonce posted five times at once signs in once', async (t) => {
  const nonces = createNonces({ home: await tmpDir(t) })
  const n = nonces.issue()
  const results = await Promise.all(Array.from({ length: 5 }, () => nonces.spend(n)))
  assert.deepEqual(results.sort(), ['expired', 'expired', 'expired', 'expired', 'ok'])
})

test('a full book of used nonces refuses sign-in, never forgets one early, and frees up as they expire', async (t) => {
  let now = 1_000_000_000_000
  const nonces = createNonces({ home: await tmpDir(t), ttlMs: 60_000, max: 2, clock: () => now })
  const [a, b, c] = [nonces.issue(), nonces.issue(), nonces.issue()]
  assert.equal(await nonces.spend(a), 'ok')
  assert.equal(await nonces.spend(b), 'ok')
  assert.equal(await nonces.spend(c), 'full')
  assert.equal(await nonces.spend(a), 'expired', 'a used one is still refused while the book is full')
  assert.equal(await nonces.spend(c), 'full', 'and the refused one was not used up')
  now += 60_001
  assert.equal(await nonces.spend(nonces.issue()), 'ok', 'once the old ones expire there is room again')
  assert.equal(nonces.spentCount, 1)
})
