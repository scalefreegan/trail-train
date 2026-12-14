// fetch() for URLs a person typed — the race intake's site and links, a
// race.json's GPX link — on a FRIEND's backend.
//
// Every backend runs on the owner's Mac, as the owner. A server-side fetch of
// a URL the friend controls is therefore a request from inside the owner's
// machine: http://127.0.0.1:38110/oura.json is the owner's own backend (no
// auth on loopback, by design), and loopback, the LAN and the tailnet
// (100.64.0.0/10) hold everything else the owner runs. Whatever answers is
// cached into the friend's race folder, where they can read it. So on a
// friend's backend these fetches may reach PUBLIC addresses only:
//
//   - the address is checked when the connection is made (a custom `lookup`
//     for names, a direct check for IP literals), so a name that resolves to
//     a public address for a check and a private one for the connect — DNS
//     rebinding — is still refused;
//   - redirects are followed by hand, each hop checked the same way, at most
//     MAX_REDIRECTS of them.
//
// The owner's backend is unchanged: plain fetch, which is what the owner has
// always had — it is their machine. (isFriendBackend, web/backend-env.ts.)

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { isFriendBackend } from "./lib.mjs";

export const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Ceiling on what one response may buffer; callers apply their own,
    smaller caps after. */
const HARD_MAX_BYTES = 128 * 1024 * 1024;

const blocked = new net.BlockList();
for (const [net4, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blocked.addSubnet(net4, bits, "ipv4");
// (No ::ffff:0:0/96 rule: BlockList already checks an IPv4-mapped address
// against the IPv4 rules above — and that rule would match every IPv4.)
for (const [net6, bits] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64],
  ["2001::", 32], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
]) blocked.addSubnet(net6, bits, "ipv6");

/**
 * True for an address a friend's fetch may connect to: not loopback, private,
 * link-local, CGNAT/tailnet, multicast, reserved, documentation, or an IPv6
 * form that embeds an IPv4 address (mapped, NAT64, 6to4, Teredo).
 * @param {string} ip
 */
export function isPublicAddress(ip) {
  const family = net.isIP(ip);
  if (family === 4) return !blocked.check(ip, "ipv4");
  if (family === 6) return !blocked.check(ip, "ipv6");
  return false;
}

function refused(host, address) {
  const e = new Error(`${host} is not a public address${address && address !== host ? ` (${address})` : ""} — this account can only fetch from the public internet`);
  e.code = "ERR_ADDRESS_REFUSED";
  return e;
}

/** dns.lookup, refusing any answer that is not public. Honors `all`, which
    Node's happy-eyeballs connect asks for. */
function publicLookup(hostname, options, callback) {
  if (typeof options === "function") { callback = options; options = {}; }
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad || addresses.length === 0) return callback(refused(hostname, bad?.address));
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

function decode(res) {
  const enc = String(res.headers["content-encoding"] || "").trim().toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") return res.pipe(zlib.createGunzip());
  if (enc === "deflate") return res.pipe(zlib.createInflate());
  if (enc === "br") return res.pipe(zlib.createBrotliDecompress());
  return res;
}

/** One request, no redirect following. */
function requestOnce(url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && !isPublicAddress(host)) return reject(refused(host));
    // http reports an aborted signal as a bare AbortError; say why, as fetch
    // does (AbortSignal.timeout's reason is the TimeoutError callers test for).
    const fail = (e) => reject(signal?.aborted ? signal.reason : e);
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(url, {
      method: "GET",
      headers: { "accept-encoding": "gzip, deflate, br", ...headers },
      lookup: publicLookup,
      signal,
    }, (res) => {
      const chunks = [];
      let total = 0;
      const body = decode(res);
      body.on("data", (c) => {
        total += c.length;
        if (total > HARD_MAX_BYTES) { req.destroy(new Error(`larger than ${HARD_MAX_BYTES} bytes`)); return; }
        chunks.push(c);
      });
      body.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, buffer: Buffer.concat(chunks) }));
      body.on("error", fail);
      res.on("error", fail);
    });
    req.on("error", fail);
    req.end();
  });
}

/**
 * fetch(url, init) for a person-supplied URL. The owner's backend: exactly
 * fetch(). A friend's: GET only, public addresses only (see the header),
 * redirects followed by hand — and the result is a real Response whose `url`
 * is where the last hop landed, so callers need no second code path.
 * @param {string|URL} input
 * @param {{headers?: Record<string,string>, signal?: AbortSignal, redirect?: string}} [init]
 * @returns {Promise<Response>}
 */
export async function fetchPublic(input, init = {}) {
  if (!isFriendBackend()) return fetch(input, init);
  let url = new URL(String(input));
  for (let hop = 0; ; hop++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`${url.protocol} URLs cannot be fetched`);
    const res = await requestOnce(url, { headers: init.headers ?? {}, signal: init.signal });
    const location = res.headers.location;
    if (REDIRECTS.has(res.status) && location) {
      if (hop >= MAX_REDIRECTS) throw new Error(`more than ${MAX_REDIRECTS} redirects`);
      url = new URL(String(location), url);
      continue;
    }
    const h = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (v === undefined) continue;
      // the body is already decoded: its length and encoding are not these
      if (k === "content-encoding" || k === "content-length") continue;
      for (const one of Array.isArray(v) ? v : [v]) h.append(k, String(one));
    }
    const nullBody = res.status === 204 || res.status === 304 || (res.status >= 100 && res.status < 200);
    const response = new Response(nullBody ? null : res.buffer, { status: res.status, headers: h });
    Object.defineProperty(response, "url", { value: url.href });
    return response;
  }
}
