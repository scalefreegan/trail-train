// node --test scripts/agent-sandbox.test.mjs   (or: cd web && npm test)
//
// A FRIEND's `claude -p` runs (docs/PRD-accounts.md: anyone behind the gate
// who is not its owner) are prompted by the friend and spend the owner's
// account on the owner's Mac. A bare `--allowedTools Read` pre-approves reads
// of ANY file the owner's macOS account can read, and without
// --setting-sources / --strict-mcp-config the run loads the owner's own
// settings, hooks, CLAUDE.md and MCP servers. web/backend-env.ts agentSpawn
// is the one place the sandbox is built; both spawn points use it.
//
// No real `claude` runs here: a fake one on PATH records how it was started.
// (The live check against the real CLI is the canary described in
// web/backend-env.ts above agentSpawn.)
//
// Verifier: set TRAIL_SECRETS_HOME on a backend and start a chat or resync —
// the spawned `claude` carries --restricted … Read(//<root>/**), runs in the
// root, and has no ANTHROPIC_API_KEY; unset it and the argv is the old one.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { agentSpawn, ASK_OWNER, isFriendBackend } from "../web/backend-env.ts";
import { closeFailureMessage, failureHint, runClaudeJson } from "./agent-run.mjs";
import { scratchDir } from "./lib.mjs";
import { runIntake } from "./race-intake.mjs";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Run `fn` with these env vars set (undefined = unset), then restore. */
async function withEnv(vars, fn) {
  const before = {};
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function tempDir(prefix) {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const FRIEND_FLAGS = (root) => [
  "--restricted",
  "--safe-mode",
  "--tools", "Read",
  "--allowedTools", `Read(/${root}/**)`,
  "--permission-mode", "dontAsk",
  "--disallowedTools", "mcp__*",
  "--strict-mcp-config",
  "--mcp-config", '{"mcpServers":{}}',
  "--setting-sources", "",
  "--settings", '{"permissions":{"blockReadsOutsideWorkingDirectories":true}}',
];

test("a friend's backend is the one with TRAIL_SECRETS_HOME set — the owner's is gated but has none", () => {
  assert.equal(isFriendBackend({}), false, "ungated");
  assert.equal(isFriendBackend({ TRAIL_GATED: "1" }), false, "the owner's backend behind the gate");
  assert.equal(isFriendBackend({ TRAIL_GATED: "1", TRAIL_SECRETS_HOME: "   " }), false, "blank is unset");
  assert.equal(isFriendBackend({ TRAIL_GATED: "1", TRAIL_SECRETS_HOME: "/x/users/ab12cd/secrets" }), true);
  assert.equal(isFriendBackend({ TRAIL_SECRETS_HOME: "relative/secrets" }), true, "malformed still counts as a friend's: fail closed");
});

test("the owner's spawn is exactly what it always was", () => {
  const env = { PATH: "/bin", ANTHROPIC_API_KEY: "kept-for-the-owner" };
  const spec = agentSpawn({ args: ["-p", "hi", "--model", "m"], allowedTools: ["WebFetch", "WebSearch", "Read"], cwd: "/anywhere", root: "/does/not/matter", env });
  assert.deepEqual(spec.args, ["-p", "hi", "--model", "m", "--allowedTools", "WebFetch", "--allowedTools", "WebSearch", "--allowedTools", "Read"]);
  assert.equal(spec.cwd, "/anywhere");
  assert.equal(spec.env, env, "the inherited environment, untouched");
  assert.equal(spec.friend, false);
  assert.deepEqual(spec.droppedTools, []);
});

test("a friend's spawn is confined to the realpath of their root, with nothing of the owner's loaded", async () => {
  const tmp = await tempDir("trail-sandbox-");
  try {
    const root = path.join(tmp, "root");
    await fs.mkdir(root);
    const real = realpathSync(root); // /var/folders → /private/var/folders on macOS
    const env = { PATH: "/bin", TRAIL_SECRETS_HOME: path.join(tmp, "secrets"), ANTHROPIC_API_KEY: "sk-owner" };
    const spec = agentSpawn({ args: ["-p", "hi"], allowedTools: ["WebFetch", "WebSearch", "Read"], cwd: "/elsewhere", root, env });
    assert.equal(spec.friend, true);
    assert.deepEqual(spec.args, ["-p", "hi", ...FRIEND_FLAGS(real)]);
    assert.ok(!spec.args.includes("Read") || spec.args.indexOf("Read") === spec.args.indexOf("--tools") + 1, "no bare Read allow rule");
    assert.equal(spec.cwd, real, "the run starts in the root, whatever cwd was asked for");
    assert.equal(spec.env.ANTHROPIC_API_KEY, undefined, "never a key someone exported — the owner's subscription sign-in");
    assert.equal(env.ANTHROPIC_API_KEY, "sk-owner", "the caller's env is not mutated");
    assert.deepEqual(spec.droppedTools, ["WebFetch", "WebSearch"]);
    // a root that does not resolve is a refusal, not a wider run
    assert.throws(() => agentSpawn({ args: [], allowedTools: ["Read"], cwd: "/", root: path.join(tmp, "gone"), env }), /ENOENT/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

/** A stand-in `claude` that logs its argv, cwd and env, then answers. */
async function fakeClaude(dir) {
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin);
  const log = path.join(dir, "claude-calls.jsonl");
  await fs.writeFile(path.join(bin, "claude"), `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), hasKey: "ANTHROPIC_API_KEY" in process.env }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "{\\"ok\\":true}" }));
`, { mode: 0o755 });
  return { bin, log, calls: async () => (await fs.readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l)) };
}

test("runClaudeJson (coach, intake, plan, refresh) spawns through the sandbox for a friend, and as before for the owner", async () => {
  const tmp = await tempDir("trail-sandbox-run-");
  try {
    const root = path.join(tmp, "root");
    await fs.mkdir(root);
    const fake = await fakeClaude(tmp);
    const base = { TRAIL_FAKE_AGENT: undefined, TRAIL_AGENT_DAILY_CAP: undefined, PATH: `${fake.bin}${path.delimiter}${process.env.PATH}`, ANTHROPIC_API_KEY: "sk-owner" };

    await withEnv({ ...base, TRAIL_SECRETS_HOME: path.join(tmp, "secrets"), TRAIL_PROJECT_ROOT: root }, () =>
      runClaudeJson({ prompt: "p", allowedTools: ["Read"], cwd: "/", root, model: "m", maxTurns: 2, timeoutSec: 30 }));
    await withEnv({ ...base, TRAIL_SECRETS_HOME: undefined, TRAIL_PROJECT_ROOT: root }, () =>
      runClaudeJson({ prompt: "p", allowedTools: ["Read"], cwd: tmp, root, model: "m", maxTurns: 2, timeoutSec: 30 }));

    const [friend, owner] = await fake.calls();
    const real = realpathSync(root);
    assert.deepEqual(friend.argv, ["-p", "p", "--output-format", "json", "--model", "m", "--max-turns", "2", ...FRIEND_FLAGS(real)]);
    assert.equal(friend.cwd, real);
    assert.equal(friend.hasKey, false);
    assert.deepEqual(owner.argv, ["-p", "p", "--output-format", "json", "--model", "m", "--max-turns", "2", "--allowedTools", "Read"]);
    assert.equal(realpathSync(owner.cwd), realpathSync(tmp), "the owner's run starts where the caller said");
    assert.equal(owner.hasKey, true, "the owner's env is inherited untouched");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("there are exactly two `claude` spawn points, and both take their argv from agentSpawn", async () => {
  const files = [
    ...(await fs.readdir(path.join(CHECKOUT, "scripts"))).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs")).map((f) => path.join("scripts", f)),
    path.join("web", "vite.config.ts"),
  ];
  const spawners = [];
  for (const f of files) {
    const src = await fs.readFile(path.join(CHECKOUT, f), "utf8");
    if (/spawn\(\s*["']claude["']/.test(src)) spawners.push(f);
  }
  assert.deepEqual(spawners.sort(), [path.join("scripts", "agent-run.mjs"), path.join("web", "vite.config.ts")]);
  const run = await fs.readFile(path.join(CHECKOUT, "scripts", "agent-run.mjs"), "utf8");
  assert.match(run, /spawn\("claude", spec\.args, \{ cwd: spec\.cwd, env: spec\.env,/);
  const vite = await fs.readFile(path.join(CHECKOUT, "web", "vite.config.ts"), "utf8");
  assert.match(vite, /proc = spawn\('claude', spec\.args, \{\s*cwd: spec\.cwd,\s*env: spec\.env,/);
  assert.match(vite, /const spawnSpec = \(promptText: string, maxTurns: number\) => agentSpawn\(\{/);
});

test("a friend's scratch files (coach and chat facts digests, intake staging) live under their root", async () => {
  const tmp = await tempDir("trail-scratch-");
  try {
    await withEnv({ TRAIL_SECRETS_HOME: undefined }, async () => assert.equal(await scratchDir(tmp), os.tmpdir()));
    await withEnv({ TRAIL_SECRETS_HOME: path.join(tmp, "secrets") }, async () => {
      const dir = await scratchDir(tmp);
      assert.equal(dir, path.join(tmp, ".trail", "tmp"));
      assert.ok((await fs.stat(dir)).isDirectory());
    });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a friend's race intake has no web tools, says so in the prompt, stages under the root, and cannot reach loopback", async () => {
  const tmp = await tempDir("trail-intake-friend-");
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.end("<html>owner-only loopback page</html>"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const siteUrl = `http://127.0.0.1:${srv.address().port}/oura.json`;
  try {
    const root = path.join(tmp, "root");
    await fs.mkdir(path.join(root, "races"), { recursive: true });
    const seen = [];
    const runAgent = async (opts) => { seen.push(opts); throw new Error("stop after the agent call"); };
    // one uploaded file, so the prompt names where the sources were staged
    const gpx = path.join(tmp, "course.gpx");
    await fs.writeFile(gpx, '<gpx><trk><trkseg><trkpt lat="37.9" lon="-107.8"><ele>2800</ele></trkpt></trkseg></trk></gpx>');
    const intake = () => runIntake({ root, siteUrl, year: 2027, runAgent, maxPages: 2, uploads: [{ name: "course.gpx", path: gpx }] });

    await withEnv({ TRAIL_SECRETS_HOME: path.join(tmp, "secrets") }, () => assert.rejects(intake(), /stop after the agent call/));
    assert.equal(hits, 0, "a friend's intake must not fetch from the owner's loopback");
    const friend = seen[0];
    assert.deepEqual(friend.allowedTools, ["Read"]);
    assert.equal(friend.root, root);
    assert.match(friend.prompt, /NO web access/);
    assert.doesNotMatch(friend.prompt, /WebFetch these|use WebFetch on them|You may also use WebFetch/);
    assert.match(friend.prompt, new RegExp(`${path.join(root, ".trail", "tmp", "trail-train-intake-").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "staging under the root");

    await withEnv({ TRAIL_SECRETS_HOME: undefined }, () => assert.rejects(intake(), /stop after the agent call/));
    assert.ok(hits > 0, "the owner's intake fetches as it always did");
    assert.deepEqual(seen[1].allowedTools, ["WebFetch", "WebSearch", "Read"]);
    assert.match(seen[1].prompt, /You may also use WebFetch and WebSearch/);
  } finally {
    srv.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a friend is never told to open a terminal: an expired sign-in says to ask the owner", async () => {
  await withEnv({ TRAIL_SECRETS_HOME: "/x/secrets" }, () => {
    for (const msg of [failureHint("Please run /login"), closeFailureMessage({ code: 1, stdout: "", stderr: "" })]) {
      assert.ok(msg.includes(ASK_OWNER), msg);
      assert.doesNotMatch(msg, /\/login|terminal/, msg);
    }
  });
  await withEnv({ TRAIL_SECRETS_HOME: undefined }, () => {
    assert.match(failureHint("Please run /login"), /open a terminal, run `claude`, type `\/login`/, "the owner keeps the CLI fix");
  });
  const vite = await fs.readFile(path.join(CHECKOUT, "web", "vite.config.ts"), "utf8");
  assert.match(vite, /const AUTH_FIX = FRIEND\s*\? `\$\{ASK_OWNER\} to sign Claude Code in again/, "chat's own copy too");
});
