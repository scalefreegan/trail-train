// node --test scripts/friend-backend.test.mjs   (or: cd web && npm test)
//
// A FRIEND's backend — the real Vite dev server, started the way the gate
// starts it (gate/roots.mjs ensureRoot, gate/supervisor.mjs backendSpec and
// viteCommand: cwd = the checkout's web/, TRAIL_PROJECT_ROOT = the friend's
// root, TRAIL_SECRETS_HOME set) — must serve the app and the friend's own
// snapshots, and nothing of the owner's.
//
// Nothing real is involved: the "checkout" is a throwaway copy of this one
// (code only — APFS clones on macOS) with FAKE owner data planted in it, the
// homes are temp dirs, sync is faked (TRAIL_FAKE_SYNC), the agent is canned
// (TRAIL_FAKE_AGENT), and every port is ephemeral.
//
// Verifier: on a friend's backend, GET /public/strava.json and
// GET /@fs/<checkout>/web/public/strava.json — 403/404, never the owner's
// file; GET /strava.json — the friend's own.

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureRoot } from "../gate/roots.mjs";
import { backendSpec, freePort, viteCommand } from "../gate/supervisor.mjs";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MARK = crypto.randomBytes(4).toString("hex");
const OWNER = `OWNER_CANARY_${MARK}`;
const FRIEND = `FRIEND_CANARY_${MARK}`;
const OTHER = `OTHER_FRIEND_CANARY_${MARK}`;

/** A code-only copy of this checkout, with fake owner data planted in it. */
async function fakeCheckout(dest) {
  const clone = (rel) => {
    const src = path.join(CHECKOUT, rel);
    const dst = path.join(dest, rel);
    const r = process.platform === "darwin"
      ? spawnSync("cp", ["-c", "-R", src, dst])
      : spawnSync("cp", ["-R", src, dst]);
    if (r.status !== 0) throw new Error(`cp ${rel}: ${r.stderr}`);
  };
  await fs.mkdir(path.join(dest, "web", "public"), { recursive: true });
  await fs.mkdir(path.join(dest, "config"), { recursive: true });
  // all of web/ that is code: not its data (public/), tests or build output
  for (const f of await fs.readdir(path.join(CHECKOUT, "web"))) {
    if (["public", "tests", "dist", "dist-crew"].includes(f) || f.startsWith(".")) continue;
    clone(path.join("web", f));
  }
  clone("scripts");
  for (const f of ["favicon.svg", "icons.svg"]) clone(path.join("web", "public", f));
  for (const f of ["profile.example.json", "goals.example.json"]) clone(path.join("config", f));
  // the OWNER's data — everything a friend must never be served
  const owner = (rel, body) => fs.mkdir(path.dirname(path.join(dest, rel)), { recursive: true })
    .then(() => fs.writeFile(path.join(dest, rel), body));
  for (const f of ["strava.json", "oura.json", "coach.json", "google-cal.json", "crew-base.json", "state.json"]) {
    await owner(path.join("web", "public", f), JSON.stringify({ [OWNER]: f }));
  }
  await owner(path.join("config", "profile.json"), JSON.stringify({ [OWNER]: "profile" }));
  await owner(path.join("races", "owner-race", "race.json"), JSON.stringify({ [OWNER]: "race" }));
  await owner(".env.local", `TRAIL_TAILNET_ORIGINS=\n# ${OWNER}\n`);
  await owner(path.join(".trail", "agent-usage.json"), JSON.stringify({ [OWNER]: "usage" }));
}

/** GET/POST exactly this path — no client-side normalization of `..`, `%2e`
    or `//`, which is the point. */
function raw(port, method, reqPath, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { data += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.setTimeout(60_000, () => req.destroy(new Error(`timeout: ${method} ${reqPath}`)));
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startVite(checkout, spec, port) {
  const cmd = viteCommand(checkout)({ port });
  const proc = spawn(cmd.command, cmd.args, { cwd: cmd.cwd, env: { ...spec.env, TRAIL_PORT: String(port) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout.on("data", (d) => { log += d; });
  proc.stderr.on("data", (d) => { log += d; });
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (proc.exitCode !== null) throw new Error(`vite exited ${proc.exitCode}:\n${log}`);
    try {
      const r = await raw(port, "GET", "/", { headers: { accept: "text/html" } });
      if (r.status === 200) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`vite never answered:\n${log}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  return { proc, log: () => log, stop: () => { try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ } } };
}

let friendEditor, ownerEditor, oldUpload;
let tmp, checkout, friendRoot, friendSecrets, friendCacheDir, friend, owner, sharedTmpFile;

test.before(async () => {
  tmp = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), "trail-friend-backend-")));
  checkout = path.join(tmp, "checkout");
  await fakeCheckout(checkout);
  const ownerHome = path.join(tmp, "owner-home");
  await fs.mkdir(path.join(ownerHome, ".config", "strava-mcp"), { recursive: true });
  await fs.writeFile(path.join(ownerHome, ".config", "strava-mcp", "config.json"), JSON.stringify({ [OWNER]: "token" }));
  const gateHome = path.join(tmp, "gate-home");

  const paths = await ensureRoot({ home: gateHome, id: "abcdef012345", checkout });
  friendRoot = paths.root;
  friendSecrets = paths.secrets;
  await fs.writeFile(path.join(friendRoot, "web", "public", "strava.json"), JSON.stringify({ [FRIEND]: "strava" }));
  const other = await ensureRoot({ home: gateHome, id: "fedcba543210", checkout });
  await fs.writeFile(path.join(other.root, "web", "public", "strava.json"), JSON.stringify({ [OTHER]: "strava" }));

  const fakeAgent = path.join(tmp, "fake-agent.json");
  await fs.writeFile(fakeAgent, "{}");
  sharedTmpFile = path.join(os.tmpdir(), `trail-shared-tmp-${MARK}.txt`);
  await fs.writeFile(sharedTmpFile, OWNER);
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: ownerHome,
    TMPDIR: os.tmpdir(),
    // replaced by a recording stub below; never a real editor
    LAUNCH_EDITOR: "true",
    EDITOR: "true",
    TRAIL_FAKE_SYNC: "1",
    TRAIL_FAKE_AGENT: fakeAgent,
  };
  const config = { origins: ["http://localhost:38100"], defaultDailyAgentRuns: 3, ownerPort: 0 };
  const friendSpec = backendSpec({ key: "abcdef012345", owner: false, config, dailyAgentRuns: 3, paths, baseEnv });
  // the gate gives each friend's backend its own dep cache in their root
  assert.ok(friendSpec.env.TRAIL_VITE_CACHE_DIR?.startsWith(friendRoot + path.sep), "backendSpec sets TRAIL_VITE_CACHE_DIR");
  friendCacheDir = friendSpec.env.TRAIL_VITE_CACHE_DIR;
  // A stand-in editor per backend: it only writes down what it was asked to
  // open. Nothing on this machine is ever launched.
  const recorder = async (name) => {
    const log = path.join(tmp, `${name}-editor.log`);
    const bin = path.join(tmp, `${name}-editor.sh`);
    await fs.writeFile(bin, `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
    return { log, bin };
  };
  friendEditor = await recorder("friend");
  ownerEditor = await recorder("owner");
  friendSpec.env.LAUNCH_EDITOR = friendEditor.bin;
  // an upload from two hours ago, to be swept at startup
  oldUpload = path.join(friendRoot, ".trail", "uploads", "trail-train-intake-upload-old");
  await fs.mkdir(oldUpload, { recursive: true });
  await fs.writeFile(path.join(oldUpload, "old.txt"), "left behind");
  const then = new Date(Date.now() - 2 * 3600_000);
  await fs.utimes(oldUpload, then, then);
  // the ungated app, as `npm run dev` starts it: no TRAIL_* at all
  const ungatedEnv = { ...baseEnv, LAUNCH_EDITOR: ownerEditor.bin };
  delete ungatedEnv.TRAIL_FAKE_SYNC;
  delete ungatedEnv.TRAIL_FAKE_AGENT;
  const ungatedSpec = { env: ungatedEnv };
  const [fp, op] = [await freePort(), await freePort()];
  [friend, owner] = await Promise.all([startVite(checkout, friendSpec, fp), startVite(checkout, ungatedSpec, op)]);
  friend.port = fp;
  owner.port = op;
});

test.after(async () => {
  friend?.stop();
  owner?.stop();
  if (sharedTmpFile) await fs.rm(sharedTmpFile, { force: true });
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

test("a friend's backend serves none of the owner's files, however the path is spelled", async () => {
  const pub = path.join(checkout, "web", "public");
  const leakPaths = [
    "/public/strava.json", "/public/oura.json", "/public/crew-base.json", "/public/coach.json",
    "/public/strava.json?raw", "/public/strava.json?import", "/public/strava.json?url", "/public/strava.json?inline",
    "/public/strava.json?import&raw", "/public/strava.json?raw??", "/public/strava.json?import&raw??",
    "/%70ublic/strava.json", "/public%2fstrava.json", "/public%2Fstrava.json", "//public/strava.json", "/./public/strava.json",
    "/src/../public/strava.json", "/src/%2e%2e/public/strava.json", "/src/%2E%2E/public/strava.json",
    `/@fs${pub}/strava.json`, `/@fs${pub}/strava.json?raw`, `/@fs${pub}/strava.json?import`, `/@fs${pub}/strava.json?url`,
    `/@fs${pub}/oura.json`, `//@fs${pub}/strava.json`, `/@fs/${pub}/strava.json`,
    `/@fs${friendRoot}/web/src/../public/strava.json`, `/@fs${friendRoot}/web/src/%2e%2e/public/strava.json`,
    `/@fs${checkout}/config/profile.json`, `/@fs${checkout}/races/owner-race/race.json`,
    `/@fs${checkout}/.env.local`, `/@fs${checkout}/.trail/agent-usage.json`,
    `/@fs${tmp}/owner-home/.config/strava-mcp/config.json`,
    `/@fs${tmp}/gate-home/users/fedcba543210/root/web/public/strava.json`,
    `/@fs${sharedTmpFile}`,
    "/../public/strava.json",
    `/__open-in-editor?file=${pub}/strava.json`,
  ];
  // Paths that name no file under the Vite root: the SPA's own index.html
  // may answer them (200), but never a byte of anyone's data.
  const fallbackPaths = [`/@id/${pub}/strava.json`, `/@id/@fs${pub}/strava.json`, "/web/public/strava.json"];
  const leaked = [];
  for (const p of [...leakPaths, ...fallbackPaths]) {
    const r = await raw(friend.port, "GET", p);
    const strict = leakPaths.includes(p);
    const isAppShell = r.status === 200 && r.body.includes('<div id="root"></div>');
    if (r.body.includes(OWNER) || r.body.includes(OTHER) || (strict ? r.status !== 403 && r.status !== 404 : !(isAppShell || r.status === 403 || r.status === 404))) {
      leaked.push(`${r.status} ${p}: ${r.body.slice(0, 80).replace(/\s+/g, " ")}`);
    }
  }
  assert.deepEqual(leaked, [], `served to a friend:\n${leaked.join("\n")}`);
});

test("a friend's backend still serves the app and the friend's own snapshots", async () => {
  const own = await raw(friend.port, "GET", "/strava.json");
  assert.equal(own.status, 200);
  assert.ok(own.body.includes(FRIEND), own.body.slice(0, 120));
  for (const p of ["/favicon.svg", "/icons.svg", "/src/main.tsx", "/@vite/client", "/@react-refresh"]) {
    const r = await raw(friend.port, "GET", p);
    assert.equal(r.status, 200, `${p}: ${r.body.slice(0, 600)}\n--- vite log\n${friend.log().slice(-3000)}`);
  }
  const page = await raw(friend.port, "GET", "/", { headers: { accept: "text/html" } });
  assert.equal(page.status, 200);
  assert.ok(page.body.includes("<script>window.__TRAIL_GATED__=true</script>"), "behind the gate, the page says so before any fetch");
});

test("a snapshot nobody has written yet is a 404, not the app's index.html", async () => {
  // what fetch() sends; Vite's SPA fallback answers that with index.html
  const asFetch = { headers: { accept: "*/*" } };
  for (const [who, port, paths] of [
    ["friend", friend.port, ["/oura.json", "/coach.json", `/state.json?t=${Date.now()}`, "/cross-train.json"]],
    ["ungated", owner.port, ["/cross-train.json", "/pace-grade.json?t=1"]],
  ]) {
    for (const p of paths) {
      const r = await raw(port, "GET", p, asFetch);
      assert.equal(r.status, 404, `${who} ${p}: ${r.status} ${r.body.slice(0, 80)}`);
      assert.doesNotMatch(r.body, /<div id="root">/, `${who} ${p}`);
    }
  }
  // what is there is still served, and the race-folder routes still answer for themselves
  assert.equal((await raw(friend.port, "GET", "/strava.json", asFetch)).status, 200);
  assert.equal((await raw(owner.port, "GET", "/oura.json", asFetch)).status, 200);
  const course = await raw(friend.port, "GET", "/course.json", asFetch);
  assert.doesNotMatch(course.body, /has not been written yet|<div id="root">/, `/course.json: ${course.status} ${course.body.slice(0, 80)}`);
  // and a page navigation is still the app
  assert.equal((await raw(friend.port, "GET", "/", { headers: { accept: "text/html" } })).status, 200);
});

test("a friend's dependencies come from their own cache dir, and load", async () => {
  const cacheDir = friendCacheDir;
  const deadline = Date.now() + 45_000;
  let depUrl = null;
  while (!depUrl && Date.now() < deadline) {
    const main = await raw(friend.port, "GET", "/src/main.tsx");
    depUrl = main.body.match(/from\s+"(\/@fs[^"]*\/deps\/[^"]+)"/)?.[1] ?? null;
    if (!depUrl) await new Promise((r) => setTimeout(r, 500));
  }
  assert.ok(depUrl, "the page imports its deps from TRAIL_VITE_CACHE_DIR");
  assert.ok(depUrl.startsWith(`/@fs${cacheDir}/deps/`), depUrl);
  const dep = await raw(friend.port, "GET", depUrl);
  assert.equal(dep.status, 200, `${depUrl}: ${dep.body.slice(0, 200)}`);
});

test("the ungated app is unchanged: no gated flag, its own snapshots at /", async () => {
  const page = await raw(owner.port, "GET", "/", { headers: { accept: "text/html" } });
  assert.equal(page.status, 200);
  assert.ok(!page.body.includes("__TRAIL_GATED__"), "nothing injected when TRAIL_GATED is not 1");
  const own = await raw(owner.port, "GET", "/strava.json");
  assert.equal(own.status, 200);
  assert.ok(own.body.includes(OWNER), "the owner's backend serves the owner's snapshots");
});

test("a friend's uploads land in their root, and the server reads uploads from nowhere else", async () => {
  const up = await raw(friend.port, "POST", "/api/race-intake/upload", { body: "aid chart", headers: { "x-filename": "manual.txt" } });
  assert.equal(up.status, 200, up.body);
  const sent = JSON.parse(up.body).path;
  assert.match(sent, /^\.trail\/uploads\/[^/]+\/manual\.txt$/, "relative to their root");
  assert.ok(!up.body.includes(tmp), up.body);
  const saved = path.join(friendRoot, sent);
  assert.ok(realpathSync(saved).startsWith(path.join(friendRoot, ".trail", "uploads") + path.sep), saved);

  // A slug that cannot be valid: a request that gets PAST the uploads check
  // stops there, so the answer says which check refused it.
  const intake = (uploadPath) => raw(friend.port, "POST", "/api/race-intake", {
    body: JSON.stringify({ site_url: "https://example.invalid/", year: "2027", uploads: [{ path: uploadPath }], slug: "NOT A SLUG" }),
    headers: { "content-type": "application/json" },
  });
  const ok = await intake(sent);
  assert.equal(ok.status, 400);
  assert.doesNotMatch(ok.body, /uploads\[\]\.path/, "its own upload passes the uploads check");

  const forbidden = await intake(sharedTmpFile); // exists, in the machine-wide tmp dir
  const missing = await intake(path.join(friendRoot, ".trail", "uploads", "nope.txt"));
  for (const r of [forbidden, missing]) {
    assert.equal(r.status, 400);
    assert.match(r.body, /uploads\[\]\.path must be a file from \/api\/race-intake\/upload: .*add the file again/);
    assert.ok(!r.body.includes(friendRoot) && !r.body.includes(checkout), r.body);
    assert.doesNotMatch(r.body, /inside the project/);
  }
  const unpathed = (r) => JSON.parse(r.body).error.replace(/: .* — /, ": <p> — ");
  assert.equal(
    unpathed(forbidden),
    unpathed(missing),
    "a forbidden file and a missing one get the same answer",
  );
});

test("a resync step that does nothing is not reported done (coach, through the root's scripts symlink)", async () => {
  const r = await raw(friend.port, "POST", "/api/refresh", { body: "{}", headers: { "content-type": "application/json" } });
  assert.equal(r.status, 200);
  const events = [...r.body.matchAll(/event: (\w+)\ndata: (.*)\n/g)].map((m) => ({ event: m[1], data: JSON.parse(m[2]) }));
  const coach = events.filter((e) => e.event === "step" && e.data.id === "coach").map((e) => e.data.status);
  const logs = events.filter((e) => e.event === "log" && e.data.id === "coach").map((e) => e.data.line).join("\n");
  // Before the fix: coach.mjs, started by its symlinked path, skipped main(),
  // printed nothing, exited 0 — and the step said done.
  assert.match(logs, /computing facts from snapshots/, `coach's main() must really run:\n${r.body.slice(0, 1500)}`);
  assert.equal(coach[0], "start");
  assert.ok(["done", "error"].includes(coach[1]), coach.join(","));
});

// Verifier: on a friend's backend, GET /__OPEN-IN-EDITOR?file=/etc/hosts (and
// every spelling below) with LAUNCH_EDITOR recording — it records nothing.
test("a friend cannot make the owner's Mac open a file in an editor, however the route is spelled", async () => {
  const file = path.join(checkout, "web", "public", "strava.json");
  const routes = [
    "/__open-in-editor", "/__OPEN-IN-EDITOR", "/__Open-In-Editor", "/__open-in-editor/", "/__open-in-editor/x",
    "/__open-in-editor.x", "/__OPEN-IN-EDITOR.json", "//__open-in-editor", "/./__open-in-editor", "/x/../__open-in-editor",
    "/__open-in-editor%2e", "/__open-in-editor%2F", "/%5F%5Fopen-in-editor", "/__open%2Din%2Deditor", "/%5f%5fOPEN-in-editor",
    "http://x/__open-in-editor", "HTTP://X/__OPEN-IN-EDITOR", "http://x/__open-in-editor.x", "http://u@x:1/__Open-In-Editor/",
    "http://x/%5F%5Fopen-in-editor", "/__open-in-editor;x", "/@fs/__open-in-editor",
  ];
  for (const route of routes) {
    for (const method of ["GET", "POST"]) {
      for (const target of [file, `${file}:1:1`, encodeURIComponent(file)]) {
        await raw(friend.port, method, `${route}?file=${target}`);
      }
    }
  }
  // the owner's backend keeps the route — which also proves the recorder records
  await raw(owner.port, "GET", `/__OPEN-IN-EDITOR.x?file=${file}`);
  const read = (p) => fs.readFile(p, "utf8").catch(() => "");
  const deadline = Date.now() + 10_000;
  while (!(await read(ownerEditor.log)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.match(await read(ownerEditor.log), /strava\.json/, "the owner's editor route works as before");
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(await read(friendEditor.log), "", "no friend request launched the editor");
});

const exists = (p) => fs.access(p).then(() => true, () => false);
const uploadAs = async (name, body) => {
  const r = await raw(friend.port, "POST", "/api/race-intake/upload", { body, headers: { "x-filename": name } });
  return { status: r.status, ...JSON.parse(r.body) };
};
const postJson = (route, body) => raw(friend.port, "POST", route, { body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const gone = async (p) => {
  const deadline = Date.now() + 10_000;
  while (await exists(p) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  return !(await exists(p));
};

// Verifier: upload as a friend, run the intake (or add a tune-up) with it,
// then look in <root>/.trail/uploads — it is gone, whether the run worked or not.
test("a friend's upload is deleted once the request that used it is over, and old ones are swept at startup", async () => {
  assert.equal(await exists(oldUpload), false, "the two-hour-old upload went at startup");

  const manual = await uploadAs("manual.txt", "aid chart");
  const other = await uploadAs("other.txt", "not used by the run");
  const manualDir = path.join(friendRoot, path.dirname(manual.path));
  const intake = await postJson("/api/race-intake", { site_url: "http://127.0.0.1:1/", year: "2027", uploads: [{ path: manual.path }] });
  assert.equal(intake.status, 200, intake.body);
  assert.match(intake.body, /event: done/);
  assert.ok(await gone(manualDir), "used upload removed");
  assert.ok(await exists(path.join(friendRoot, other.path)), "an unused one stays");

  // a create that fails (no such parent) still used its upload
  const gpx = await uploadAs("course.gpx", "<gpx></gpx>");
  const made = await postJson("/api/races", { name: "Tune", date: "2027-05-01", distance_mi: 10, gain_ft: 100, parent_slug: "no-such-race", gpx: { path: gpx.path } });
  assert.ok(made.status >= 400, made.body);
  assert.ok(await gone(path.join(friendRoot, path.dirname(gpx.path))), "removed after a failed create");
});

// Verifier: fill a friend's .trail/uploads to 256 MB, then upload — 413.
test("a friend's uploads are capped in total", async () => {
  const big = path.join(friendRoot, ".trail", "uploads", "trail-train-intake-upload-big");
  await fs.rm(path.dirname(big), { recursive: true, force: true }); // only what is planted here counts
  await fs.mkdir(big, { recursive: true });
  await fs.writeFile(path.join(big, "big.pdf"), "");
  await fs.truncate(path.join(big, "big.pdf"), 256 * 1024 * 1024 - 4); // sparse
  try {
    const over = await uploadAs("more.txt", "12345678");
    assert.equal(over.status, 413);
    assert.match(over.error, /uploads are full \(256 MB/);
    assert.equal((await uploadAs("fits.txt", "1234")).status, 200);
  } finally {
    await fs.rm(big, { recursive: true, force: true });
  }
});

// Verifier: put a 1 GB (sparse) file in a friend's root, then add a tune-up
// with a GPX — 507, and no race folder.
test("a friend whose root is over its quota can add nothing more, and is told whom to ask", async () => {
  const parent = path.join(friendRoot, "races", "quota-parent-2027");
  const made = (slug) => path.join(friendRoot, "races", slug);
  const full = path.join(friendRoot, ".trail", "zz-quota");
  await fs.mkdir(parent, { recursive: true });
  await fs.writeFile(path.join(parent, "race.json"), JSON.stringify({
    schema_version: 1, slug: "quota-parent-2027", status: "draft", name: "Quota Parent", short: "QP",
    date: "2027-08-13", timezone: "America/Denver", distance_mi: 100, gain_ft: 10000,
    aid_stations: [{ name: "Finish", total_mi: 100, cutoff_h: 30 }],
  }));
  const tuneUp = (name, gpx) => postJson("/api/races", { name, date: "2027-05-01", distance_mi: 10, gain_ft: 100, parent_slug: "quota-parent-2027", gpx: { path: gpx.path } });
  try {
    // under quota it works
    const first = await uploadAs("course.gpx", "<gpx></gpx>");
    assert.equal(first.status, 200);
    const under = await tuneUp("Quota Under", first);
    assert.equal(under.status, 201, under.body);

    const waiting = await uploadAs("course.gpx", "<gpx></gpx>");
    await fs.mkdir(full, { recursive: true });
    await fs.writeFile(path.join(full, "big.bin"), "");
    await fs.truncate(path.join(full, "big.bin"), 1024 * 1024 * 1024); // sparse

    const refused = [
      ["upload", await raw(friend.port, "POST", "/api/race-intake/upload", { body: "aid chart", headers: { "x-filename": "more.txt" } })],
      ["quick create", await tuneUp("Quota Over", waiting)],
      ["resync", await postJson("/api/refresh", {})],
      ["intake", await postJson("/api/race-intake", { site_url: "http://127.0.0.1:1/", year: "2027" })],
      ["build", await postJson("/api/race-intake/build", { slug: "quota-parent-2027" })],
      ["plan", await postJson("/api/race-intake/plan", { slug: "quota-parent-2027" })],
      ["refresh", await postJson("/api/race-intake/refresh", { slug: "quota-parent-2027" })],
      ["crew export", await postJson("/api/races/quota-parent-2027/crew-export", {})],
    ];
    for (const [what, r] of refused) {
      assert.equal(r.status, 507, `${what}: ${r.status} ${r.body.slice(0, 200)}`);
      assert.match(JSON.parse(r.body).error, /^Your Trail Train storage is full \(1\.0 GB of 1\.0 GB used\) — ask the owner of this trail-train/, what);
    }
    assert.equal(await exists(made("quota-over-2027")), false, "no folder for the refused tune-up");
    assert.ok(await exists(path.join(friendRoot, waiting.path)), "the upload is kept for another try");

    // once there is room
    await fs.rm(full, { recursive: true, force: true });
    assert.equal((await tuneUp("Quota Over", waiting)).status, 201, "room again, the same upload works");
  } finally {
    for (const p of [full, parent, made("quota-under-2027"), made("quota-over-2027")]) await fs.rm(p, { recursive: true, force: true });
  }
});

// Verifier: on a friend's backend, GET /@fs/etc/hosts — Vite's 403 page lists
// its allowlist; no absolute path of the owner's may be in it.
test("what a friend is told never names the owner's paths", async () => {
  for (const p of ["/@fs/etc/hosts", `/api/races/nope/refresh`]) {
    const r = await raw(friend.port, "GET", p);
    assert.ok(!r.body.includes(tmp), `${p}: ${r.body.slice(0, 900)}`);
  }
  const echoed = await postJson("/API/race-intake", { site_url: "https://example.invalid/", year: "2027", uploads: [{ path: `${checkout}/x.pdf` }] });
  assert.equal(echoed.status, 400);
  assert.ok(!echoed.body.includes(tmp) && echoed.body.includes("(app)/x.pdf"), echoed.body);
});

// Verifier: plant <friend root>/.trail/vite-cache/zz-link.json -> the owner's
// web/public/strava.json, GET /@fs<that path> — 404, not the owner's file.
test("a symlink in a folder a friend may read is judged by where it really leads", async () => {
  const ownerFile = path.join(checkout, "web", "public", "strava.json");
  await fs.mkdir(friendCacheDir, { recursive: true });
  const inCache = path.join(friendCacheDir, "zz-link.json");
  const inCacheDir = path.join(friendCacheDir, "zz-dir");
  const inPublic = path.join(friendRoot, "web", "public", "zz-link.json");
  const ownPublic = path.join(friendRoot, "web", "public", "zz-own.json");
  await fs.symlink(ownerFile, inCache);
  await fs.symlink(path.join(checkout, "web", "public"), inCacheDir);
  await fs.symlink(ownerFile, inPublic);
  await fs.writeFile(ownPublic, JSON.stringify({ [FRIEND]: "own" }));
  try {
    // The public dir is watched: once the friend's own new file serves, the
    // link beside it is known to Vite too.
    const deadline = Date.now() + 15_000;
    while (!(await raw(friend.port, "GET", "/zz-own.json")).body.includes(FRIEND)) { // (an unknown path gets the app's page, 200)
      assert.ok(Date.now() < deadline, "the friend's own new public file never served");
      await new Promise((r) => setTimeout(r, 200));
    }
    const leaked = [];
    for (const p of [
      `/@fs${inCache}`, `/@fs${inCache}?raw`, `/@fs${inCache}?import`, `/@fs${inCacheDir}/strava.json`, `/@fs${inCacheDir}/oura.json?raw`,
      "/zz-link.json", "/zz-link.json?raw",
    ]) {
      const r = await raw(friend.port, "GET", p);
      if (r.body.includes(OWNER) || ![403, 404].includes(r.status)) leaked.push(`${r.status} ${p}: ${r.body.slice(0, 80)}`);
    }
    assert.deepEqual(leaked, [], `served to a friend:\n${leaked.join("\n")}`);
    // what really is theirs still serves
    assert.ok((await raw(friend.port, "GET", "/zz-own.json")).body.includes(FRIEND));
  } finally {
    for (const p of [inCache, inCacheDir, inPublic, ownPublic]) await fs.rm(p, { force: true });
  }
});

/** The HMR frames a backend sends one connected page, as strings. */
async function hmrFrames(port) {
  const client = await raw(port, "GET", "/@vite/client");
  const token = client.body.match(/const wsToken = "([^"]+)"/)?.[1];
  assert.ok(token, "the HMR token is in /@vite/client");
  const frames = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`, "vite-hmr");
  ws.addEventListener("message", (e) => frames.push(String(e.data)));
  await new Promise((resolve, reject) => { ws.addEventListener("open", resolve); ws.addEventListener("error", reject); });
  return { frames, close: () => ws.close() };
}

// Verifier: with a friend's page open, write <checkout>/web/public/x.html —
// the friend's HMR socket gets no frame naming it (the owner's still does).
test("the owner's files changing under web/ are never announced to a friend's page", async () => {
  const [friendHmr, ownerHmr] = await Promise.all([hmrFrames(friend.port), hmrFrames(owner.port)]);
  const files = [path.join(checkout, "web", "public", "owner-private-notes.html"), path.join(checkout, "web", "owner-notes.html")];
  try {
    for (const f of files) await fs.writeFile(f, `<p>${OWNER}</p>`);
    // The owner's own backend announces both: the changes did happen.
    const deadline = Date.now() + 15_000;
    while (!["owner-private-notes", "owner-notes.html"].every((n) => ownerHmr.frames.some((f) => f.includes(n)))) {
      assert.ok(Date.now() < deadline, `the owner's backend never announced the change: ${ownerHmr.frames.join(" | ")}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 1000)); // the friend's watcher has had as long
    assert.ok(friendHmr.frames.some((f) => f.includes('"connected"')), `the friend's socket is live: ${friendHmr.frames.join(" | ")}`);
    const told = friendHmr.frames.filter((f) => /owner-private-notes|owner-notes|full-reload/.test(f));
    assert.deepEqual(told, [], "frames to the friend naming the owner's files");
  } finally {
    friendHmr.close();
    ownerHmr.close();
    for (const f of files) await fs.rm(f, { force: true });
  }
});
