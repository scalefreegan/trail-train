// node --test scripts/safe-fetch.test.mjs   (or: cd web && npm test)
//
// A friend's backend fetches URLs the friend typed (the race intake's site
// and links, a race.json's GPX link) from inside the owner's Mac. Loopback is
// where the owner's own backend answers without auth; the LAN and the
// tailnet are the owner's too. scripts/safe-fetch.mjs lets a friend's fetch
// reach public addresses only; the owner's is plain fetch.
//
// Verifier: on a friend's backend, POST /api/race-intake with
// site_url http://127.0.0.1:<owner port>/oura.json — the fetch step logs
// "127.0.0.1 is not a public address" and nothing is cached.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";

import { fetchPublic, isPublicAddress } from "./safe-fetch.mjs";

async function withEnv(vars, fn) {
  const before = {};
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("only public addresses pass", () => {
  for (const ip of ["127.0.0.1", "127.9.9.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.42",
    "169.254.169.254", "100.64.0.1", "100.127.1.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1",
    "64:ff9b::7f00:1", "2002:7f00:1::", "2001::1", "not-an-ip", ""]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["93.184.216.34", "8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001::200e"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test("a friend's fetch cannot reach loopback — by IP, by name, or as IPv6 — and the server never sees it", async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.end("owner data"); });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  try {
    await withEnv({ TRAIL_SECRETS_HOME: "/x/users/ab12cd/secrets" }, async () => {
      for (const url of [`http://127.0.0.1:${port}/oura.json`, `http://localhost:${port}/oura.json`, `http://[::1]:${port}/`, `http://0x7f000001:${port}/`]) {
        await assert.rejects(fetchPublic(url), (e) => e.code === "ERR_ADDRESS_REFUSED" || /not a public address|ECONNREFUSED/.test(e.message), url);
      }
      await assert.rejects(fetchPublic("file:///etc/passwd"), /cannot be fetched/);
    });
    assert.equal(hits, 0, "nothing reached the loopback server");
    // The owner's backend: plain fetch, as it always was.
    await withEnv({ TRAIL_SECRETS_HOME: undefined }, async () => {
      const res = await fetchPublic(`http://127.0.0.1:${port}/oura.json`);
      assert.equal(await res.text(), "owner data");
    });
    assert.equal(hits, 1);
  } finally {
    srv.close();
  }
});

// Verifier: on a friend's backend, run the intake against a site that never
// answers — the fetch step must say "timed out after 20s".
test("a friend's fetch timeout is a TimeoutError, like plain fetch — before the headers and during the body", async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === "/slow-body") { res.writeHead(200); res.write("start"); }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  const check = net.BlockList.prototype.check;
  net.BlockList.prototype.check = () => false; // let the loopback stand in for a public host
  try {
    await withEnv({ TRAIL_SECRETS_HOME: "/x/users/ab12cd/secrets" }, async () => {
      for (const p of ["/hung", "/slow-body"]) {
        await assert.rejects(fetchPublic(`http://127.0.0.1:${port}${p}`, { signal: AbortSignal.timeout(200) }), { name: "TimeoutError" }, p);
      }
    });
  } finally {
    net.BlockList.prototype.check = check;
    srv.closeAllConnections();
    srv.close();
  }
});
