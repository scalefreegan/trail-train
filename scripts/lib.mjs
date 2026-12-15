// Shared helpers for the trail-train scripts.

import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ASK_OWNER, isFriendBackend } from "../web/backend-env.ts";

// The one rule for "is this a friend's backend" lives in web/backend-env.ts,
// which web/vite.config.ts imports too; re-exported so scripts need not know.
export { isFriendBackend };

/**
 * Read a `--name value` CLI argument. Returns `true` for bare flags
 * (`--auth`), the fallback when the flag is absent.
 */
export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = process.argv[i + 1];
  if (!next || next.startsWith("--")) return true;
  return next;
}

// Monotonic per-process counter so two writeJsonAtomic calls in the same
// tick (e.g. two concurrent /api/race/activate requests in one dev-server
// process) never share a temp name. PID alone used to be the whole name
// (PR #23 review round 1, resilience findings 1 & 2): every writer in one
// process raced the SAME `<path>.tmp.<pid>`, and the first `rename` to land
// deleted the file the others were about to rename, so the losers threw a
// raw ENOENT and — worse — a write that lost that race could leave the
// pointer file mid-write-of-someone-else's-content. pid + counter + a random
// suffix (in case the counter ever wraps or two processes share a pid across
// a fork) makes every call's temp file unique, so concurrent writers to the
// same path never collide — they just serialize on the final `rename`.
let writeCounter = 0;

/**
 * Write JSON atomically (write-temp-then-rename) so a crash or kill
 * mid-write can never leave a truncated file behind — the dashboard
 * reads these files while syncs run. Creates the parent dir if needed.
 *
 * Safe to call concurrently on the SAME path from the same process: each
 * call gets its own temp file, so one writer's rename can never unlink
 * another's still-in-flight temp file (see the note on writeCounter above).
 * The last rename to land wins; nothing throws ENOENT along the way, and no
 * temp file survives a call that ran to completion (success or failure).
 */
export async function writeJsonAtomic(p, data) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  const unique = `${process.pid}.${++writeCounter}.${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${p}.tmp.${unique}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2));
    await fs.rename(tmp, p);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/**
 * Progress lines for humans running a script ("• bootstrapped …"). Silent
 * inside `node --test` children: stdout from a test child interleaves with
 * the runner's IPC stream and, roughly one run in ten, corrupts its framing
 * ("Unable to deserialize cloned data") — an assertion-free failure in an
 * unrelated test file. Warnings still go through console.warn (stderr).
 */
export const UNDER_TEST = Boolean(process.env.NODE_TEST_CONTEXT);
export function note(...args) {
  if (!UNDER_TEST) console.log(...args);
}

/**
 * The repo root every script reads and writes under.
 *
 * Normally that is the parent of scripts/ — the checkout the file lives in.
 * `TRAIL_PROJECT_ROOT` overrides it with an absolute path, which is how the
 * Playwright suite (web/tests/) points the whole app — dev server and every
 * scripts/*.mjs the dev server imports at request time — at a throwaway temp
 * root full of synthetic fixtures instead of the developer's real, gitignored
 * snapshots. Without it a UI test would read (and the save/acknowledge flows
 * would WRITE) `config/`, `races/` and `web/public/*.json` in the working
 * checkout.
 *
 * The override is deliberately process-wide and read on every call rather
 * than cached at module load: the dev server imports these modules lazily,
 * long after startup, and a cached value would silently pin whichever root
 * happened to be current at first import.
 *
 * A relative or empty value is ignored (an override that resolved against an
 * unknown cwd would be worse than no override), with one warning so a typo
 * does not look like the test silently passing against the real repo.
 * @returns {string} absolute path to the project root
 */
export function projectRoot() {
  const raw = (process.env.TRAIL_PROJECT_ROOT ?? "").trim();
  if (raw) {
    if (path.isAbsolute(raw)) return path.resolve(raw);
    if (!warnedRelativeRoot) {
      warnedRelativeRoot = true;
      console.warn(`[trail] ignoring TRAIL_PROJECT_ROOT="${raw}" — it must be an absolute path`);
    }
  }
  return DEFAULT_ROOT;
}
let warnedRelativeRoot = false;
const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The home directory the third-party token stores live under —
 * `<it>/.config/strava-mcp/config.json`, `<it>/.config/oura/config.json` and
 * `<it>/.config/google/{config,tokens}.json` (scripts/strava-auth.mjs,
 * scripts/sync-oura.mjs, scripts/google-keys.mjs).
 *
 * Normally os.homedir(): the machine-level stores strava-mcp and the
 * `npm run auth:*` commands have always used. `TRAIL_SECRETS_HOME` overrides
 * it with an absolute path, which is how the accounts gate
 * (docs/PRD-accounts.md) gives each person's backend their own tokens beside
 * their own TRAIL_PROJECT_ROOT instead of the owner's.
 *
 * Read on every call, like projectRoot() (the dev server imports the scripts
 * lazily and keeps them cached). Unset or blank is the owner's own home. But
 * unlike projectRoot(), a value that is SET and unusable (relative) throws
 * rather than falling back: a set TRAIL_SECRETS_HOME is what marks a
 * friend's backend (isFriendBackend), and the fallback would be the owner's
 * tokens — a friend's sync would quietly pull the owner's Strava, Oura and
 * Calendar into the friend's root. The owner-only backup and restore scripts
 * deliberately stay on os.homedir() — they copy the owner's own stores,
 * whoever's backend is running.
 * @returns {string} absolute path standing in for the home directory
 * @throws {Error} when TRAIL_SECRETS_HOME is set but not an absolute path
 */
export function secretsHome() {
  const raw = (process.env.TRAIL_SECRETS_HOME ?? "").trim();
  if (!raw) return os.homedir();
  if (!path.isAbsolute(raw)) {
    throw new Error(`TRAIL_SECRETS_HOME="${raw}" is not an absolute path — refusing to fall back to the owner's token stores`);
  }
  return path.resolve(raw);
}

/**
 * True when this module is the script node was started with — the guard
 * around every script's `main()`.
 *
 * Compares REAL paths. Node realpaths the main module (import.meta.url is
 * the checkout's scripts/x.mjs) but keeps process.argv[1] as typed, and a
 * friend's root reaches the scripts through a `scripts -> <checkout>/scripts`
 * symlink (gate/roots.mjs). A plain comparison is then false, main() never
 * runs, and the process exits 0 having done nothing — which the resync
 * reported as a finished step.
 * @param {string} metaUrl the caller's import.meta.url
 * @returns {boolean}
 */
export function isMainModule(metaUrl) {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  let started;
  try { started = realpathSync(path.resolve(argv1)); } catch { return false; }
  return started === realpathSync(fileURLToPath(metaUrl));
}

/**
 * Where a run's scratch files go — the facts digest the coach and chat hand
 * their agent, the intake's staging folder.
 *
 * The owner's: os.tmpdir(), as always. A friend's: `<root>/.trail/tmp`,
 * because a friend's `claude -p` run may read only under the friend's root
 * (web/backend-env.ts agentSpawn), and because the machine-wide tmp dir is
 * shared with the owner and every other person on the Mac.
 * @param {string} [root]
 * @returns {Promise<string>} an existing directory
 */
export async function scratchDir(root = projectRoot()) {
  if (!isFriendBackend()) return os.tmpdir();
  const dir = path.join(root, ".trail", "tmp");
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The end of an error about an agent reply that was kept for inspection:
 *  where it is, for whoever can open it. A friend cannot (it is a file on the
 *  owner's Mac), so they are told who can. */
export const keptReplyNote = (where) => (isFriendBackend()
  ? `(the agent's reply was kept — if this keeps happening, ${ASK_OWNER})`
  : `(raw agent output saved to ${where})`);

/** How an error names a file of a race: by its path under the project, for
 *  whoever can open it; for a friend, who cannot, as "this race". */
export const raceFileRef = (slug, file = "race.json") => (isFriendBackend() ? "this race" : `races/${slug}/${file}`);
