// Stands in for Vite in the supervisor tests: listens where it is told
// (--port, like vite), answers every request with its pid, port and the
// TRAIL_* environment it was given, and can be told to misbehave.
//
//   TRAIL_BACKEND_TOKEN   when set, refuses (403) any request without it in
//                         X-Trail-Backend-Token, as the real backend does
//   GET /crash            answers, then exits 7 (a crash after being healthy)
//   FAKE_CRASH_FIRST=n    exit 3 at once on the first n starts, counted in
//                         the FAKE_COUNTER file (a backend that will not boot)
//   FAKE_CHILD_PIDFILE=p  spawn a long-lived child and write its pid to p
//                         (a coach run in flight, for the process-group kill)
//   FAKE_DETACHED_PIDFILE=p  spawn a long-lived child the way the app spawns
//                         `claude` (detached: its own session and group), which
//                         spawns one of its own and ignores SIGTERM; write
//                         "<child> <grandchild>" to p

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'

const port = Number(process.argv[process.argv.indexOf('--port') + 1])
const counter = process.env.FAKE_COUNTER
let starts = 0
if (counter) {
  fs.appendFileSync(counter, 'x')
  starts = fs.readFileSync(counter, 'utf8').length
}
if (starts && starts <= Number(process.env.FAKE_CRASH_FIRST ?? 0)) {
  console.error(`fake backend: start ${starts}, refusing to boot`)
  process.exit(3)
}

if (process.env.FAKE_CHILD_PIDFILE) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  fs.writeFileSync(process.env.FAKE_CHILD_PIDFILE, String(child.pid))
}

if (process.env.FAKE_DETACHED_PIDFILE) {
  const file = process.env.FAKE_DETACHED_PIDFILE
  const run = `
    const { spawn } = require('node:child_process')
    process.on('SIGTERM', () => {})
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    require('node:fs').writeFileSync(${JSON.stringify(file)}, process.pid + ' ' + g.pid)
    setInterval(() => {}, 1000)
  `
  spawn(process.execPath, ['-e', run], { stdio: 'ignore', detached: true }).unref()
}

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('TRAIL_')))
const server = http.createServer((req, res) => {
  const token = process.env.TRAIL_BACKEND_TOKEN
  if (token && req.headers['x-trail-backend-token'] !== token) {
    res.writeHead(403)
    res.end('not through the gate')
    return
  }
  if (req.url === '/crash') {
    res.end('bye')
    setTimeout(() => process.exit(7), 10)
    return
  }
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ pid: process.pid, port, env }))
})
server.listen(port, '127.0.0.1', () => console.log(`fake backend listening on ${port}`))
process.on('SIGTERM', () => process.exit(0))
