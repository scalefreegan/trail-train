// Shared pieces for the gate's unit tests. Not itself a test file (node
// --test only picks up *.test.mjs here), and nothing in it touches the
// network or the real ~/.trail-train: keys are generated per run and stand
// in for Google's, and every gate home is a temp directory.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose'

export const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const CLIENT_ID = '1234567890-test.apps.googleusercontent.com'
export const OWNER = 'owner@example.test'
export const FRIEND = 'friend@example.test'
export const TAILNET = 'https://trail.example-tailnet.ts.net'

/** A fresh temp directory, removed when the test ends. */
export async function tmpDir(t, prefix = 'tt-gate-') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fsp.rm(dir, { recursive: true, force: true }))
  return dir
}

/** A signing key pair standing in for Google's, and a token minter. */
export async function googleStandIn() {
  const pair = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' }
  const keys = createLocalJWKSet({ keys: [jwk] })
  /**
   * An ID token shaped like Google's. Every claim can be overridden; pass
   * `undefined` for one to leave it out.
   */
  async function token(claims = {}, { key = pair.privateKey, alg = 'RS256', kid = 'test-key' } = {}) {
    const now = Math.floor(Date.now() / 1000)
    const base = {
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      sub: '1000000000001',
      email: OWNER,
      email_verified: true,
      nonce: 'n-0',
      iat: now,
      exp: now + 3600,
      ...claims,
    }
    for (const k of Object.keys(base)) if (base[k] === undefined) delete base[k]
    return new SignJWT(base).setProtectedHeader({ alg, kid, typ: 'JWT' }).sign(key)
  }
  return { keys, token, pair }
}

export function writeGateJson(home, overrides = {}) {
  const cfg = {
    googleClientId: CLIENT_ID,
    owner: OWNER,
    origins: ['http://localhost:38100', TAILNET],
    defaultDailyAgentRuns: 10,
    users: [{ email: FRIEND, dailyAgentRuns: 3 }],
    ...overrides,
  }
  const file = path.join(home, 'gate.json')
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2))
  return file
}
