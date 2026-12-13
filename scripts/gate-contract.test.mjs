// What the app knows about the accounts gate (web/src/account/gateContract.ts),
// imported straight from the TypeScript the app bundles.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWANCE_USED_UP, allowanceLabel, connectMessage, connectUrl, isSignedOut, loginUrl, parseConnectResult,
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

test("the connect flow's hash opens the connections tab and reads as a result", () => {
  const ok = "#/settings/connections?connected=strava";
  assert.deepEqual(parseSettingsHash(ok), { tab: "connections", focus: null });
  assert.deepEqual(parseConnectResult(ok), { ok: true, service: "strava" });
  const bad = "#/settings/connections?connect_error=google&reason=access_denied";
  assert.deepEqual(parseConnectResult(bad), { ok: false, service: "google", reason: "access_denied" });
  assert.match(connectMessage(parseConnectResult(bad)), /Google Calendar was not connected: access was declined/);
  assert.equal(connectUrl("oura"), "/__gate/connect/oura");
});

test("an unknown service or a reason that is not a code is not shown", () => {
  assert.equal(parseConnectResult("#/settings/connections"), null);
  assert.equal(parseConnectResult("#/settings/connections?connected=fax"), null);
  const r = parseConnectResult("#/settings/connections?connect_error=oura&reason=call%20this%20number");
  assert.equal(r.reason, null);
  assert.equal(connectMessage(r), "Oura was not connected. Try again.");
  assert.match(connectMessage({ ok: false, service: "oura", reason: "state_mismatch" }), /\(state mismatch\)$/);
});

test("the allowance line", () => {
  assert.equal(allowanceLabel({ email: "a@b.c", owner: true, dailyAgentRuns: null }), "owner");
  assert.equal(allowanceLabel({ email: "a@b.c", owner: false, dailyAgentRuns: 10 }), "10 AI runs a day");
  assert.equal(allowanceLabel({ email: "a@b.c", owner: false, dailyAgentRuns: 1 }), "1 AI run a day");
});
