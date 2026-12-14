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
  usageLockPath,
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

/** What .trail/ holds: after every claim has returned, only the counter — no
    lock, and no half-built one beside it. */
const trailFiles = async (root) => (await fs.readdir(path.dirname(usagePath(root)))).sort();

/** A pid that was real a moment ago and is now certainly gone. */
async function goneAPid() {
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => child.on("exit", r));
  return child.pid;
}

/** Plant a lock as withLock leaves one: a directory holding one empty file
    named for its holder. Returns that file's path. */
async function plantLock(root, owner) {
  const lock = usageLockPath(root);
  await fs.mkdir(lock, { recursive: true });
  const file = path.join(lock, owner);
  await fs.writeFile(file, "");
  return file;
}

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
      assert.deepEqual(await trailFiles(root), ["agent-usage.json"]);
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

test("concurrent claims from separate processes never overshoot the cap, however their steps interleave", async () => {
  // The test above rarely catches claimers mid-step. These are made to
  // interleave badly: every fs/promises call in each child waits a random few
  // ms before it starts and after it ends, which widens every gap between
  // looking at the lock and acting on it — the gaps a stale-lock break or a
  // release can fall into. Each child exits as soon as it has claimed, so the
  // rest keep meeting locks whose holders have just died. (The delay reaches
  // agent-run.mjs because it calls fs.<name> on the one fs/promises object,
  // looked up at call time.) A lock that moved a live holder's lock aside and
  // could not always put it back let 13–18 of these 24 through a cap of 12.
  await withRoot(async (root) => {
    const script = `
      import fs from "node:fs/promises";
      const nap = () => new Promise((r) => setTimeout(r, Math.random() * 15));
      for (const name of Object.keys(fs)) {
        const real = fs[name];
        if (typeof real !== "function") continue;
        fs[name] = async (...args) => {
          await nap();
          try { return await real.apply(fs, args); } finally { await nap(); }
        };
      }
      const { claimAgentRun } = await import(${JSON.stringify(AGENT_RUN)});
      try { await claimAgentRun(${JSON.stringify(root)}); console.log("ok"); }
      catch (e) { console.log("refused: " + e.message); }
    `;
    const env = { ...process.env, TRAIL_AGENT_DAILY_CAP: "12" };
    delete env.NODE_TEST_CONTEXT;
    const outs = await Promise.all(Array.from({ length: 24 }, () =>
      execFileAsync(process.execPath, ["--input-type=module", "-e", script], { env }).then((r) => r.stdout.trim())));
    assert.equal(outs.filter((o) => o === "ok").length, 12, outs.join("\n"));
    assert.ok(outs.filter((o) => o !== "ok").every((o) => o === `refused: ${ALLOWANCE_USED_UP}`), outs.join("\n"));
    assert.equal((await readUsage(root)).count, 12);
    assert.deepEqual(await trailFiles(root), ["agent-usage.json"]);
  });
});

test("a lock left by a dead claimer is broken, not waited on forever", async () => {
  await withRoot(async (root) => {
    await plantLock(root, `${await goneAPid()}.${Date.now()}.abc`);
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "3" }, async () => {
      const t0 = Date.now();
      assert.equal((await claimAgentRun(root)).count, 1);
      assert.ok(Date.now() - t0 < 5_000, "a dead holder's lock is broken at once, not after the wait");
    });
    assert.deepEqual(await trailFiles(root), ["agent-usage.json"]);
  });
});

test("a lock held far longer than any claim takes is broken even when its pid is alive", async () => {
  // pid reuse: the holder died and something else now has its number.
  await withRoot(async (root) => {
    const owner = await plantLock(root, `${process.pid}.0.abc`);
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(owner, old, old);
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "3" }, async () => {
      assert.equal((await claimAgentRun(root)).count, 1);
    });
  });
});

test("a live holder is waited for, not broken", async () => {
  await withRoot(async (root) => {
    const owner = await plantLock(root, `${process.pid}.${Date.now()}.held`);
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "3" }, async () => {
      let done = false;
      const claim = claimAgentRun(root).then((r) => { done = true; return r; });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(done, false, "the claim must wait while a live claimer holds the lock");
      await fs.stat(owner); // and must leave that claimer's lock alone
      // The holder releases as withLock does: its own file, then the
      // directory only if it is still empty. (A recursive rm here raced the
      // waiting claim: it could take the lock between rm's unlink and its
      // rmdir, which then failed ENOTEMPTY under load.)
      await fs.unlink(owner);
      await fs.rmdir(usageLockPath(root)).catch((e) => { if (!["ENOENT", "ENOTEMPTY"].includes(e.code)) throw e; });
      assert.equal((await claim).count, 1);
    });
  });
});

test("a stale judgment that is out of date by the time it acts breaks nothing", async (t) => {
  // The interleaving that once let two claimers count at once, made to
  // happen every time: a claimer finds a dead holder's lock, and between
  // judging it stale and breaking it, the lock changes hands — the dead
  // holder had released it before it died, and a live claimer took it.
  await withRoot(async (root) => {
    const dead = await plantLock(root, `${await goneAPid()}.${Date.now()}.dead`);
    const live = path.join(usageLockPath(root), `${process.pid}.${Date.now()}.live`);
    const realStat = fs.stat;
    let handedOver = false;
    // The claimer's last look before it breaks the lock is its stat of the
    // holder's file — so the lock changes hands just after that.
    t.mock.method(fs, "stat", async (...args) => {
      const st = await realStat.apply(fs, args);
      if (args[0] === dead && !handedOver) {
        handedOver = true;
        await fs.unlink(dead);
        await fs.writeFile(live, "");
      }
      return st;
    });
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "3" }, async () => {
      let done = false;
      const claim = claimAgentRun(root).then((r) => { done = true; return r; });
      // The live holder lets go the way withLock does: its own file, then the
      // directory only if it is empty. (Not `rm -r`: the claimer may already
      // have renamed its own lock onto the emptied directory, and a recursive
      // rm would then delete THAT lock out from under it, or fail on it.)
      const release = async () => {
        await fs.rm(live, { force: true });
        try { await fs.rmdir(usageLockPath(root)); } catch (e) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(e.code)) throw e; }
      };
      try {
        // Waited for, not timed: under load the claimer takes as long as it takes to get there.
        const deadline = Date.now() + 10_000;
        while (!handedOver && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
        assert.equal(handedOver, true, "the claimer judged the dead holder's lock");
        await new Promise((r) => setTimeout(r, 150)); // several of its retries
        assert.equal(done, false, "and then waited for the live holder rather than breaking its lock");
        assert.deepEqual(await fs.readdir(usageLockPath(root)), [path.basename(live)]);
      } finally {
        await release();
        // Settled before withRoot removes the root, so a failure above is
        // reported as itself, not as the cleanup racing a running claim.
        await claim.catch(() => {});
      }
      assert.equal((await claim).count, 1);
    });
  });
});

test("a claimer whose lock was broken as stale lets go of its own lock only", async (t) => {
  // Two claims are held mid-count (their read of the counter is made to
  // wait): the first long enough to be judged stale, so the second breaks
  // its lock and takes over. When the first finishes, it must not release
  // the second's lock — a third claimer still has to wait for the second.
  await withRoot(async (root) => {
    const realReadFile = fs.readFile;
    const gates = [];
    t.mock.method(fs, "readFile", async (...args) => {
      if (args[0] === usagePath(root)) {
        let open;
        const gate = new Promise((r) => { open = r; });
        gates.push(open);
        await gate;
      }
      return realReadFile.apply(fs, args);
    });
    const until = async (cond) => { while (!cond()) await new Promise((r) => setTimeout(r, 5)); };
    await withEnv({ TRAIL_AGENT_DAILY_CAP: "5" }, async () => {
      const first = claimAgentRun(root);
      await until(() => gates.length === 1);
      const [firstOwner] = await fs.readdir(usageLockPath(root));
      const old = new Date(Date.now() - 60_000);
      await fs.utimes(path.join(usageLockPath(root), firstOwner), old, old);
      const second = claimAgentRun(root);
      await until(() => gates.length === 2);
      const [secondOwner] = await fs.readdir(usageLockPath(root));
      assert.notEqual(secondOwner, firstOwner, "the second claim broke the first's stale lock");
      gates[0]();
      await first;
      assert.deepEqual(await fs.readdir(usageLockPath(root)), [secondOwner], "the first let go of nothing of the second's");
      let thirdDone = false;
      const third = claimAgentRun(root).then((r) => { thirdDone = true; return r; });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(thirdDone, false, "a third claim waits for the second");
      gates[1]();
      await second;
      await until(() => gates.length === 3);
      gates[2]();
      await third;
      assert.deepEqual(await trailFiles(root), ["agent-usage.json"]);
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
