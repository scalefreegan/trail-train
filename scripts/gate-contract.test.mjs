// What the app knows about the accounts gate (web/src/account/gateContract.ts),
// imported straight from the TypeScript the app bundles, and held against what
// the gate itself exports.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWANCE_USED_UP, allowanceLabel, connectMessage, connectUrl, isSignedOut, loginUrl, parseConnectResult,
  SERVICE_NAME, SERVICES, withoutConnectResult,
} from "../web/src/account/gateContract.ts";
import { parseSettingsHash } from "../web/src/settings/route.ts";
import { ALLOWANCE_USED_UP as SERVER_SENTENCE } from "./agent-run.mjs";

// The gate is a package of its own, with its own install (`npm ci` in gate/).
// Without that install the checks against it are skipped, and say why; a gate
// module that is missing or broken still fails.
const gate = await import("../gate/connect.mjs").catch((e) => {
  if (e?.code === "ERR_MODULE_NOT_FOUND" && /Cannot find package/.test(e.message)) return null;
  throw e;
});
const needsGate = gate ? {} : { skip: "gate/ has no node_modules: run `npm ci` in gate/ to hold the app against the gate" };
const { PROVIDERS, REASONS, settingsLocation } = gate ?? {};

test("the browser's copy of the cap's sentence is the server's", () => {
  assert.equal(ALLOWANCE_USED_UP, SERVER_SENTENCE);
});

test("sign-in comes back to the same path and hash", () => {
  const url = loginUrl({ pathname: "/", search: "", hash: "#/settings/connections" });
  assert.equal(url, "/__gate/login?next=%2F%23%2Fsettings%2Fconnections");
  assert.equal(new URL(url, "http://x").searchParams.get("next"), "/#/settings/connections");
});

test("only a 401 that says signed_out is a lost session", () => {
  assert.equal(isSignedOut(401, { code: "signed_out" }), true);
  assert.equal(isSignedOut(401, { code: "nope" }), false);
  assert.equal(isSignedOut(401, null), false);
  assert.equal(isSignedOut(403, { code: "signed_out" }), false);
});

test("the app knows the gate's providers by the same names", needsGate, () => {
  assert.deepEqual([...SERVICES].sort(), Object.keys(PROVIDERS).sort());
  for (const svc of SERVICES) assert.equal(SERVICE_NAME[svc], PROVIDERS[svc].name);
});

// the gate's own redirect, taken apart as the browser does
const landing = (svc, reason) => {
  const url = new URL(settingsLocation(svc, reason), "http://x");
  return { result: parseConnectResult(url.search), route: parseSettingsHash(url.hash), rest: withoutConnectResult(url.search) };
};

test("every redirect the gate sends lands on the service's card and is read", needsGate, () => {
  for (const svc of Object.keys(PROVIDERS)) {
    assert.deepEqual(landing(svc), {
      result: { ok: true, service: svc }, route: { tab: "connections", focus: svc }, rest: "",
    });
    for (const reason of REASONS) {
      assert.deepEqual(landing(svc, reason), {
        result: { ok: false, service: svc, reason }, route: { tab: "connections", focus: svc }, rest: "",
      });
    }
  }
  assert.equal(connectMessage(landing("google", "denied").result), "Google Calendar was not connected: access was declined.");
  assert.equal(connectUrl("oura"), "/__gate/connect/oura");
});

test("every reason code the gate has gets its own sentence", needsGate, () => {
  const said = REASONS.map((reason) => connectMessage({ ok: false, service: "oura", reason }));
  assert.equal(new Set(said).size, REASONS.length);
  for (const s of said) assert.doesNotMatch(s, /something went wrong|_/);
});

test("a failed RE-connect says the link from before is still there, instead of 'not connected', and that it works only when known", () => {
  const denied = { ok: false, service: "strava", reason: "denied" };
  assert.equal(connectMessage(denied, "working"), "Strava was not reconnected: access was declined. Your existing link still works.");
  // a lapsed grant is on file all the same: nothing says it works
  assert.equal(connectMessage(denied, "on file"), "Strava was not reconnected: access was declined. The link from before is still on file.");
  assert.equal(connectMessage(denied), "Strava was not connected: access was declined.", "no link before: as it was");
  assert.equal(connectMessage(denied, "none"), "Strava was not connected: access was declined.");
  assert.equal(connectMessage({ ok: true, service: "strava" }, "working"), "Strava is connected. Resync from the top bar to pull your data.");
});

test("an unknown service is no result, and an unknown reason is not echoed", () => {
  assert.equal(parseConnectResult(""), null);
  assert.equal(parseConnectResult("?connected=fax"), null);
  for (const reason of [null, "call this number", "toString"]) {
    assert.equal(connectMessage({ ok: false, service: "oura", reason }), "Oura was not connected: something went wrong. Try again.");
  }
});

test("only the connect parameters are taken off the query", () => {
  assert.equal(withoutConnectResult("?connect_error=oura&reason=denied"), "");
  assert.equal(withoutConnectResult("?x=1&connected=oura"), "?x=1");
});

test("the allowance line", () => {
  assert.equal(allowanceLabel({ email: "a@b.c", owner: true, dailyAgentRuns: null }), "owner");
  assert.equal(allowanceLabel({ email: "a@b.c", owner: false, dailyAgentRuns: 10 }), "10 AI runs a day");
  assert.equal(allowanceLabel({ email: "a@b.c", owner: false, dailyAgentRuns: 1 }), "1 AI run a day");
});
