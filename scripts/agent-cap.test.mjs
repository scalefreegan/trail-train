// node --test scripts/agent-cap.test.mjs   (or: cd web && npm test)
//
// TRAIL_AGENT_DAILY_CAP — the daily allowance of paid `claude` runs the
// accounts gate gives each non-owner backend (docs/PRD-accounts.md, "Daily cap
// on paid runs"). claimAgentRun in scripts/agent-run.mjs is called before
// every spawn; these pin what it counts, what it refuses, and that the count
// holds when several processes claim at once (the dev server and the
// coach.mjs it spawns share one counter).
//
// Every run here is TRAIL_FAKE_AGENT or a bare claim against a temp root —
// nothing spawns `claude`.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  ALLOWANCE_USED_UP,
  agentDailyCap,
  claimAgentRun,
  failureHint,
  isTerminalFailure,
  runClaudeJson,
  usagePath,
} from "./agent-run.mjs";

const execFileAsync = promisify(execFile);
const AGENT_RUN = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent-run.mjs");

const localDate = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** Run `fn` with the given variables set (undefined = unset), then put them back. */
async function withEnv(vars, fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (v) => {
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(before);
  }
}

async function withRoot(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "trail-cap-"));
  try {
    return await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const readUsage = async (root) => JSON.parse(await fs.readFile(usagePath(root), "utf8"));

test("no cap: every claim is allowed and nothing is written", async () => {
  await withRoot(async (root) => {
    for (const cap of [undefined, "", "   "]) {
      await withEnv({ TRAIL_AGENT_DAILY_CAP: cap }, async () => {
        assert.equal(agentDailyCap(), null);
        assert.equal(await claimAgentRun(root), null);
      });
    }
    await assert.rejects(fs.stat(path.join(root, ".trail")), { code: "ENOENT" }, "an uncapped run must not create .trail/");
  });
});

test("a cap of n allows n runs today, then refuses with the allowance sentence and stops counting", async () => {
  await withRoot(async (root) => {
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "2" }, async () => {
      assert.deepEqual(await claimAgentRun(root), { date: localDate(), count: 1, cap: 2 });
      assert.deepEqual(await claimAgentRun(root), { date: localDate(), count: 2, cap: 2 });
      await assert.rejects(claimAgentRun(root), { message: ALLOWANCE_USED_UP });
      await assert.rejects(claimAgentRun(root), { message: ALLOWANCE_USED_UP });
      assert.deepEqual(await readUsage(root), { date: localDate(), count: 2 }, "a refused run is not counted");
      // The lock is released after every claim, refused ones included.
      await assert.rejects(fs.stat(`${usagePath(root)}.lock`), { code: "ENOENT" });
    });
    // Raising the cap mid-day (the gate re-reads gate.json on restart) lets
    // the remaining difference through, counted from today's total.
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "3" }, async () => {
      assert.equal((await claimAgentRun(root)).count, 3);
      await assert.rejects(claimAgentRun(root), { message: ALLOWANCE_USED_UP });
    });
  });
});

test("an earlier day's count is spent history: the allowance resets at local midnight", async () => {
  await withRoot(async (root) => {
    await fs.mkdir(path.dirname(usagePath(root)), { recursive: true });
    await fs.writeFile(usagePath(root), JSON.stringify({ date: "2000-01-01", count: 99 }));
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "1" }, async () => {
      assert.equal((await claimAgentRun(root)).count, 1);
      assert.deepEqual(await readUsage(root), { date: localDate(), count: 1 });
    });
  });
});

test("a cap of 0 refuses every run; a malformed cap refuses too, rather than meaning unlimited", async () => {
  await withRoot(async (root) => {
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "0" }, async () => {
      await assert.rejects(claimAgentRun(root), { message: ALLOWANCE_USED_UP });
    });
    for (const bad of ["ten", "-1", "2.5", "1e3"]) {
      await withEnv({ TRAIL_AGENT_DAILY_CAP: bad }, async () => {
        await assert.rejects(claimAgentRun(root), /TRAIL_AGENT_DAILY_CAP=.* is not a whole number/, bad);
      });
    }
  });
});

test("the refusal is classified like a usage limit: passed through as written, and terminal", () => {
  assert.equal(failureHint(ALLOWANCE_USED_UP), ALLOWANCE_USED_UP);
  assert.equal(failureHint(`Error: ${ALLOWANCE_USED_UP}`), ALLOWANCE_USED_UP);
  assert.equal(isTerminalFailure(ALLOWANCE_USED_UP), true);
});

test("concurrent claims in one process never overshoot the cap", async () => {
  await withRoot(async (root) => {
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "7" }, async () => {
      const results = await Promise.allSettled(Array.from({ length: 20 }, () => claimAgentRun(root)));
      const ok = results.filter((r) => r.status === "fulfilled");
      assert.equal(ok.length, 7);
      assert.deepEqual(ok.map((r) => r.value.count).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7]);
      assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.message === ALLOWANCE_USED_UP));
      assert.equal((await readUsage(root)).count, 7);
    });
  });
});

test("concurrent claims from separate processes never overshoot the cap", async () => {
  await withRoot(async (root) => {
    const script = `
      const { claimAgentRun } = await import(${JSON.stringify(AGENT_RUN)});
      try { await claimAgentRun(${JSON.stringify(root)}); console.log("ok"); }
      catch (e) { console.log("refused: " + e.message); }
    `;
    const env = { ...process.env, TRAIL_AGENT_DAILY_CAP: "5" };
    delete env.NODE_TEST_CONTEXT; // the children are plain scripts, not test files
    const outs = await Promise.all(Array.from({ length: 12 }, () =>
      execFileAsync(process.execPath, ["--input-type=module", "-e", script], { env }).then((r) => r.stdout.trim())));
    assert.equal(outs.filter((o) => o === "ok").length, 5, outs.join("\n"));
    assert.ok(outs.filter((o) => o !== "ok").every((o) => o === `refused: ${ALLOWANCE_USED_UP}`), outs.join("\n"));
    assert.equal((await readUsage(root)).count, 5);
  });
});

test("a lock left by a dead claimer is broken, not waited on forever", async () => {
  await withRoot(async (root) => {
    // A pid that was real a moment ago and is now certainly gone.
    const child = spawn(process.execPath, ["-e", ""]);
    const deadPid = child.pid;
    await new Promise((r) => child.on("exit", r));
    const lock = `${usagePath(root)}.lock`;
    await fs.mkdir(path.dirname(lock), { recursive: true });
    await fs.writeFile(lock, `${deadPid}.${Date.now()}.abc`);
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "3" }, async () => {
      const t0 = Date.now();
      assert.equal((await claimAgentRun(root)).count, 1);
      assert.ok(Date.now() - t0 < 5_000, "a dead holder's lock is broken at once, not after the wait");
    });
    await assert.rejects(fs.stat(lock), { code: "ENOENT" });
  });
});

test("a lock held far longer than any claim takes is broken even when its pid is alive", async () => {
  // pid reuse: the holder died and something else now has its number.
  await withRoot(async (root) => {
    const lock = `${usagePath(root)}.lock`;
    await fs.mkdir(path.dirname(lock), { recursive: true });
    await fs.writeFile(lock, `${process.pid}.0.abc`);
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "3" }, async () => {
      assert.equal((await claimAgentRun(root)).count, 1);
    });
  });
});

test("a live holder is waited for, not broken", async () => {
  await withRoot(async (root) => {
    const lock = `${usagePath(root)}.lock`;
    await fs.mkdir(path.dirname(lock), { recursive: true });
    const held = `${process.pid}.${Date.now()}.held`;
    await fs.writeFile(lock, held);
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "3" }, async () => {
      let done = false;
      const claim = claimAgentRun(root).then((r) => { done = true; return r; });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(done, false, "the claim must wait while a live claimer holds the lock");
      assert.equal(await fs.readFile(lock, "utf8"), held, "and must leave that claimer's lock alone");
      await fs.rm(lock); // the holder releases
      assert.equal((await claim).count, 1);
    });
  });
});

test("TRAIL_FAKE_AGENT runs count against the cap, and the refusal reaches runClaudeJson's caller", async () => {
  await withRoot(async (root) => {
    const reply = path.join(root, "reply.json");
    await fs.writeFile(reply, '{"summary":"canned"}');
    await withEnv({ TRAIL_PROJECT_ROOT: root, TRAIL_FAKE_AGENT: reply, TRAIL_AGENT_DAILY_CAP: "1" }, async () => {
      assert.equal((await runClaudeJson({ prompt: "anything" })).text, '{"summary":"canned"}');
      assert.deepEqual(await readUsage(root), { date: localDate(), count: 1 }, "counted under TRAIL_PROJECT_ROOT");
      await assert.rejects(runClaudeJson({ prompt: "anything" }), { message: ALLOWANCE_USED_UP });
    });
  });
});

test("with no cap, runClaudeJson behaves exactly as before and writes no counter", async () => {
  await withRoot(async (root) => {
    const reply = path.join(root, "reply.json");
    await fs.writeFile(reply, "{}");
    await withEnv({ TRAIL_PROJECT_ROOT: root, TRAIL_FAKE_AGENT: reply, TRAIL_AGENT_DAILY_CAP: undefined }, async () => {
      for (let i = 0; i < 3; i++) assert.equal((await runClaudeJson({ prompt: "x" })).text, "{}");
    });
    await assert.rejects(fs.stat(path.join(root, ".trail")), { code: "ENOENT" });
  });
});

test("the max-turns retry is a second run: claimed, and refused when it would go over", async () => {
  // A stand-in `claude` on PATH — a shell script, not the CLI — that runs out
  // of turns on its first call and answers on its second, so the retry path
  // runs for real without a real spawn.
  await withRoot(async (root) => {
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "claude"), [
      "#!/bin/sh",
      'n=$(cat "$STUB_CALLS" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$STUB_CALLS"',
      `if [ "$n" = 1 ]; then echo '{"is_error":true,"subtype":"error_max_turns","result":""}'; exit 1; fi`,
      `echo '{"is_error":false,"subtype":"success","result":"answered"}'`,
      "",
    ].join("\n"), { mode: 0o755 });
    const calls = path.join(root, "calls");
    const run = () => runClaudeJson({ prompt: "x", retryNudge: "\n\nanswer now", timeoutSec: 120 });
    await withEnv({
      TRAIL_PROJECT_ROOT: root,
      TRAIL_FAKE_AGENT: undefined,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      STUB_CALLS: calls,
    }, async () => {
      // Never let a PATH surprise turn this into a real, billable spawn.
      const { stdout } = await execFileAsync("sh", ["-c", "command -v claude"], { env: process.env });
      assert.equal(stdout.trim(), path.join(bin, "claude"), "the stub must be the `claude` that runs");
      await withEnv({ TRAIL_AGENT_DAILY_CAP: "1" }, async () => {
        await assert.rejects(run(), { message: ALLOWANCE_USED_UP });
        assert.equal((await fs.readFile(calls, "utf8")).trim(), "1", "the refused retry never spawned");
      });
      await fs.rm(usagePath(root));
      await fs.rm(calls);
      await withEnv({ TRAIL_AGENT_DAILY_CAP: "2" }, async () => {
        const res = await run();
        assert.equal(res.text, "answered");
        assert.equal(res.retried, true);
        assert.equal((await readUsage(root)).count, 2, "first attempt and retry both counted");
      });
    });
  });
});
