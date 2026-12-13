// A new person's TRAIL_PROJECT_ROOT, built on their first sign-in.
//
// Same recipe as the Playwright suite's temp root (web/tests/launch.mjs),
// minus the fixtures: the DATA side is the person's own, the CODE side is the
// checkout's, reached through symlinks.
//
//   users/<id>/                700 — nobody else on the Mac reads a runner's data
//   users/<id>/root/config/    real files — the committed *.example.json; the
//                                app bootstraps profile.json/goals.json from them
//   users/<id>/root/races/     empty — the setup wizard adds the first race
//   users/<id>/root/web/public/ favicon.svg + icons.svg, the two committed assets
//                                the page needs (every chip draws from the sprite)
//   users/<id>/root/scripts    SYMLINK -> <checkout>/scripts — the dev server
//                                imports <root>/scripts/x.mjs at request time,
//                                and it must run the checkout's code, not a copy
//   users/<id>/root/web/src    SYMLINK -> <checkout>/web/src (launch.mjs's
//                                belt-and-braces twin of the above)
//   users/<id>/secrets/        700 — TRAIL_SECRETS_HOME: the person's own
//                                Strava/Oura/Google tokens (phase 2 writes them)
//
// Idempotent, and careful in one direction: data files already there are
// never overwritten (this also runs before every backend start, in case the
// root predates a recipe change), while the symlinks are code and are always
// re-pointed at the current checkout.

import fs from 'node:fs/promises'
import path from 'node:path'

export function personPaths(home, id) {
  if (!/^[a-f0-9]{6,32}$/.test(id)) throw new Error(`not an account id: ${id}`)
  const base = path.join(home, 'users', id)
  return { base, root: path.join(base, 'root'), secrets: path.join(base, 'secrets') }
}

async function copyIfMissing(src, dst) {
  try {
    await fs.copyFile(src, dst, fs.constants.COPYFILE_EXCL)
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
}

async function pointLink(target, at) {
  let current = null
  try { current = await fs.readlink(at) } catch (e) {
    // EINVAL: something real is there (a copied scripts/ folder, say). It
    // might hold someone's edits, so stop rather than delete it.
    if (e.code === 'EINVAL') throw new Error(`${at} exists and is not a symlink — refusing to replace it`)
    if (e.code !== 'ENOENT') throw e
  }
  if (current === target) return
  if (current !== null) await fs.unlink(at)
  try {
    await fs.symlink(target, at, 'dir')
  } catch (e) {
    // Two sign-ins (two devices) bootstrapping the same root at once: the
    // other one won, and what it made is what this call wanted.
    if (e.code !== 'EEXIST' || (await fs.readlink(at)) !== target) throw e
  }
}

/**
 * Make sure `users/<id>/` has a root the dev server can run against.
 * @param {{home: string, id: string, checkout: string}} opts
 * @returns {Promise<{root: string, secrets: string}>}
 */
export async function ensureRoot({ home, id, checkout }) {
  const { base, root, secrets } = personPaths(home, id)
  await fs.mkdir(path.join(home, 'users'), { recursive: true, mode: 0o700 })
  await fs.mkdir(base, { recursive: true, mode: 0o700 })
  await fs.chmod(base, 0o700)
  await fs.mkdir(secrets, { recursive: true, mode: 0o700 })
  await fs.chmod(secrets, 0o700)

  const configDir = path.join(root, 'config')
  await fs.mkdir(configDir, { recursive: true })
  for (const name of await fs.readdir(path.join(checkout, 'config'))) {
    if (name.endsWith('.example.json')) await copyIfMissing(path.join(checkout, 'config', name), path.join(configDir, name))
  }
  await fs.mkdir(path.join(root, 'races'), { recursive: true })

  const publicDir = path.join(root, 'web', 'public')
  await fs.mkdir(publicDir, { recursive: true })
  for (const name of ['favicon.svg', 'icons.svg']) {
    await copyIfMissing(path.join(checkout, 'web', 'public', name), path.join(publicDir, name))
  }

  await pointLink(path.join(checkout, 'scripts'), path.join(root, 'scripts'))
  await pointLink(path.join(checkout, 'web', 'src'), path.join(root, 'web', 'src'))
  return { root, secrets }
}
