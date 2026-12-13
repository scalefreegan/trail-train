// Shared helpers for the trail-train scripts.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
 * Same rules as projectRoot(), for the same reasons: read on every call (the
 * dev server imports the scripts lazily and keeps them cached), and a
 * relative or empty value is ignored with one warning. The owner-only backup
 * and restore scripts deliberately stay on os.homedir() — they copy the
 * owner's own stores, whoever's backend is running.
 * @returns {string} absolute path standing in for the home directory
 */
export function secretsHome() {
  const raw = (process.env.TRAIL_SECRETS_HOME ?? "").trim();
  if (raw) {
    if (path.isAbsolute(raw)) return path.resolve(raw);
    if (!warnedRelativeSecrets) {
      warnedRelativeSecrets = true;
      console.warn(`[trail] ignoring TRAIL_SECRETS_HOME="${raw}" — it must be an absolute path`);
    }
  }
  return os.homedir();
}
let warnedRelativeSecrets = false;
