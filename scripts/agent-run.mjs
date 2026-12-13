// Shared plumbing for the headless Claude Code CLI (`claude -p`).
//
// Three callers spawn the CLI with the same failure modes: the resync coach
// (scripts/coach.mjs), the dashboard chat endpoint and the race intake
// (scripts/race-intake.mjs). Each had its own copy of the error
// classification, and the copies had already drifted — this module is the one
// place that knows what a blown session limit, an expired sign-in or an
// exhausted turn budget looks like, and what to tell the human about it.
//
// No I/O beyond the subprocess and the daily-cap counter (claimAgentRun): the
// callers own their prompts and their files.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { projectRoot, writeJsonAtomic } from "./lib.mjs";
import { agentSpawn, ASK_OWNER, isFriendBackend } from "../web/backend-env.ts";

/** The CLI's structured subtype for "ran out of tool calls before answering". */
export const MAX_TURNS_SUBTYPE = "error_max_turns";

// Recognize known headless-CLI failures (API-key and OAuth/subscription auth
// phrasings, usage limits, API overload) so the UI can say what to actually do
// instead of surfacing a cryptic exit code.
const AUTH_ERROR_RE = /invalid api key|please run \/login|not logged in|log ?in again|login expired|oauth token.{0,40}(expired|revoked|invalid)|authentication[_ ]?error|credentials?.{0,20}(expired|invalid|missing)|unauthorized|re-?authenticate/i;
// No bare status codes (429/529) here: on failure paths the classified text
// includes the full stdout JSON wrapper, whose numeric fields (durations,
// token counts) can contain them as substrings.
const LIMIT_ERROR_RE = /usage limit reached|session limit|hit your .{0,20}limit|limit will reset|limit .{0,15}resets|out of (extra )?usage|rate.?limit(ed|_error)?|too many requests/i;
// Bare "overloaded" is normal coaching vocabulary ("legs are overloaded") —
// require the error-token or api-context form.
const OVERLOAD_ERROR_RE = /overloaded_error|api.{0,20}(overloaded|unavailable|internal server error)/i;

/** What a run refused by TRAIL_AGENT_DAILY_CAP says (claimAgentRun below). It
    is this app's own sentence, not the CLI's, so the classifier passes it
    through as written and treats it like a usage limit: terminal, no retry. */
export const ALLOWANCE_USED_UP = "Today's AI allowance is used up — it resets at midnight.";
const ALLOWANCE_RE = /today's AI allowance is used up/i;

/** What to tell the owner when the CLI's sign-in has lapsed. */
export const AUTH_FIX = "open a terminal, run `claude`, type `/login` and finish the browser sign-in, then retry.";
/** ...and a friend, who reaches the app from a browser and has no terminal
    on the Mac whose sign-in it is. */
export const AUTH_FIX_FRIEND = `${ASK_OWNER} to sign Claude Code in again, then retry.`;
/** The sign-in fix for whoever this backend serves. Per call, like every
    other environment read here. */
export function authFix() {
  return isFriendBackend() ? AUTH_FIX_FRIEND : AUTH_FIX;
}

/**
 * Classify CLI output into an actionable sentence, or null when the text is
 * not one of the known failures.
 * @param {string} text stderr and/or the stdout JSON wrapper
 * @returns {string|null}
 */
export function failureHint(text) {
  if (ALLOWANCE_RE.test(text)) return ALLOWANCE_USED_UP;
  if (AUTH_ERROR_RE.test(text)) return `Claude Code sign-in has expired — ${authFix()}`;
  if (LIMIT_ERROR_RE.test(text)) {
    // the CLI phrases it "Claude AI usage limit reached|<epoch-seconds>"
    const m = text.match(/limit reached\|(\d{9,13})/i);
    const reset = m ? new Date(Number(m[1]) * (m[1].length <= 10 ? 1000 : 1)).toLocaleString() : null;
    return `Claude usage limit reached — not an auth problem. Wait for the limit to reset${reset ? ` (~${reset})` : ""} and retry.`;
  }
  if (OVERLOAD_ERROR_RE.test(text)) return "Claude API is overloaded right now — transient; retry in a minute.";
  return null;
}

/**
 * True when the failure is one where retrying now is pointless — the caller
 * should stop rather than loop (a usage limit does not clear in a minute).
 * @param {string} text
 */
export function isTerminalFailure(text) {
  return ALLOWANCE_RE.test(text) || AUTH_ERROR_RE.test(text) || LIMIT_ERROR_RE.test(text);
}

/**
 * TRAIL_AGENT_DAILY_CAP: the most `claude` spawns this root may make per
 * local calendar day, or null for no cap (unset or blank — the owner's
 * backend, and every ungated run). The accounts gate sets it per person
 * (docs/PRD-accounts.md, "Daily cap on paid runs").
 *
 * Read per call, like projectRoot(). Anything but a whole number throws
 * rather than falling back: the cap exists to bound spend on the owner's
 * account, and a typo that quietly meant "unlimited" would defeat it.
 * @returns {number|null}
 */
export function agentDailyCap() {
  const raw = (process.env.TRAIL_AGENT_DAILY_CAP ?? "").trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`TRAIL_AGENT_DAILY_CAP="${raw}" is not a whole number — no AI runs until it is fixed`);
  }
  return Number(raw);
}

/** The counter: `{ "date": "YYYY-MM-DD", "count": n }`, local date. */
export const usagePath = (root) => path.join(root, ".trail", "agent-usage.json");
/** The counter's lock: a directory, see withLock. Not `agent-usage.json.lock`,
    the lockfile an earlier version used, so one such file left behind by a
    crash is never mistaken for this. */
export const usageLockPath = (root) => path.join(root, ".trail", "agent-usage.lock");

/** A claim holds the lock for one small read and one small write, so a lock
    this old was left by a claimer that died mid-claim. */
const LOCK_STALE_MS = 10_000;
/** How long a claim waits for another claimer before giving up. Longer than
    LOCK_STALE_MS, so a dead claimer's lock is always broken first. */
const LOCK_WAIT_MS = 15_000;

const localDate = (d = new Date()) => {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === "EPERM"; } // exists, just not ours to signal
}

/** rmdir, which removes a directory only while it is empty. An empty lock
    directory is never a held lock (withLock), so this is safe to call on
    any lock, at any time, by anyone. */
async function removeIfEmpty(dir) {
  try { await fs.rmdir(dir); }
  catch (e) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(e.code)) throw e; }
}

/**
 * Break the lock at `lockPath` if its holder is gone (a dead pid, or held for
 * longer than any live claim takes). True when the caller should try again at
 * once.
 *
 * Between looking at the lock and breaking it, its holder may release it and
 * a live claimer take it — and breaking THAT lock would let two claimers
 * count at once. So the break deletes the stale holder's file by its name,
 * which removes that claim or nothing: if the lock has changed hands, the
 * name is gone and the delete fails. Nothing is moved aside and put back, so
 * there is no moment at which a live lock is missing from its place.
 */
async function breakIfStale(lockPath) {
  let owner, st;
  try {
    [owner] = await fs.readdir(lockPath);
    if (owner === undefined) return true; // emptied by a release; the next take replaces it
    st = await fs.stat(path.join(lockPath, owner));
  } catch (e) {
    if (e.code === "ENOENT") return true; // released meanwhile
    throw e;
  }
  const pid = Number(owner.split(".")[0]);
  const dead = Number.isInteger(pid) && pid > 0 && !pidAlive(pid);
  if (!dead && Date.now() - st.mtimeMs < LOCK_STALE_MS) return false;
  try { await fs.unlink(path.join(lockPath, owner)); }
  catch (e) { if (e.code !== "ENOENT") throw e; } // released, or broken by another claimer
  await removeIfEmpty(lockPath);
  return true;
}

/**
 * Run `fn` holding an exclusive lock — safe across processes: the dev server
 * and the scripts it spawns (coach.mjs) both claim.
 *
 * The lock is a directory holding one empty file named for its holder (pid,
 * time, random). It is built beside its place and renamed in whole: rename
 * fails onto a directory that has anything in it, so a held lock cannot be
 * taken, and a lock never exists without its holder's name in it. It is let
 * go by deleting that file, then the directory — and rmdir removes only an
 * empty one. The holder's name is what makes every removal safe: deleting it
 * removes that one claim or nothing.
 */
async function withLock(lockPath, fn) {
  const token = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;
  const draft = `${lockPath}.${token}`;
  await fs.mkdir(draft);
  const deadline = Date.now() + LOCK_WAIT_MS;
  try {
    for (;;) {
      // (Re)written before every try: its mtime is when the lock was taken,
      // which is what breakIfStale judges age by.
      await fs.writeFile(path.join(draft, token), "");
      try {
        await fs.rename(draft, lockPath);
        break;
      } catch (e) {
        if (e.code !== "ENOTEMPTY" && e.code !== "EEXIST") throw e;
      }
      if (await breakIfStale(lockPath)) continue;
      if (Date.now() > deadline) {
        throw new Error(`could not check today's AI allowance — ${lockPath} stayed locked for ${LOCK_WAIT_MS / 1000}s`);
      }
      await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
    }
  } catch (e) {
    await fs.rm(draft, { recursive: true, force: true });
    throw e;
  }
  try {
    return await fn();
  } finally {
    // Only our own: if ours was broken as stale, our file is already gone and
    // the lock, if there is one, is someone else's — and not empty.
    try { await fs.unlink(path.join(lockPath, token)); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    await removeIfEmpty(lockPath);
  }
}

/**
 * Count one `claude` run against TRAIL_AGENT_DAILY_CAP, or refuse it. Called
 * before EVERY spawn — runClaudeJson below (its max-turns retry included) and
 * the chat endpoint's own spawn in web/vite.config.ts — and before the
 * TRAIL_FAKE_AGENT short-circuit too, so the cap is testable without spend.
 *
 * With no cap this does nothing at all, and writes nothing. With one, the
 * counter at `<root>/.trail/agent-usage.json` is read and bumped under an
 * exclusive lock; a counter from an earlier day counts as zero, so the
 * allowance resets at local midnight. A run that would go over is refused
 * before anything is spawned, with ALLOWANCE_USED_UP, and is not counted.
 *
 * @param {string} [root] the backend's project root
 * @returns {Promise<{date: string, count: number, cap: number}|null>} today's
 *   count including this run, or null when uncapped
 * @throws {Error} ALLOWANCE_USED_UP when today's runs are spent; a config
 *   error when the cap is malformed (see agentDailyCap)
 */
export async function claimAgentRun(root = projectRoot()) {
  const cap = agentDailyCap();
  if (cap === null) return null;
  const file = usagePath(root);
  await fs.mkdir(path.dirname(file), { recursive: true });
  return withLock(usageLockPath(root), async () => {
    const date = localDate();
    let count = 0;
    try {
      const u = JSON.parse(await fs.readFile(file, "utf8"));
      if (u?.date === date && Number.isInteger(u.count) && u.count >= 0) count = u.count;
    } catch (e) {
      // writeJsonAtomic never leaves a torn file, so this is a hand edit
      if (e.code !== "ENOENT") console.warn(`[agent] ${file} is unreadable (${e.message}) — counting today from zero`);
    }
    if (count >= cap) throw new Error(ALLOWANCE_USED_UP);
    await writeJsonAtomic(file, { date, count: count + 1 });
    return { date, count: count + 1, cap };
  });
}

/**
 * Model for every headless spawn. Pinned rather than inherited: without
 * --model the CLI silently uses whatever ~/.claude/settings.json happens to
 * say, so the output's provenance would depend on an unrelated global setting.
 * @returns {string}
 */
export function agentModel() {
  return (process.env.TRAIL_COACH_MODEL || "").trim() || "claude-opus-5";
}

/**
 * Parse the `--output-format json` wrapper. Every field is optional because a
 * failing CLI can emit a partial wrapper, plain text, or nothing at all.
 * `isError` is null when stdout was not a wrapper — only an explicit
 * `is_error: false` counts as a confirmed valid result.
 * @param {string} stdout
 * @returns {{isError: boolean|null, result: string, subtype: string, numTurns: number|null, costUsd: number|null, durationMs: number|null}}
 */
export function parseWrapper(stdout) {
  const out = { isError: null, result: "", subtype: "", numTurns: null, costUsd: null, durationMs: null };
  try {
    const w = JSON.parse(stdout);
    if (!w || typeof w !== "object" || Array.isArray(w)) return out;
    if (typeof w.is_error === "boolean") out.isError = w.is_error;
    if (typeof w.result === "string") out.result = w.result.trim();
    if (typeof w.subtype === "string") out.subtype = w.subtype;
    if (typeof w.num_turns === "number") out.numTurns = w.num_turns;
    if (typeof w.total_cost_usd === "number") out.costUsd = w.total_cost_usd;
    if (typeof w.duration_ms === "number") out.durationMs = w.duration_ms;
  } catch { /* stdout wasn't the JSON wrapper */ }
  return out;
}

/**
 * The message to surface for a nonzero exit. The CLI often exits nonzero with
 * an empty stderr and the real message inside the wrapper's `result`, so this
 * picks whichever detail actually exists — and keeps a CONFIRMED non-error
 * wrapper (which holds the agent's own prose) away from the classifier, since
 * "overloaded" and "hit your limit" are ordinary agent vocabulary.
 * @param {{code: number|null, stdout: string, stderr: string}} attempt
 * @returns {string}
 */
export function closeFailureMessage({ code, stdout, stderr }) {
  const w = parseWrapper(stdout);
  const stderrTrim = (stderr || "").trim();
  const hint = failureHint(w.isError === false ? stderrTrim : `${stderrTrim}\n${stdout}`);
  if (hint) return hint;
  const detail = w.isError === true
    ? (w.result || w.subtype || stderrTrim)
    : w.isError === false
      ? stderrTrim
      : (stderrTrim || (stdout || "").trim());
  if (detail) return `claude exited ${code}: ${detail.slice(0, 800)}`;
  if (w.isError === false) return `claude exited ${code} after producing a normal result (likely a teardown error) — retry.`;
  return `claude exited ${code} with no error output — this is most often an expired sign-in: ${authFix()}`;
}

/**
 * Pull a JSON object out of an agent reply that may be fenced or prefaced.
 * @param {string} text
 * @returns {object}
 */
export function extractJson(text) {
  const tryParse = (s) => {
    const v = JSON.parse(s);
    if (typeof v !== "object" || v === null) throw new Error("not an object");
    return v;
  };
  try { return tryParse(text); } catch { /* not bare JSON */ }
  const fence = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (fence) { try { return tryParse(fence[1]); } catch { /* fence wasn't JSON */ } }
  // Last resort: the first `{` to the last `}` — an agent that prefaced its
  // answer with prose still gives us the object.
  const i = text.indexOf("{");
  const j = text.lastIndexOf("}");
  if (i >= 0 && j > i) { try { return tryParse(text.slice(i, j + 1)); } catch { /* not an object */ } }
  throw new Error(`agent returned non-JSON: ${text.slice(0, 240)}`);
}

/** A no-tools answer still has to be generated; below this much remaining
    budget the retry would be killed mid-sentence, so we report the failure
    honestly instead of promising an answer we cannot deliver. */
const RETRY_MIN_RUNWAY_MS = 60_000;

/**
 * Test seam: `TRAIL_FAKE_AGENT=<file>` makes every headless exchange resolve
 * with that file's contents instead of spawning the `claude` CLI.
 *
 * The agent-backed flows (resync, chat, race intake) are the slowest and
 * least deterministic parts of the app — a real spawn costs tens of seconds,
 * needs a live sign-in, and returns different prose every run. The Playwright
 * suite (web/tests/) sets this so those flows can be driven end to end, through
 * the same parse/merge/write code the real reply goes through, in milliseconds.
 *
 * Deliberately a FILE rather than an inline string: the canned replies are
 * multi-kilobyte JSON documents, and a test that wants a different one per
 * request only has to rewrite the file between requests.
 *
 * Read synchronously, per call, on purpose — the file is small, the caller is
 * already async, and a cached read would stop a test from swapping replies
 * mid-run. A missing or unreadable file is a hard error: silently falling back
 * to a real spawn would turn a typo in a test into a live `claude` invocation.
 *
 * @returns {Promise<{text: string, wrapper: object, retried: boolean, elapsedMs: number}>|null}
 *   the canned result, or null when the variable is not set (spawn for real)
 */
function fakeAgentReply() {
  const file = (process.env.TRAIL_FAKE_AGENT || "").trim();
  if (!file) return null;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    return Promise.reject(new Error(`TRAIL_FAKE_AGENT=${file} could not be read: ${e.message}`));
  }
  return Promise.resolve({
    text: text.trim(),
    wrapper: { ...parseWrapper(""), isError: false, result: text.trim(), subtype: "success" },
    retried: false,
    elapsedMs: 0,
  });
}

/**
 * Spawn `claude -p --output-format json` and resolve with its result text.
 *
 * Running out of tool calls is the one failure the caller can do something
 * about: when `retryNudge` is given and the CLI reports `error_max_turns`,
 * one retry runs with that nudge appended and a small turn budget, inside the
 * REMAINING timeout rather than a fresh one (so the worst case doesn't
 * double). Every other failure rejects with a classified message.
 *
 * `TRAIL_FAKE_AGENT=<file>` short-circuits the whole thing — see
 * fakeAgentReply above — but only after the run is claimed against
 * TRAIL_AGENT_DAILY_CAP (claimAgentRun), like every real spawn.
 *
 * @param {object} opts
 * @param {string} opts.prompt
 * @param {string} [opts.systemPrompt] appended to the CLI's own system prompt
 * @param {string[]} [opts.allowedTools] e.g. ["Read"], ["WebFetch","WebSearch","Read"]
 * @param {number} [opts.maxTurns]
 * @param {number} [opts.timeoutSec] watchdog over the WHOLE exchange, retry included
 * @param {string} [opts.cwd] the owner's run starts here; a friend's always
 *   starts in `root` (agentSpawn)
 * @param {string} [opts.root] the backend's project root — the one directory
 *   a friend's run may read, and where the run is counted
 * @param {string} [opts.model]
 * @param {string} [opts.retryNudge] appended to the prompt on the max-turns retry
 * @param {number} [opts.retryMaxTurns]
 * @param {(msg: string) => void} [opts.onNotice] progress/notice sink
 * @returns {Promise<{text: string, wrapper: ReturnType<typeof parseWrapper>, retried: boolean, elapsedMs: number}>}
 */
export async function runClaudeJson({
  prompt,
  systemPrompt = "",
  allowedTools = [],
  maxTurns = 16,
  timeoutSec = 300,
  cwd = process.cwd(),
  root = projectRoot(),
  model = agentModel(),
  retryNudge = "",
  retryMaxTurns = 3,
  onNotice = () => {},
}) {
  // How this backend spawns the CLI: the owner's run as it always was, a
  // friend's confined to their root (web/backend-env.ts agentSpawn — the one
  // place that sandbox is built; the chat endpoint uses it too). Tried once
  // before the run is counted: a friend's root that cannot be resolved is a
  // refusal, never a wider run.
  const sandbox = (args) => agentSpawn({ args, allowedTools, cwd, root });
  const { droppedTools } = sandbox([]);
  await claimAgentRun(root);
  if (droppedTools.length) onNotice(`no ${droppedTools.join(" or ")} on this account — working from the files already on disk`);
  const canned = fakeAgentReply();
  if (canned !== null) return canned;
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let proc = null;
    let stdout = "";
    let stderr = "";
    let retried = false;
    let settled = false;

    const killProc = () => {
      const pid = proc?.pid;
      if (pid == null) return;
      // claude spawns children; kill the whole group. It may already be dead,
      // in which case the kill throws and that is fine.
      try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
    };
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      fn(arg);
    };

    const watchdog = setTimeout(() => {
      killProc();
      finish(reject, new Error(`claude timed out after ${timeoutSec}s`));
    }, timeoutSec * 1000);

    const start = (promptText, turns) => {
      stdout = "";
      stderr = "";
      let spec;
      try {
        spec = sandbox([
          "-p", promptText,
          "--output-format", "json",
          "--model", model,
          "--max-turns", String(turns),
          ...(systemPrompt ? ["--append-system-prompt", systemPrompt] : []),
        ]);
      } catch (e) {
        finish(reject, e);
        return;
      }
      // stdin must be ignored: the default pipe stays open forever and the CLI
      // stalls 3s in -p mode waiting on it, then warns into stderr.
      proc = spawn("claude", spec.args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      proc.stdout.on("data", (d) => { stdout += d; });
      proc.stderr.on("data", (d) => { stderr += d; });
      proc.on("error", (err) => {
        finish(reject, err.code === "ENOENT"
          ? new Error("`claude` CLI not found in PATH — install Claude Code (https://claude.com/claude-code) or add it to PATH, then retry")
          : err);
      });
      proc.on("close", (code) => onClose(code));
    };

    // Returns true when a retry was started — the caller must then return and
    // leave the promise pending.
    const maybeRetryMaxTurns = (isError, subtype) => {
      if (retried || !retryNudge || isError !== true || subtype !== MAX_TURNS_SUBTYPE) return false;
      const leftMs = timeoutSec * 1000 - (Date.now() - startedAt);
      if (leftMs < RETRY_MIN_RUNWAY_MS) {
        onNotice(`hit the turn limit with only ${Math.round(leftMs / 1000)}s left — not retrying`);
        return false;
      }
      retried = true;
      // The retry is a second paid run, so it is claimed like the first; a
      // refusal ends the exchange with the allowance sentence.
      claimAgentRun(root).then(() => {
        if (settled) return; // the watchdog fired while the claim waited
        onNotice("hit the turn limit — retrying once, answering from what was already read");
        start(prompt + retryNudge, retryMaxTurns);
      }, (e) => finish(reject, e));
      return true;
    };

    function onClose(code) {
      if (settled) return;
      const w = parseWrapper(stdout);
      if (code !== 0) {
        if (maybeRetryMaxTurns(w.isError, w.subtype)) return;
        finish(reject, new Error(closeFailureMessage({ code, stdout, stderr })));
        return;
      }
      // Some CLI versions exit 0 with is_error plus the real message (auth
      // expiry, usage limit, …) in result — those are failures, not results.
      if (w.isError) {
        if (maybeRetryMaxTurns(true, w.subtype)) return;
        const hint = failureHint(w.result || stdout);
        finish(reject, new Error(hint ?? `claude failed: ${w.result.slice(0, 800) || w.subtype || "no detail from claude"}`));
        return;
      }
      finish(resolve, {
        text: w.result || stdout,
        wrapper: w,
        retried,
        elapsedMs: Date.now() - startedAt,
      });
    }

    start(prompt, maxTurns);
  });
}
