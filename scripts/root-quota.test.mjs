// node --test scripts/root-quota.test.mjs   (or: cd web && npm test)
//
// The size limit on a friend's root (web/backend-env.ts). The routes that ask
// it are exercised on a real friend backend in friend-backend.test.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_ROOT_QUOTA_MB, parseRootQuota, rootQuotaRefusal } from "../web/backend-env.ts";

const MB = 1024 * 1024;

test("TRAIL_ROOT_QUOTA_MB: blank is 1 GB, a whole number of MB is the limit", () => {
  assert.equal(DEFAULT_ROOT_QUOTA_MB, 1024);
  for (const raw of [undefined, "", "  "]) assert.deepEqual(parseRootQuota(raw), { mb: 1024, warning: null });
  assert.deepEqual(parseRootQuota(" 50 "), { mb: 50, warning: null });
});

test("a malformed quota is the default and says so, never no limit", () => {
  for (const raw of ["0", "-1", "1.5", "2GB", "unlimited", "1e9", "9".repeat(30)]) {
    const { mb, warning } = parseRootQuota(raw);
    assert.equal(mb, 1024, raw);
    assert.match(warning ?? "", /ignoring TRAIL_ROOT_QUOTA_MB=.*using 1024/, raw);
  }
});

/** A root holding `bytes`, sparse. */
async function rootOf(t, bytes) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "trail-quota-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "races", "a"), { recursive: true });
  await fs.writeFile(path.join(root, "races", "a", "course.gpx"), "");
  await fs.truncate(path.join(root, "races", "a", "course.gpx"), bytes);
  return root;
}
const friend = (quota) => ({ TRAIL_SECRETS_HOME: "/s", TRAIL_ROOT_QUOTA_MB: quota });

test("a friend is refused once over, or by what would put them over", async (t) => {
  const root = await rootOf(t, 3 * MB);
  assert.equal(rootQuotaRefusal(root, 0, friend("4")), null);
  assert.equal(rootQuotaRefusal(root, MB, friend("4")), null, "exactly full is allowed");
  assert.match(rootQuotaRefusal(root, MB + 1, friend("4")), /does not have room for this \(3 MB of 4 MB used\) — ask the owner/);
  assert.match(rootQuotaRefusal(root, 0, friend("3")), /is full \(3 MB of 3 MB used\)/);
  assert.match(rootQuotaRefusal(root, 0, friend("2")), /is full \(3 MB of 2 MB used\)/);
});

test("the owner is never limited, whatever the variable says", async (t) => {
  const root = await rootOf(t, 3 * MB);
  for (const env of [{}, { TRAIL_GATED: "1", TRAIL_ROOT_QUOTA_MB: "1" }, { TRAIL_SECRETS_HOME: "  ", TRAIL_ROOT_QUOTA_MB: "1" }]) {
    assert.equal(rootQuotaRefusal(root, 100 * MB, env), null);
  }
});

test("links out of the root and the backend's own dependency cache do not count", async (t) => {
  const root = await rootOf(t, MB);
  const elsewhere = await rootOf(t, 10 * MB);
  await fs.symlink(elsewhere, path.join(root, "scripts"));
  await fs.symlink(path.join(elsewhere, "races", "a", "course.gpx"), path.join(root, "races", "a", "linked.gpx"));
  const cache = path.join(root, ".trail", "vite-cache");
  await fs.mkdir(cache, { recursive: true });
  await fs.writeFile(path.join(cache, "dep.js"), Buffer.alloc(5 * MB));
  assert.equal(rootQuotaRefusal(root, 0, { ...friend("2"), TRAIL_VITE_CACHE_DIR: cache }), null);
  assert.match(rootQuotaRefusal(root, 0, friend("2")), /is full/, "without that variable the cache is just files");
});
