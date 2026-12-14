// trail-train's gate: Google sign-in in front of one app process per person
// (docs/PRD-accounts.md).
//
//   browser ──> tailscale serve ──> gate (:38100) ──> owner's vite (:38110, root = this checkout)
//                                                └──> a friend's vite (ephemeral port, root = <home>/users/<id>/root)
//
// The gate owns the public port. It signs people in with Google (the ID
// token is verified here, against Google's public keys — no client secret),
// keeps the account registry and sessions under the gate home
// (TRAIL_GATE_HOME, default ~/.trail-train, mode 700), and reverse-proxies
// every other request — HTTP and Vite's HMR WebSocket — to the signed-in
// person's own Vite dev server, which it starts on demand, restarts with
// backoff when it dies, and stops when the gate exits. The owner's starts
// with the gate and runs against this checkout exactly as `npm run dev`
// would; everyone else's runs against their own root.
//
// Module map:
//   config.mjs      gate.json: validated, re-read when it changes; the allowlist
//   store.mjs       users.json + sessions.json (atomic, mode 600)
//   google.mjs      ID-token verification (jose), with an injectable key set
//   roots.mjs       a new person's TRAIL_PROJECT_ROOT and secrets home
//   crew-shell.mjs  the crew export's shell, built once for invited people
//   supervisor.mjs  spawning, health-waiting and restarting the backends
//   proxy.mjs       HTTP + WebSocket reverse proxy
//   connect.mjs     Strava / Oura / Google Calendar OAuth, tokens into the
//                   person's secrets home (the owner's: the real ~/.config)
//   http-util.mjs   cookies, `next` sanitizing, CSRF and throttle helpers
//   pages.mjs       the sign-in / invite-only / starting pages (+ public/)
//   app.mjs         the request handling that ties them together
//
// Run: `npm start` in gate/ (after `npm ci` here and in web/). With no
// gate.json it refuses to start and prints one to fill in.

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createGate } from './app.mjs'
import { gateHome, watchConfig } from './config.mjs'
import { buildCrewShell } from './crew-shell.mjs'
import { googleKeys, makeVerifier } from './google.mjs'
import { openStore } from './store.mjs'
import { createSupervisor, viteCommand } from './supervisor.mjs'

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

async function main() {
  const home = gateHome()
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  // Created 700, and put back to 700 if somebody loosened it: it holds
  // every account's data and the live sessions.
  fs.chmodSync(home, 0o700)

  let config
  try {
    config = watchConfig(path.join(home, 'gate.json'))
  } catch (e) {
    console.error(`[gate] ${e.message}`)
    process.exit(1)
  }
  const vite = path.join(CHECKOUT, 'web', 'node_modules', 'vite', 'bin', 'vite.js')
  if (!fs.existsSync(vite)) {
    console.error(`[gate] ${vite} is missing — run \`npm ci\` in ${path.join(CHECKOUT, 'web')} first`)
    process.exit(1)
  }

  const store = await openStore(home)
  // backends/ records each running backend, so a gate started after this one
  // was killed outright ends what it left behind (supervisor.mjs).
  const supervisor = createSupervisor({ logsDir: path.join(home, 'logs'), pidDir: path.join(home, 'backends'), command: viteCommand(CHECKOUT) })
  // Built while the gate starts; a friend's backend waits for it (seconds).
  const crewShell = buildCrewShell({ checkout: CHECKOUT, outDir: path.join(home, 'crew-shell') })
  const gate = createGate({ config, store, verify: makeVerifier(googleKeys()), supervisor, home, checkout: CHECKOUT, crewShell })

  let stopping = false
  const servers = []
  async function shutdown(code) {
    if (stopping) return
    stopping = true
    console.error('[gate] stopping backends…')
    for (const s of servers) s.close()
    await supervisor.stopAll()
    await store.flush()
    process.exit(code)
  }
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => shutdown(0))
  // Whatever else ends the process, its backends go with it.
  process.on('exit', () => supervisor.killAllSync())
  process.on('uncaughtException', (e) => {
    console.error(`[gate] crashed: ${e.stack ?? e.message}`)
    shutdown(1)
  })

  // Both loopbacks: `localhost` is ::1 first on macOS and 127.0.0.1 for
  // plenty of other clients (tailscale serve among them, depending on how it
  // resolves), and the gate must answer whichever one is asked. Never a
  // non-loopback address — tailscale serve is the way in from elsewhere.
  const { port, origins } = config.get()
  for (const host of ['127.0.0.1', '::1']) {
    const server = http.createServer(gate.request)
    server.on('upgrade', gate.upgrade)
    try {
      await listen(server, port, host)
      servers.push(server)
    } catch (e) {
      if (host === '::1' && (e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT')) continue
      console.error(`[gate] cannot listen on ${host}:${port}: ${e.message}${e.code === 'EADDRINUSE' ? ' — is the app (or another gate) already running there?' : ''}`)
      return shutdown(1)
    }
  }
  console.error(`[gate] listening on port ${port} (loopback) for ${origins.join(', ')}`)
  console.error(`[gate] data in ${home}`)

  gate.startOwner()
  setInterval(() => store.prune().catch(() => {}), 3600_000).unref()
  // An edit to gate.json (somebody taken off the list, an allowance changed)
  // and a session running out take effect within a second, not at somebody's
  // next request.
  setInterval(() => gate.sweep().catch((e) => console.error(`[gate] sweep: ${e.message}`)), 1000).unref()
}

main().catch((e) => {
  console.error(`[gate] ${e.stack ?? e.message}`)
  process.exit(1)
})
