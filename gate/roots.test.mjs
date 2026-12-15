// A new person's root: the launch.mjs recipe minus fixtures, private, and
// safe to run again over a root somebody has been using for months.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ensureRoot, personPaths } from './roots.mjs'
import { CHECKOUT, tmpDir } from './testkit.mjs'

const mode = (p) => fs.statSync(p).mode & 0o777

test('the layout: real config examples, empty races, the two public assets, code symlinked, private dirs', async (t) => {
  const home = await tmpDir(t)
  const { root, secrets } = await ensureRoot({ home, id: 'a1b2c3d4e5f6', checkout: CHECKOUT })
  assert.equal(root, path.join(home, 'users', 'a1b2c3d4e5f6', 'root'))
  assert.equal(secrets, path.join(home, 'users', 'a1b2c3d4e5f6', 'secrets'))

  const examples = fs.readdirSync(path.join(CHECKOUT, 'config')).filter((n) => n.endsWith('.example.json')).sort()
  assert.ok(examples.length >= 2, 'the checkout has example configs to copy')
  assert.deepEqual(fs.readdirSync(path.join(root, 'config')).sort(), examples)
  for (const n of examples) {
    assert.equal(fs.lstatSync(path.join(root, 'config', n)).isFile(), true, `${n} is a real file the app may rewrite`)
  }
  assert.deepEqual(fs.readdirSync(path.join(root, 'races')), [])
  assert.deepEqual(fs.readdirSync(path.join(root, 'web', 'public')).sort(), ['favicon.svg', 'icons.svg'])
  assert.equal(fs.readlinkSync(path.join(root, 'scripts')), path.join(CHECKOUT, 'scripts'))
  assert.equal(fs.readlinkSync(path.join(root, 'web', 'src')), path.join(CHECKOUT, 'web', 'src'))
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'lib.mjs')), 'the link resolves to the checkout\'s code')

  assert.equal(mode(path.join(home, 'users', 'a1b2c3d4e5f6')), 0o700)
  assert.equal(mode(secrets), 0o700)
  assert.deepEqual(fs.readdirSync(secrets), [])
})

test('running it again keeps the person\'s data and re-points the code links', async (t) => {
  const home = await tmpDir(t)
  const id = 'abcdefabcdef'
  const { root } = await ensureRoot({ home, id, checkout: CHECKOUT })
  const profile = path.join(root, 'config', 'profile.example.json')
  fs.writeFileSync(profile, '{"edited": true}')
  fs.mkdirSync(path.join(root, 'races', 'my-race'))
  // As if the checkout had moved since the root was made.
  fs.unlinkSync(path.join(root, 'scripts'))
  fs.symlinkSync('/nonexistent/old-checkout/scripts', path.join(root, 'scripts'))
  fs.chmodSync(path.join(home, 'users', id), 0o755)

  await ensureRoot({ home, id, checkout: CHECKOUT })
  assert.equal(fs.readFileSync(profile, 'utf8'), '{"edited": true}', 'data files are never overwritten')
  assert.deepEqual(fs.readdirSync(path.join(root, 'races')), ['my-race'])
  assert.equal(fs.readlinkSync(path.join(root, 'scripts')), path.join(CHECKOUT, 'scripts'))
  assert.equal(mode(path.join(home, 'users', id)), 0o700, 'loosened permissions are put back')
})

test('a real folder where a code link belongs is left alone, loudly', async (t) => {
  const home = await tmpDir(t)
  const id = '0123456789ab'
  const { root } = await ensureRoot({ home, id, checkout: CHECKOUT })
  fs.unlinkSync(path.join(root, 'scripts'))
  fs.mkdirSync(path.join(root, 'scripts'))
  await assert.rejects(ensureRoot({ home, id, checkout: CHECKOUT }), /not a symlink/)
})

test('an id is only ever the registry\'s hex — never a path', () => {
  for (const bad of ['..', '../owner', 'a/b', '', 'ABCDEF123456', 'owner']) {
    assert.throws(() => personPaths('/h', bad), /not an account id/, JSON.stringify(bad))
  }
  assert.equal(personPaths('/h', 'a1b2c3d4e5f6').root, '/h/users/a1b2c3d4e5f6/root')
})
