// Connecting Strava, Oura and Google Calendar through the gate (connect.mjs),
// over real HTTP against a whole gate. The providers' token endpoints are a
// stubbed fetch; the owner's home is a temp directory; nothing here touches
// the network or the real ~/.config. The files the gate writes are then read
// back by the scripts' own loaders, and the two scripts that cannot be
// imported (they run on import) are run as child processes with fetch
// stubbed, the way the app's resync runs them.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import crypto from 'node:crypto'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { CONNECT_TTL_MS } from './connect.mjs'
import { startGate, stubFetch } from './harness.mjs'
import { CHECKOUT, FRIEND, OWNER, TAILNET, tmpDir } from './testkit.mjs'

const run = promisify(execFile)

const NAV = { 'sec-fetch-mode': 'navigate', accept: 'text/html' }
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/calendar.readonly'
const TOKEN_URLS = {
  strava: 'https://www.strava.com/oauth/token',
  oura: 'https://api.ouraring.com/oauth/token',
  google: 'https://oauth2.googleapis.com/token',
}
const APPS = {
  strava: { clientId: 'strava-app-id', clientSecret: 'strava-app-secret' },
  oura: { clientId: 'oura-app-id', clientSecret: 'oura-app-secret' },
  google: { clientId: 'google-app-id.apps.googleusercontent.com', clientSecret: 'google-app-secret' },
}
const OWNER_FILES = {
  strava: ['.config', 'strava-mcp', 'config.json'],
  oura: ['.config', 'oura', 'config.json'],
  google: ['.config', 'google', 'config.json'],
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** What each token endpoint answers a good code with. */
const GRANTS = {
  strava: { token_type: 'Bearer', access_token: 'strava-access-1', refresh_token: 'strava-refresh-1', expires_at: 1900000000, expires_in: 21600, athlete: { id: 7 } },
  oura: { token_type: 'bearer', access_token: 'oura-access-1', refresh_token: 'oura-refresh-1', expires_in: 86400, scope: 'daily heartrate tag personal' },
  google: { token_type: 'Bearer', access_token: 'google-access-1', refresh_token: 'google-refresh-1', expires_in: 3599, scope: GOOGLE_SCOPE },
}
const providers = (overrides = {}) => stubFetch({
  [TOKEN_URLS.strava]: json(GRANTS.strava),
  [TOKEN_URLS.oura]: json(GRANTS.oura),
  [TOKEN_URLS.google]: json(GRANTS.google),
  ...overrides,
})

const readJson = (...p) => JSON.parse(fs.readFileSync(path.join(...p), 'utf8'))
const mode = (p) => fs.statSync(p).mode & 0o777

/** The owner's app credentials, where the scripts keep them. */
function ownerApps(g, which = ['strava', 'oura', 'google'], extra = {}) {
  for (const svc of which) {
    const file = path.join(g.ownerHome, ...OWNER_FILES[svc])
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ ...APPS[svc], ...extra[svc] }, null, 2))
  }
}

async function gateWithApps(t, opts = {}) {
  const net = opts.net ?? providers()
  const g = await startGate(t, { fetch: net.fetch, env: opts.env })
  if (opts.apps !== false) ownerApps(g)
  return { g, net }
}

async function friendOf(g) {
  const { session } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const { id } = readJson(g.home, 'users.json')['friend-sub']
  return { session, id, secrets: path.join(g.home, 'users', id, 'secrets') }
}

/** Press Connect: the gate's redirect to the provider, parsed. */
async function begin(g, session, svc, headers = {}) {
  const r = await g.call({ path: `/__gate/connect/${svc}`, headers: { ...NAV, 'sec-fetch-site': 'same-origin', cookie: `tt_session=${session}`, ...headers } })
  assert.equal(r.status, 302, r.text)
  return new URL(r.headers.location)
}

/** The provider sending the browser back. */
function land(g, session, svc, params, headers = {}) {
  return g.call({ path: `/__gate/connect/${svc}/callback?${new URLSearchParams(params)}`, headers: { ...NAV, 'sec-fetch-site': 'cross-site', cookie: `tt_session=${session}`, ...headers } })
}

/** The whole round trip, with the person approving everything. */
async function connect(g, session, svc, extra = {}) {
  const auth = await begin(g, session, svc)
  const params = { code: `${svc}-code`, state: auth.searchParams.get('state'), ...(svc === 'strava' ? { scope: 'read,activity:read_all' } : {}), ...extra }
  return { auth, res: await land(g, session, svc, params) }
}

const connected = (svc) => `/?connected=${svc}#/settings/connections/${svc}`
const failed = (svc, reason) => `/?connect_error=${svc}&reason=${reason}#/settings/connections/${svc}`

async function withSecretsHome(dir, fn) {
  const before = process.env.TRAIL_SECRETS_HOME
  process.env.TRAIL_SECRETS_HOME = dir
  try { return await fn() } finally {
    if (before === undefined) delete process.env.TRAIL_SECRETS_HOME
    else process.env.TRAIL_SECRETS_HOME = before
  }
}

test('Connect sends the browser to each provider with its own scopes, a fresh state, and the callback the owner registered with it', async (t) => {
  const { g } = await gateWithApps(t)
  const { session } = await g.signIn()

  const strava = await begin(g, session, 'strava')
  assert.equal(strava.origin + strava.pathname, 'https://www.strava.com/oauth/authorize')
  assert.deepEqual(Object.fromEntries(strava.searchParams), {
    client_id: 'strava-app-id',
    redirect_uri: `${g.local}/__gate/connect/strava/callback`,
    response_type: 'code',
    scope: 'read,activity:read_all',
    state: strava.searchParams.get('state'),
    approval_prompt: 'force',
  })
  assert.match(strava.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/)

  const oura = await begin(g, session, 'oura')
  assert.equal(oura.origin + oura.pathname, 'https://cloud.ouraring.com/oauth/authorize')
  assert.deepEqual(Object.fromEntries(oura.searchParams), {
    client_id: 'oura-app-id',
    // The tailnet one, whichever origin Connect was pressed on: Oura (like
    // Google) only sends people back to a registered URI.
    redirect_uri: `${TAILNET}/__gate/connect/oura/callback`,
    response_type: 'code',
    scope: 'daily heartrate tag personal',
    state: oura.searchParams.get('state'),
  })

  const google = await begin(g, session, 'google')
  assert.equal(google.origin + google.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  const gp = Object.fromEntries(google.searchParams)
  assert.equal(gp.scope, GOOGLE_SCOPE, 'calendar.readonly and nothing else')
  assert.equal(gp.access_type, 'offline')
  assert.equal(gp.prompt, 'consent')
  assert.equal(gp.code_challenge_method, 'S256')
  assert.match(gp.code_challenge, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(gp.redirect_uri, `${TAILNET}/__gate/connect/google/callback`)

  for (const u of [strava, oura, google]) assert.ok(!u.href.includes('secret'), 'no client secret ever goes to the browser')
  assert.notEqual(strava.searchParams.get('state'), oura.searchParams.get('state'))
  assert.notEqual((await begin(g, session, 'strava')).searchParams.get('state'), strava.searchParams.get('state'), 'a new state per press')

  // Strava takes a localhost callback unregistered, so the owner at the Mac
  // stays on localhost for it (above); from the tailnet, everything is the
  // tailnet's.
  for (const svc of ['strava', 'oura', 'google']) {
    const viaTailnet = await begin(g, session, svc, { host: new URL(TAILNET).host })
    assert.equal(viaTailnet.searchParams.get('redirect_uri'), `${TAILNET}/__gate/connect/${svc}/callback`, svc)
  }
})

test('a friend connects all three: tokens land in their own secrets home, 600, in the scripts\' shapes', async (t) => {
  const { g, net } = await gateWithApps(t)
  const ownerStravaBefore = fs.readFileSync(path.join(g.ownerHome, ...OWNER_FILES.strava), 'utf8')
  const f = await friendOf(g)

  const s = await connect(g, f.session, 'strava')
  assert.equal(s.res.status, 303)
  assert.equal(s.res.headers.location, connected('strava'))
  const o = await connect(g, f.session, 'oura')
  assert.equal(o.res.headers.location, connected('oura'))
  const gg = await connect(g, f.session, 'google')
  assert.equal(gg.res.headers.location, connected('google'))

  // What the gate sent each token endpoint.
  assert.deepEqual(net.calls.map((c) => c.url), [TOKEN_URLS.strava, TOKEN_URLS.oura, TOKEN_URLS.google])
  for (const [i, svc] of ['strava', 'oura', 'google'].entries()) {
    const body = Object.fromEntries(net.calls[i].body)
    assert.equal(net.calls[i].method, 'POST')
    assert.equal(body.grant_type, 'authorization_code')
    assert.equal(body.code, `${svc}-code`)
    assert.equal(body.client_id, APPS[svc].clientId)
    assert.equal(body.client_secret, APPS[svc].clientSecret)
    assert.equal(body.redirect_uri, `${svc === 'strava' ? g.local : TAILNET}/__gate/connect/${svc}/callback`, 'the same redirect_uri as the authorize step')
  }
  const verifier = net.calls[2].body.get('code_verifier')
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), gg.auth.searchParams.get('code_challenge'), 'PKCE: the verifier matches the challenge')
  assert.equal(net.calls[0].body.get('code_verifier'), null)

  const now = Math.floor(g.clock() / 1000)
  const stravaFile = path.join(f.secrets, '.config', 'strava-mcp', 'config.json')
  assert.deepEqual(readJson(stravaFile), { ...APPS.strava, accessToken: 'strava-access-1', refreshToken: 'strava-refresh-1', expiresAt: 1900000000 })
  const ouraFile = path.join(f.secrets, '.config', 'oura', 'config.json')
  assert.deepEqual(readJson(ouraFile), { ...APPS.oura, accessToken: 'oura-access-1', refreshToken: 'oura-refresh-1', expiresAt: now + 86400, scope: 'daily heartrate tag personal' })
  const googleTokens = path.join(f.secrets, '.config', 'google', 'tokens.json')
  assert.deepEqual(readJson(googleTokens), { accessToken: 'google-access-1', refreshToken: 'google-refresh-1', expiresAt: now + 3599, scope: GOOGLE_SCOPE })
  const googleCreds = path.join(f.secrets, '.config', 'google', 'config.json')
  assert.deepEqual(readJson(googleCreds), APPS.google)
  for (const file of [stravaFile, ouraFile, googleTokens, googleCreds]) {
    assert.equal(mode(file), 0o600, file)
    assert.equal(mode(path.dirname(file)), 0o700, path.dirname(file))
  }
  assert.equal(mode(path.join(f.secrets, '.config')), 0o700)

  assert.equal(fs.readFileSync(path.join(g.ownerHome, ...OWNER_FILES.strava), 'utf8'), ownerStravaBefore, 'the owner\'s files are not touched')
  assert.equal(fs.existsSync(path.join(g.ownerHome, '.config', 'google', 'tokens.json')), false)
  assert.ok(g.logs.includes(`[gate] strava connected for ${f.id}`), g.logs.join('\n'))
  assert.ok(!g.logs.join('\n').includes('access-1') && !g.logs.join('\n').includes('refresh-1'), 'no token in a log line')
  assert.equal(g.connector._pending.size, 0, 'every flow used up')

  // The scripts' own loaders read what was written.
  await withSecretsHome(f.secrets, async () => {
    const strava = await import('../scripts/strava-auth.mjs')
    assert.equal(strava.configPath(), stravaFile)
    const cfg = await strava.loadConfig()
    assert.equal(await strava.ensureToken(cfg), 'strava-access-1', 'a fresh token is used as is')
    // ...and the refresh path finds the app credentials beside the token.
    const realFetch = globalThis.fetch
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), body: Object.fromEntries(new URLSearchParams(init.body)) })
      return json({ access_token: 'strava-access-2', refresh_token: 'strava-refresh-2', expires_at: 1900003600 })
    }
    try {
      assert.equal(await strava.ensureToken({ ...cfg, expiresAt: 0 }), 'strava-access-2')
    } finally { globalThis.fetch = realFetch }
    assert.deepEqual(seen[0].body, { client_id: 'strava-app-id', client_secret: 'strava-app-secret', grant_type: 'refresh_token', refresh_token: 'strava-refresh-1' })

    const google = await import('../scripts/google-keys.mjs')
    const creds = google.readCredentials()
    assert.equal(creds.source, googleCreds, 'from the file the gate wrote, not an environment variable')
    assert.equal(creds.clientId, APPS.google.clientId)
    assert.equal(creds.clientSecret, APPS.google.clientSecret)
    assert.deepEqual(await google.loadTokens(), readJson(googleTokens))
  })
})

// The fetch the scripts make, stubbed from a preload: every call is logged
// for the test, token endpoints hand back a refreshed token, and every data
// endpoint answers "nothing new" in both Oura's and Google's list shapes.
const FETCH_PRELOAD = `
import fs from 'node:fs'
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  const auth = new Headers(init.headers ?? {}).get('authorization')
  fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ url: u, auth, body: init.body ? String(init.body) : null }) + '\\n')
  const token = /oauth2\\.googleapis\\.com\\/token|api\\.ouraring\\.com\\/oauth\\/token/.test(u)
  return new Response(JSON.stringify(token ? { access_token: 'refreshed-access', expires_in: 3600 } : { data: [], items: [] }),
    { status: 200, headers: { 'content-type': 'application/json' } })
}
`

test('`node scripts/sync-oura.mjs` and `sync-google-cal.mjs` run on a friend\'s connected files, refresh included', async (t) => {
  const { g } = await gateWithApps(t)
  const f = await friendOf(g)
  assert.equal((await connect(g, f.session, 'oura')).res.headers.location, connected('oura'))
  assert.equal((await connect(g, f.session, 'google')).res.headers.location, connected('google'))

  const work = await tmpDir(t, 'tt-connect-run-')
  const preload = path.join(work, 'stub-fetch.mjs')
  fs.writeFileSync(preload, FETCH_PRELOAD)
  const root = path.join(work, 'root')
  fs.mkdirSync(path.join(root, 'web', 'public'), { recursive: true })

  async function sync(script) {
    const log = path.join(work, `${script}.${Date.now()}.log`)
    fs.writeFileSync(log, '')
    // Only what a backend would pass; no GOOGLE_CAL_API_* from the
    // developer's shell, and HOME pointed away from the real one.
    const env = { PATH: process.env.PATH, HOME: work, TRAIL_SECRETS_HOME: f.secrets, TRAIL_PROJECT_ROOT: root, STUB_LOG: log }
    await run(process.execPath, ['--import', pathToFileURL(preload).href, path.join(CHECKOUT, 'scripts', script)], { cwd: work, env })
    return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  }

  let calls = await sync('sync-oura.mjs')
  assert.ok(calls.length >= 4, `oura data was fetched (${calls.length} calls)`)
  assert.ok(calls.every((c) => c.auth === 'Bearer oura-access-1'), 'with the connected access token, no refresh needed')
  assert.ok(fs.existsSync(path.join(root, 'web', 'public', 'oura.json')))

  calls = await sync('sync-google-cal.mjs')
  assert.ok(calls.length >= 2)
  assert.ok(calls.every((c) => c.auth === 'Bearer google-access-1'))
  assert.ok(fs.existsSync(path.join(root, 'web', 'public', 'google-cal.json')))

  // An expired access token: each script refreshes with the app credentials
  // the gate copied in, then carries on.
  const ouraFile = path.join(f.secrets, '.config', 'oura', 'config.json')
  fs.writeFileSync(ouraFile, JSON.stringify({ ...readJson(ouraFile), expiresAt: 0 }))
  calls = await sync('sync-oura.mjs')
  assert.equal(calls[0].url, TOKEN_URLS.oura)
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].body)), { grant_type: 'refresh_token', refresh_token: 'oura-refresh-1', client_id: 'oura-app-id', client_secret: 'oura-app-secret' })
  assert.ok(calls.slice(1).every((c) => c.auth === 'Bearer refreshed-access'))

  const googleTokens = path.join(f.secrets, '.config', 'google', 'tokens.json')
  fs.writeFileSync(googleTokens, JSON.stringify({ ...readJson(googleTokens), expiresAt: 0 }))
  calls = await sync('sync-google-cal.mjs')
  assert.equal(calls[0].url, TOKEN_URLS.google)
  assert.deepEqual(Object.fromEntries(new URLSearchParams(calls[0].body)), { grant_type: 'refresh_token', refresh_token: 'google-refresh-1', client_id: APPS.google.clientId, client_secret: 'google-app-secret' })
  assert.equal(readJson(googleTokens).refreshToken, 'google-refresh-1', 'the refresh token survives a refresh that did not send a new one')
})

test('the owner connects into the machine\'s own files, merged: every field already there survives', async (t) => {
  const { g } = await gateWithApps(t)
  ownerApps(g, ['strava', 'oura'], {
    strava: { accessToken: 'old', refreshToken: 'old-refresh', expiresAt: 1, athleteId: 42, mcp: { keep: true } },
    oura: { redirectUri: 'http://localhost:5174/oura-callback', accessToken: 'old', scope: 'daily' },
  })
  const stravaFile = path.join(g.ownerHome, ...OWNER_FILES.strava)
  fs.chmodSync(stravaFile, 0o644)
  const googleCreds = path.join(g.ownerHome, ...OWNER_FILES.google)
  const googleCredsBefore = fs.readFileSync(googleCreds, 'utf8')
  const googleTokens = path.join(g.ownerHome, '.config', 'google', 'tokens.json')
  fs.writeFileSync(googleTokens, JSON.stringify({ accessToken: 'old', refreshToken: 'old', note: 'mine' }))
  // Dotfiles kept elsewhere and linked in: the link stays a link.
  const kept = path.join(g.ownerHome, 'dotfiles', 'oura.json')
  fs.mkdirSync(path.dirname(kept))
  fs.renameSync(path.join(g.ownerHome, ...OWNER_FILES.oura), kept)
  fs.symlinkSync(kept, path.join(g.ownerHome, ...OWNER_FILES.oura))

  const { session } = await g.signIn()
  for (const svc of ['strava', 'oura', 'google']) assert.equal((await connect(g, session, svc)).res.headers.location, connected(svc))

  const now = Math.floor(g.clock() / 1000)
  assert.deepEqual(readJson(stravaFile), { ...APPS.strava, accessToken: 'strava-access-1', refreshToken: 'strava-refresh-1', expiresAt: 1900000000, athleteId: 42, mcp: { keep: true } })
  assert.equal(mode(stravaFile), 0o600, 'tightened to 600 on the way')
  assert.ok(fs.lstatSync(path.join(g.ownerHome, ...OWNER_FILES.oura)).isSymbolicLink())
  assert.deepEqual(readJson(kept), { ...APPS.oura, redirectUri: 'http://localhost:5174/oura-callback', accessToken: 'oura-access-1', refreshToken: 'oura-refresh-1', expiresAt: now + 86400, scope: 'daily heartrate tag personal' })
  assert.deepEqual(readJson(googleTokens), { accessToken: 'google-access-1', refreshToken: 'google-refresh-1', expiresAt: now + 3599, scope: GOOGLE_SCOPE, note: 'mine' })
  assert.equal(fs.readFileSync(googleCreds, 'utf8'), googleCredsBefore, 'the owner\'s Google credentials file is left alone')
  assert.equal(fs.existsSync(path.join(g.home, 'users')), false, 'no per-person secrets for the owner')
  assert.ok(g.logs.includes('[gate] google connected for owner'))
})

test('the owner\'s Google credentials may come from the environment, as google-keys.mjs allows', async (t) => {
  const { g, net } = await gateWithApps(t, { apps: false, env: { GOOGLE_CAL_API_CLIENT_ID: 'env-id', GOOGLE_CAL_API_CLIENT_SECRET: 'env-secret' } })
  const { session } = await g.signIn()
  const { auth, res } = await connect(g, session, 'google')
  assert.equal(auth.searchParams.get('client_id'), 'env-id')
  assert.equal(res.headers.location, connected('google'))
  assert.equal(net.calls[0].body.get('client_secret'), 'env-secret')
  assert.equal(fs.existsSync(path.join(g.ownerHome, ...OWNER_FILES.google)), false, 'no credentials file is made up for the owner')
  assert.equal(readJson(g.ownerHome, '.config', 'google', 'tokens.json').refreshToken, 'google-refresh-1')
})

test('an owner token file that is not JSON is left alone rather than overwritten', async (t) => {
  const { g } = await gateWithApps(t)
  const tokens = path.join(g.ownerHome, '.config', 'google', 'tokens.json')
  fs.writeFileSync(tokens, '{ half a file')
  const { session } = await g.signIn()
  assert.equal((await connect(g, session, 'google')).res.headers.location, failed('google', 'save_failed'))
  assert.equal(fs.readFileSync(tokens, 'utf8'), '{ half a file')
  assert.ok(g.logs.some((l) => /google connect for owner failed: .*tokens\.json is not readable JSON/.test(l)), g.logs.join('\n'))
})

test('state: no flow, a wrong state, a replay, an expired flow, another session\'s or another person\'s — none is exchanged', async (t) => {
  const { g, net } = await gateWithApps(t)
  const f = await friendOf(g)
  const stravaFile = path.join(f.secrets, '.config', 'strava-mcp', 'config.json')
  const scope = 'read,activity:read_all'

  let r = await land(g, f.session, 'strava', { code: 'c', state: 'never-issued', scope })
  assert.equal(r.status, 303)
  assert.equal(r.headers.location, failed('strava', 'expired'), 'no flow was started')

  let auth = await begin(g, f.session, 'strava')
  r = await land(g, f.session, 'strava', { code: 'c', state: auth.searchParams.get('state').replace(/^./, (c) => (c === 'A' ? 'B' : 'A')), scope })
  assert.equal(r.headers.location, failed('strava', 'expired'), 'a state one character off')
  r = await land(g, f.session, 'strava', { code: 'c', state: auth.searchParams.get('state'), scope })
  assert.equal(r.headers.location, failed('strava', 'expired'), 'the wrong guess spent the flow: single use')
  assert.equal(net.calls.length, 0)

  const ok = await connect(g, f.session, 'strava')
  assert.equal(ok.res.headers.location, connected('strava'))
  r = await land(g, f.session, 'strava', { code: 'strava-code', state: ok.auth.searchParams.get('state'), scope })
  assert.equal(r.headers.location, failed('strava', 'expired'), 'a replayed callback')
  assert.equal(net.calls.length, 1, 'exchanged once')

  fs.rmSync(stravaFile)
  auth = await begin(g, f.session, 'strava')
  g.tick(CONNECT_TTL_MS + 1)
  r = await land(g, f.session, 'strava', { code: 'c', state: auth.searchParams.get('state'), scope })
  assert.equal(r.headers.location, failed('strava', 'expired'), 'ten minutes is the limit')

  // The same person on another device cannot finish a flow this one started,
  // and neither can somebody else.
  const { session: phone } = await g.signIn({ email: FRIEND, sub: 'friend-sub' })
  const { session: owner } = await g.signIn({ email: OWNER, sub: 'owner-sub' })
  auth = await begin(g, f.session, 'strava')
  const state = auth.searchParams.get('state')
  r = await land(g, phone, 'strava', { code: 'c', state, scope })
  assert.equal(r.headers.location, failed('strava', 'expired'))
  r = await land(g, owner, 'strava', { code: 'c', state, scope })
  assert.equal(r.headers.location, failed('strava', 'expired'))
  // A flow for one service cannot be finished on another's callback.
  r = await land(g, f.session, 'oura', { code: 'c', state })
  assert.equal(r.headers.location, failed('oura', 'expired'))
  assert.equal(net.calls.length, 1, 'still only the one good exchange')
  assert.equal(fs.existsSync(stravaFile), false)
  assert.equal(readJson(g.ownerHome, ...OWNER_FILES.strava).accessToken, undefined, 'nothing landed with the owner either')

  // ...while the device that started it still can.
  r = await land(g, f.session, 'strava', { code: 'strava-code', state, scope })
  assert.equal(r.headers.location, connected('strava'))
})

test('the provider says no: Cancel on the consent page, a provider error, a missing code', async (t) => {
  const { g, net } = await gateWithApps(t)
  const f = await friendOf(g)
  let auth = await begin(g, f.session, 'google')
  let r = await land(g, f.session, 'google', { error: 'access_denied', state: auth.searchParams.get('state') })
  assert.equal(r.status, 303)
  assert.equal(r.headers.location, failed('google', 'denied'))
  assert.equal(g.connector._pending.size, 0, 'the flow is over')

  auth = await begin(g, f.session, 'oura')
  r = await land(g, f.session, 'oura', { error: 'server_error', state: auth.searchParams.get('state') })
  assert.equal(r.headers.location, failed('oura', 'provider_error'))
  assert.ok(g.logs.some((l) => l.includes('the provider said "server_error"')))

  auth = await begin(g, f.session, 'oura')
  r = await land(g, f.session, 'oura', { state: auth.searchParams.get('state') })
  assert.equal(r.headers.location, failed('oura', 'provider_error'))
  assert.equal(net.calls.length, 0)
  assert.equal(fs.existsSync(path.join(f.secrets, '.config')), false, 'nothing written')
})

test('the exchange fails, or grants too little: nothing is written and the reason comes back', async (t) => {
  const cases = [
    ['strava', json({ message: 'Bad Request', errors: [{ code: 'invalid' }] }, 400), {}, 'exchange_failed', /answered 400 .*Bad Request/],
    ['oura', () => { throw new TypeError('fetch failed') }, {}, 'exchange_failed', /unreachable \(fetch failed\)/],
    ['oura', new Response('<html>oops</html>', { status: 200 }), {}, 'exchange_failed', /not JSON/],
    ['google', json({ ...GRANTS.google, access_token: '' }), {}, 'exchange_failed', /no access token/],
    ['google', json({ ...GRANTS.google, refresh_token: undefined }), {}, 'no_refresh_token', /no refresh token/],
    ['google', json({ ...GRANTS.google, scope: 'openid email' }), {}, 'scope', /granted only "openid email"/],
    ['oura', json({ ...GRANTS.oura, scope: 'personal' }), {}, 'scope', /granted only "personal"/],
    ['strava', json(GRANTS.strava), { scope: 'read' }, 'scope', /granted only "read"/],
  ]
  for (const [svc, answer, extra, reason, logged] of cases) {
    const net = providers({ [TOKEN_URLS[svc]]: answer })
    const { g } = await gateWithApps(t, { net })
    const f = await friendOf(g)
    const { res } = await connect(g, f.session, svc, extra)
    assert.equal(res.headers.location, failed(svc, reason), `${svc} → ${reason}`)
    assert.ok(g.logs.some((l) => l.startsWith(`[gate] ${svc} connect for ${f.id} failed:`) && logged.test(l)), g.logs.join('\n'))
    assert.equal(fs.existsSync(path.join(f.secrets, '.config')), false, `${svc}/${reason}: nothing written`)
  }
})

test('no app credentials on the owner\'s Mac: Connect explains which file, and never crashes', async (t) => {
  const { g, net } = await gateWithApps(t, { apps: false })
  const { session: owner } = await g.signIn()
  const f = await friendOf(g)
  const press = (session, svc) => g.call({ path: `/__gate/connect/${svc}`, headers: { ...NAV, cookie: `tt_session=${session}` } })

  let r = await press(owner, 'strava')
  assert.equal(r.status, 503)
  assert.match(r.headers['content-type'], /text\/html/)
  assert.ok(r.headers['content-security-policy'].includes("default-src 'none'"))
  assert.match(r.text, /<code>~\/\.config\/strava-mcp\/config\.json<\/code> does not exist/)
  assert.match(r.text, /clientId<\/code> and <code>clientSecret/)
  assert.match(r.text, /href="\/#\/settings\/connections\/strava"/)
  assert.ok(!r.text.includes(g.ownerHome), 'the owner\'s home directory is not spelled out')

  r = await press(f.session, 'google')
  assert.equal(r.status, 503)
  assert.match(r.text, /ask them to/)
  assert.match(r.text, /~\/\.config\/google\/config\.json/)

  r = await press(owner, 'google')
  assert.match(r.text, /GOOGLE_CAL_API_CLIENT_ID<\/code> and <code>GOOGLE_CAL_API_CLIENT_SECRET/)

  ownerApps(g, ['oura'], { oura: { clientSecret: '' } })
  r = await press(owner, 'oura')
  assert.match(r.text, /config\.json<\/code> has no clientId and clientSecret/)
  fs.writeFileSync(path.join(g.ownerHome, ...OWNER_FILES.oura), 'nope')
  r = await press(owner, 'oura')
  assert.match(r.text, /is not readable JSON/)
  assert.equal(g.connector._pending.size, 0, 'no flow was started')

  const status = await g.call({ path: '/__gate/connections', headers: { cookie: `tt_session=${f.session}` } })
  assert.deepEqual(status.json, {
    strava: { connected: false, available: false },
    oura: { connected: false, available: false },
    google: { connected: false, available: false },
  })

  // Set up mid-flow and then taken away again: the callback says so.
  ownerApps(g, ['strava'])
  const auth = await begin(g, f.session, 'strava')
  fs.rmSync(path.join(g.ownerHome, ...OWNER_FILES.strava))
  r = await land(g, f.session, 'strava', { code: 'c', state: auth.searchParams.get('state'), scope: 'read,activity:read_all' })
  assert.equal(r.headers.location, failed('strava', 'not_configured'))
  assert.equal(net.calls.length, 0)
})

test('GET /__gate/connections: who holds a refresh token, booleans only', async (t) => {
  const { g } = await gateWithApps(t)
  const f = await friendOf(g)
  const status = (session) => g.call({ path: '/__gate/connections', headers: { cookie: `tt_session=${session}` } })
  const none = { connected: false, available: true }
  assert.deepEqual((await status(f.session)).json, { strava: none, oura: none, google: none })

  await connect(g, f.session, 'strava')
  await connect(g, f.session, 'google')
  const after = await status(f.session)
  assert.equal(after.status, 200)
  assert.deepEqual(after.json, { strava: { connected: true, available: true }, oura: none, google: { connected: true, available: true } })
  assert.ok(!/access|refresh|secret|app-id/.test(after.text), 'nothing from the files leaves the gate')
  assert.equal(after.headers['cache-control'], 'no-store')

  // The owner's answer comes from the machine's own files.
  ownerApps(g, ['oura'], { oura: { refreshToken: 'from-the-cli' } })
  const { session: owner } = await g.signIn()
  assert.deepEqual((await status(owner)).json, { strava: none, oura: { connected: true, available: true }, google: none })
})

test('signed out: Connect and the callback go to sign-in, connections is a 401; other methods and services are not routes', async (t) => {
  const { g, net } = await gateWithApps(t)
  for (const p of ['/__gate/connect/strava', '/__gate/connect/google/callback?code=c&state=s']) {
    const r = await g.call({ path: p, headers: NAV })
    assert.equal(r.status, 302, p)
    assert.equal(r.headers.location, '/__gate/login?next=%2F', 'gate paths never become a next')
  }
  const status = await g.call({ path: '/__gate/connections' })
  assert.equal(status.status, 401)
  assert.equal(status.json.code, 'signed_out')
  assert.equal(net.calls.length, 0)
  assert.equal(g.connector._pending.size, 0)

  const { session } = await g.signIn()
  const cookie = `tt_session=${session}`
  assert.equal((await g.call({ path: '/__gate/connect/fitbit', headers: { ...NAV, cookie } })).status, 404)
  assert.equal((await g.call({ path: '/__gate/connect/strava/extra', headers: { ...NAV, cookie } })).status, 404)
  assert.equal((await g.call({ path: '/__gate/connect/constructor', headers: { ...NAV, cookie } })).status, 404, 'not a property of every object either')
  assert.equal((await g.call({ method: 'HEAD', path: '/__gate/connect/strava', headers: { cookie } })).status, 404, 'HEAD starts nothing')
  assert.equal((await g.call({ method: 'POST', path: '/__gate/connect/strava', headers: { cookie } })).status, 404)
  assert.equal(g.connector._pending.size, 0)
})

test('a friend\'s secrets home cannot be pointed elsewhere: a linked folder is refused, a linked file replaced', async (t) => {
  const { g } = await gateWithApps(t)
  ownerApps(g, ['strava'], { strava: { refreshToken: 'owners-own', athleteId: 1 } })
  const ownerStrava = path.join(g.ownerHome, ...OWNER_FILES.strava)
  const before = fs.readFileSync(ownerStrava, 'utf8')
  const f = await friendOf(g)

  // .config itself linked to the owner's ~/.config
  fs.symlinkSync(path.join(g.ownerHome, '.config'), path.join(f.secrets, '.config'), 'dir')
  let { res } = await connect(g, f.session, 'strava')
  assert.equal(res.headers.location, failed('strava', 'save_failed'))
  assert.equal(fs.readFileSync(ownerStrava, 'utf8'), before)
  assert.ok(g.logs.some((l) => l.includes('leads outside')))

  // the file itself linked to the owner's: replaced by a file of its own,
  // written fresh rather than merged with what the link pointed at
  fs.unlinkSync(path.join(f.secrets, '.config'))
  const mine = path.join(f.secrets, '.config', 'strava-mcp', 'config.json')
  fs.mkdirSync(path.dirname(mine), { recursive: true })
  fs.symlinkSync(ownerStrava, mine)
  ;({ res } = await connect(g, f.session, 'strava'))
  assert.equal(res.headers.location, connected('strava'))
  assert.equal(fs.lstatSync(mine).isSymbolicLink(), false)
  assert.deepEqual(readJson(mine), { ...APPS.strava, accessToken: 'strava-access-1', refreshToken: 'strava-refresh-1', expiresAt: 1900000000 })
  assert.equal(fs.readFileSync(ownerStrava, 'utf8'), before)
})

test('the owner at the Mac (localhost) connects Google and Oura through the one registered tailnet callback, and lands back on localhost', async (t) => {
  const { g, net } = await gateWithApps(t)
  const { session } = await g.signIn()
  const tailnetHost = new URL(TAILNET).host
  for (const svc of ['google', 'oura']) {
    const auth = await begin(g, session, svc)
    const redirectUri = `${TAILNET}/__gate/connect/${svc}/callback`
    assert.equal(auth.searchParams.get('redirect_uri'), redirectUri)
    const params = { code: `${svc}-code`, state: auth.searchParams.get('state') }

    // The provider sends the browser to the tailnet origin, where it holds
    // no session (cookies are per origin): sent back to localhost, the query
    // intact, and nothing used up or exchanged yet.
    const calls = net.calls.length
    const bounce = await land(g, undefined, svc, params, { host: tailnetHost, cookie: undefined })
    assert.equal(bounce.status, 303)
    assert.equal(bounce.headers.location, `${g.local}/__gate/connect/${svc}/callback?${new URLSearchParams(params)}`)
    assert.equal(bounce.headers['set-cookie'], undefined)
    assert.equal(net.calls.length, calls)
    assert.equal(g.connector._pending.size, 1, 'the flow is still there to finish')

    // Back on localhost, with the session that pressed Connect: finished as
    // a same-origin flow, exchanged under the redirect_uri Google was sent.
    const done = await g.call({ path: new URL(bounce.headers.location).pathname + new URL(bounce.headers.location).search, headers: { ...NAV, cookie: `tt_session=${session}` } })
    assert.equal(done.status, 303)
    assert.equal(done.headers.location, connected(svc), 'a relative landing: the settings page on localhost')
    assert.equal(net.calls.at(-1).body.get('redirect_uri'), redirectUri)
    assert.equal(g.connector._pending.size, 0)
  }
  assert.equal(readJson(g.ownerHome, '.config', 'google', 'tokens.json').refreshToken, 'google-refresh-1')
  assert.equal(readJson(g.ownerHome, '.config', 'oura', 'config.json').refreshToken, 'oura-refresh-1')

  // Cancel on Google's page comes back the same way, and says so on localhost.
  const auth = await begin(g, session, 'google')
  const denied = { error: 'access_denied', state: auth.searchParams.get('state') }
  const bounce = await land(g, undefined, 'google', denied, { host: tailnetHost, cookie: undefined })
  assert.equal(bounce.headers.location, `${g.local}/__gate/connect/google/callback?${new URLSearchParams(denied)}`)
  assert.equal((await land(g, session, 'google', denied)).headers.location, failed('google', 'denied'))
})

test('the hop between origins carries nothing a session check would not: unknown states, a removed origin, and someone else\'s flow are not bounced', async (t) => {
  const { g, net } = await gateWithApps(t)
  const { session } = await g.signIn()
  const tailnetHost = new URL(TAILNET).host
  const loginOnTailnet = (r) => assert.match(r.headers.location ?? '', /^\/__gate\/login\?next=/, `${r.status} ${r.headers.location}`)

  // No flow has that state: no bounce, just the tailnet's own "sign in".
  loginOnTailnet(await land(g, undefined, 'google', { code: 'c', state: 'x'.repeat(43) }, { host: tailnetHost, cookie: undefined }))
  loginOnTailnet(await land(g, undefined, 'google', { code: 'c' }, { host: tailnetHost, cookie: undefined }))
  // A live state, but for another service: not that flow.
  const auth = await begin(g, session, 'google')
  const state = auth.searchParams.get('state')
  loginOnTailnet(await land(g, undefined, 'oura', { code: 'c', state }, { host: tailnetHost, cookie: undefined }))

  // The friend, on the tailnet itself, carries the owner's state: the flow's
  // origin is localhost, so the browser is sent there — and there, without
  // the owner's session, the callback consumes the friend's nothing and
  // exchanges nothing.
  const { session: friend } = await g.signIn({ email: FRIEND, sub: 'friend-sub' }, { headers: { host: tailnetHost, origin: TAILNET } })
  const viaFriend = await land(g, friend, 'google', { code: 'stolen', state }, { host: tailnetHost })
  assert.equal(viaFriend.headers.location, `${g.local}/__gate/connect/google/callback?${new URLSearchParams({ code: 'stolen', state })}`)
  const atLocal = await land(g, friend, 'google', { code: 'stolen', state })
  assert.equal(atLocal.headers.location, failed('google', 'expired'))
  assert.equal(net.calls.length, 0, 'nothing exchanged')
  assert.equal(g.connector._pending.size, 1, 'and the owner\'s flow is untouched')

  // localhost taken out of gate.json between Connect and the callback: the
  // browser is not sent to an origin the gate no longer answers on.
  g.rewriteConfig({ origins: [TAILNET] })
  loginOnTailnet(await land(g, undefined, 'google', { code: 'c', state }, { host: tailnetHost, cookie: undefined }))
})

test('gate.json connectOrigin picks the callback origin, for every provider or per provider; the flow still finishes where it began', async (t) => {
  const net = providers()
  const g2 = await startGate(t, { fetch: net.fetch })
  ownerApps(g2)
  const other = 'https://other-mac.example-tailnet.ts.net'
  g2.rewriteConfig({ origins: [g2.local, TAILNET, other], connectOrigin: { google: other } })
  const { session } = await g2.signIn({}, { headers: { host: new URL(TAILNET).host, origin: TAILNET } })
  const viaTailnet = (svc) => begin(g2, session, svc, { host: new URL(TAILNET).host })
  const auth = await viaTailnet('google')
  assert.equal(auth.searchParams.get('redirect_uri'), `${other}/__gate/connect/google/callback`, 'as configured')
  assert.equal((await viaTailnet('oura')).searchParams.get('redirect_uri'), `${TAILNET}/__gate/connect/oura/callback`, 'the default for the rest')
  const params = { code: 'google-code', state: auth.searchParams.get('state') }
  const bounce = await land(g2, undefined, 'google', params, { host: new URL(other).host, cookie: undefined })
  assert.equal(bounce.headers.location, `${TAILNET}/__gate/connect/google/callback?${new URLSearchParams(params)}`, 'back to the tailnet, where Connect was pressed')

  g2.rewriteConfig({ connectOrigin: TAILNET })
  const { session: atMac } = await g2.signIn()
  assert.equal((await begin(g2, atMac, 'strava')).searchParams.get('redirect_uri'), `${TAILNET}/__gate/connect/strava/callback`, 'a string is every provider\'s, Strava\'s too')
})
