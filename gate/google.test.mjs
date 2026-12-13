// Google ID-token verification: what signs a person in, and everything that
// must not. A key pair generated per run stands in for Google's published
// keys (createLocalJWKSet), so none of this touches the network.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPair, SignJWT } from 'jose'

import { createNonces, makeVerifier, safeEqual, SignInError } from './google.mjs'
import { CLIENT_ID, OWNER, googleStandIn } from './testkit.mjs'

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
  assert.deepEqual(who, { sub: '1000000000001', email: OWNER, name: 'Owner Person' })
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

test('issued nonces: each spends once, an expired or unknown one never, and the book stays bounded', () => {
  let now = 1_000_000
  const nonces = createNonces({ ttlMs: 60_000, max: 3, clock: () => now })
  const a = nonces.issue()
  assert.match(a, /^[A-Za-z0-9_-]{32}$/)
  assert.equal(nonces.spend(a), true, 'issued and fresh')
  assert.equal(nonces.spend(a), false, 'single use')
  assert.equal(nonces.spend('made-up'), false, 'never issued')
  assert.equal(nonces.spend(undefined), false)

  const b = nonces.issue()
  now += 60_001
  assert.equal(nonces.spend(b), false, 'past its half hour (here a minute)')

  const old = nonces.issue()
  for (let i = 0; i < 3; i++) nonces.issue()
  assert.equal(nonces.size, 3, 'capped')
  assert.equal(nonces.spend(old), false, 'the oldest went first')

  now += 120_000
  nonces.issue()
  assert.equal(nonces.size, 1, 'expired ones are dropped as new ones are issued')
})
