// Stands in for a gate that is about to be killed outright (kill -9, Force
// Quit): its own process, supervising the fake backend for the owner (on a
// fixed port) and for one friend (an ephemeral port), with the backends
// written down under <pidDir> as the real gate's are. Prints
// "ready <owner pid> <friend pid>" once both answer, then waits to be killed.
//
//   node gate-standin.mjs <pidDir> <logsDir> <ownerPort>
//
// FAKE_DETACHED_PIDFILE in its environment is passed to the owner's backend
// (see fake-backend.mjs): a detached run that ignores SIGTERM.

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createSupervisor } from '../supervisor.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fake = path.join(here, 'fake-backend.mjs')
const [pidDir, logsDir, ownerPort] = process.argv.slice(2)
const sup = createSupervisor({
  logsDir, pidDir,
  command: ({ port }) => ({ command: process.execPath, args: [fake, '--port', String(port)], cwd: here }),
  log: (m) => console.error(m),
})
const env = { PATH: process.env.PATH }
const detached = process.env.FAKE_DETACHED_PIDFILE
sup.ensure({ key: 'owner', port: Number(ownerPort), env: detached ? { ...env, FAKE_DETACHED_PIDFILE: detached } : env })
sup.ensure({ key: 'f00d00000001', port: null, env })
const ok = await Promise.all([sup.waitReady('owner', 10_000), sup.waitReady('f00d00000001', 10_000)])
if (!ok.every(Boolean)) {
  console.error('gate stand-in: a backend never came up')
  process.exit(1)
}
console.log(`ready ${sup.get('owner').pid} ${sup.get('f00d00000001').pid}`)
setInterval(() => {}, 1000)
