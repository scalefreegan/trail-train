// What the app knows about the accounts gate (web/src/account/gateContract.ts),
// imported straight from the TypeScript the app bundles.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWANCE_USED_UP, allowanceLabel, connectMessage, connectUrl, isSignedOut, loginUrl, parseConnectResult,
  withoutConnectResult,
} from "../web/src/account/gateContract.ts";
import { parseSettingsHash } from "../web/src/settings/route.ts";
import { ALLOWANCE_USED_UP as SERVER_SENTENCE } from "./agent-run.mjs";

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

test("the connect flow lands on the service's card and reads its query", () => {
  assert.deepEqual(parseSettingsHash("#/settings/connections/strava"), { tab: "connections", focus: "strava" });
  assert.deepEqual(parseConnectResult("?connected=strava"), { ok: true, service: "strava" });
  const bad = parseConnectResult("?connect_error=google&reason=denied");
  assert.deepEqual(bad, { ok: false, service: "google", reason: "denied" });
  assert.equal(connectMessage(bad), "Google Calendar was not connected: access was declined.");
  assert.equal(connectUrl("oura"), "/__gate/connect/oura");
});

test("every reason code has its own sentence", () => {
  const codes = ["denied", "provider_error", "expired", "exchange_failed", "scope", "no_refresh_token", "not_configured", "save_failed"];
  const said = codes.map((reason) => connectMessage({ ok: false, service: "oura", reason }));
  assert.equal(new Set(said).size, codes.length);
  for (const s of said) assert.doesNotMatch(s, /something went wrong|_/);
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
