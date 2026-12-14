// node --test scripts/scrub-response.test.mjs   (or: cd web && npm test)
//
// scrubResponse (web/backend-env.ts) sits on every answer of a friend's
// backend: it takes the owner's paths out of what the app SAYS, and must not
// damage what it streams. A real server and a real client, so lengths and
// framing are the ones a browser would see.

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";

import { pathScrubber, scrubResponse } from "../web/backend-env.ts";

const HOME = "/Users/someowner";
const scrub = pathScrubber([[HOME, "~"]]);

/** Serve one request with `handler` behind the scrubber; return what arrived. */
async function fetched(t, route, handler) {
  const server = http.createServer((req, res) => { scrubResponse(req, res, scrub); handler(res); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: server.address().port, path: route, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks), complete: res.complete }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timed out")));
  });
}

const png = [
  Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(`xmp:${HOME}/Pictures/hero.psd;`), Buffer.alloc(100, 1)]),
  Buffer.alloc(200, 2),
];
const pngBytes = Buffer.concat(png);

for (const [how, send] of [
  ["setHeader, then piped", (res) => {
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Content-Length", String(pngBytes.length));
    Readable.from(png).pipe(res);
  }],
  ["writeHead, then written", (res) => {
    res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(pngBytes.length) });
    res.write(png[0]);
    res.end(png[1]);
  }],
]) {
  test(`an image streamed in two pieces arrives byte for byte (${how})`, async (t) => {
    const got = await fetched(t, "/api/races/x/asset/hero.png", send);
    assert.equal(got.headers["content-length"], String(pngBytes.length));
    assert.ok(got.body.equals(pngBytes), `sent ${pngBytes.length} bytes, received ${got.body.length}`);
  });
}

const parts = [`{"file":"${HOME}/races/a.json",`, `"note":"${"x".repeat(300)}"}`];
const length = String(Buffer.byteLength(parts.join("")));
const scrubbed = { file: "~/races/a.json", note: "x".repeat(300) };

for (const [how, send] of [
  ["setHeader, then piped", (res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Length", length);
    Readable.from(parts.map((p) => Buffer.from(p))).pipe(res);
  }],
  ["writeHead, then written", (res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": length });
    res.write(parts[0]);
    res.end(parts[1]);
  }],
  ["no content type on an error", (res) => {
    res.statusCode = 500;
    res.setHeader("Content-Length", length);
    res.write(parts[0]);
    res.end(parts[1]);
  }],
]) {
  test(`a JSON body written in pieces arrives whole and without the owner's path (${how})`, async (t) => {
    const got = await fetched(t, "/api/thing", send);
    assert.ok(got.complete);
    assert.deepEqual(JSON.parse(got.body.toString("utf8")), scrubbed);
  });
}

test("a body sent in one go keeps a Content-Length, the scrubbed one", async (t) => {
  const got = await fetched(t, "/api/thing", (res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Length", length);
    res.end(parts.join(""));
  });
  assert.equal(got.headers["content-length"], String(got.body.length));
  assert.deepEqual(JSON.parse(got.body.toString("utf8")), scrubbed);
});
