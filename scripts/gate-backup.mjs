// The accounts gate's half of backup.mjs and restore.mjs, kept side by side
// so what one writes and the other reads back cannot drift apart.
//
// The gate home (docs/PRD-accounts.md, "Gate data home"; TRAIL_GATE_HOME,
// default ~/.trail-train) is backed up to `gate/` in the backup:
//   gate.json                the invite list and Google client id
//   users.json               who has an account (Google id -> account id, email)
//   users/<id>/root/**       each invited person's data: unlike the owner's,
//                            none of it is in git, so all of it is copied
//   users/<id>/secrets/**    each invited person's Strava/Oura/Google tokens
// Everything here is SENSITIVE: other people's data, addresses and tokens.
//
// Left out on purpose:
//   sessions.json  the live sign-ins (as hashes). Restoring it would bring
//                  back sessions that were signed out, expired or ended by a
//                  removal since the backup, and a copy of it is one more
//                  credential-like file to leak. After a restore, people
//                  just sign in again.
//   logs/          the backends' output: rewritten on every start, can grow
//                  large, and there is nothing in it to restore.
// Inside a root, the symlinks (scripts, web/src) are the checkout's code and
// are never followed. The gate re-points them on every start. Caches and
// generated output are left out as the checkout's .gitignore leaves them
// out of git: .cache/ (Strava streams), races/*/{sources,build,.refresh}/,
// and .trail/ (the day's AI-run counter and its lock, which a restore would
// only get in the way of).

import fs from "node:fs/promises";
import path from "node:path";

import { gateHome } from "../gate/config.mjs";

export { gateHome };

const SKIP_IN_ROOT = [/^\.cache(\/|$)/, /^\.trail(\/|$)/, /^races\/[^/]+\/(sources|build|\.refresh)(\/|$)/];
const skipInRoot = (rel) => SKIP_IN_ROOT.some((re) => re.test(rel));

/** Directory entries, or none when the directory is not there. Any other
 *  failure (permissions, say) is thrown: a backup that quietly skipped a
 *  folder it could not read would look complete and not be. */
async function entriesOf(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

/**
 * Regular files under `dir`, as `/`-separated paths relative to it.
 * Symlinks are neither followed nor listed.
 * @param {string} dir
 * @param {(rel: string) => boolean} [skip] leaves out a file or a whole folder
 * @returns {Promise<string[]>}
 */
export async function regularFilesUnder(dir, skip = () => false, rel = "") {
  const out = [];
  for (const ent of await entriesOf(path.join(dir, rel))) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (skip(r)) continue;
    if (ent.isDirectory()) out.push(...(await regularFilesUnder(dir, skip, r)));
    else if (ent.isFile()) out.push(r);
  }
  return out;
}

/**
 * What backup.mjs copies from the gate home, in its SOURCES shape. Nothing
 * when accounts were never set up.
 * @param {string} home the gate home
 * @returns {Promise<{from: string, to: string, optional: boolean, sensitive: boolean}[]>}
 */
export async function gateSources(home) {
  const out = [
    { from: path.join(home, "gate.json"), to: "gate/gate.json", optional: true, sensitive: true },
    { from: path.join(home, "users.json"), to: "gate/users.json", optional: true, sensitive: true },
  ];
  for (const ent of await entriesOf(path.join(home, "users"))) {
    if (!ent.isDirectory()) continue;
    for (const part of ["root", "secrets"]) {
      const dir = path.join(home, "users", ent.name, part);
      for (const rel of await regularFilesUnder(dir, part === "root" ? skipInRoot : undefined)) {
        out.push({ from: path.join(dir, rel), to: `gate/users/${ent.name}/${part}/${rel}`, optional: true, sensitive: true });
      }
    }
  }
  return out;
}

/**
 * What restore.mjs --gate writes back into the gate home, read from the
 * backup (so a person whose folder is gone can be brought back). Their
 * tokens only with `secrets` (restore's --oauth), as for the owner's own.
 * @param {string} src the backup directory
 * @param {string} home the gate home to restore into
 * @param {{secrets: boolean}} opts
 * @returns {Promise<{from: string, to: string, secret: true}[]>}
 */
export async function gateMapping(src, home, { secrets }) {
  const out = ["gate.json", "users.json"].map((name) => ({ from: `gate/${name}`, to: path.join(home, name), secret: true }));
  for (const ent of await entriesOf(path.join(src, "gate", "users"))) {
    if (!ent.isDirectory()) continue;
    for (const part of secrets ? ["root", "secrets"] : ["root"]) {
      for (const rel of await regularFilesUnder(path.join(src, "gate", "users", ent.name, part))) {
        out.push({ from: `gate/users/${ent.name}/${part}/${rel}`, to: path.join(home, "users", ent.name, part, ...rel.split("/")), secret: true });
      }
    }
  }
  return out;
}

/** Whether a backup holds any gate data at all. */
export async function backupHasGate(src) {
  return (await entriesOf(path.join(src, "gate"))).length > 0;
}
