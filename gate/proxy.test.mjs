// The proxy's body framing and header hygiene, over raw sockets: what a
// browser never sends but a script can — a body on a GET or DELETE, chunked
// or held open by a Connection header naming Content-Length, framing that
// says two things at once, and headers that try to speak for the gate. The
// backend must see exactly the requests the gate passed, each with its own
// body, and nothing the client made up about where it came from.

import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'

import { startGate } from './harness.mjs'
import { proxyHttp, proxyUpgrade } from './proxy.mjs'

/** Raw bytes to the gate; resolves with everything read until it closes (or `ms`). */
function raw(port, text, ms = 800) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text))
    let out = ''
    s.on('data', (d) => { out += d.toString() })
    s.on('error', () => {})
    const done = () => { s.destroy(); resolve(out) }
    s.on('close', done)
    setTimeout(done, ms)
  })
}

const settle = () => new Promise((r) => setTimeout(r, 150))
const statuses = (out) => (out.match(/^HTTP\/1\.1 \d+/gm) ?? []).map((l) => Number(l.slice(9)))

test('a chunked body on GET / DELETE / OPTIONS reaches the backend as that request\'s body, never as a request of its own', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const smuggled = 'POST /api/race/activate HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Forwarded-Host: evil.example\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}'
  for (const method of ['DELETE', 'GET', 'OPTIONS']) {
    g.backend.seen.length = 0
    const out = await raw(g.port,
      `${method} /first HTTP/1.1\r\nHost: ${g.hostHeader}\r\nOrigin: ${g.local}\r\nCookie: tt_session=${session}\r\n` +
      `Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`)
    await settle()
    assert.deepEqual(statuses(out), [200], `${method}: one answer`)
    assert.deepEqual(g.backend.seen.map((s) => `${s.method} ${s.url}`), [`${method} /first`], `${method}: exactly one request reached the backend`)
    assert.equal(g.backend.seen[0].body, smuggled, `${method}: with its body intact`)
  }
})

test('a Connection header naming Content-Length does not strip the body\'s length', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const smuggled = 'GET /smuggled HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'
  const out = await raw(g.port,
    `DELETE /first HTTP/1.1\r\nHost: ${g.hostHeader}\r\nOrigin: ${g.local}\r\nCookie: tt_session=${session}\r\n` +
    `Connection: keep-alive, content-length\r\nContent-Length: ${smuggled.length}\r\n\r\n${smuggled}`)
  await settle()
  assert.equal(statuses(out)[0], 200)
  assert.deepEqual(g.backend.seen.map((s) => `${s.method} ${s.url}`), ['DELETE /first'])
  assert.equal(g.backend.seen[0].body, smuggled)
  assert.equal(g.backend.seen[0].headers['content-length'], String(smuggled.length))
})

test('framing the gate cannot pass on faithfully is refused, and nothing reaches the backend', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const head = (extra) => `POST /api/x HTTP/1.1\r\nHost: ${g.hostHeader}\r\nOrigin: ${g.local}\r\nCookie: tt_session=${session}\r\n${extra}\r\n`
  const cases = {
    'Content-Length beside chunked': head('Content-Length: 3\r\nTransfer-Encoding: chunked\r\n') + '3\r\nabc\r\n0\r\n\r\n',
    'a transfer-coding other than chunked': head('Transfer-Encoding: gzip, chunked\r\n') + '3\r\nabc\r\n0\r\n\r\n',
    'two Content-Lengths': head('Content-Length: 3\r\nContent-Length: 4\r\n') + 'abcd',
  }
  for (const [what, text] of Object.entries(cases)) {
    g.backend.seen.length = 0
    const out = await raw(g.port, text)
    await settle()
    assert.deepEqual(statuses(out), [400], what)
    assert.match(out, /connection: close/i, `${what}: and the connection is closed`)
    assert.equal(g.backend.seen.length, 0, `${what}: nothing forwarded`)
  }
})

test('X-Forwarded-*, Forwarded, X-Real-IP and X-Trail-* from the client never reach the backend', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const r = await g.call({
    path: '/x',
    headers: {
      cookie: `tt_session=${session}`, 'sec-fetch-mode': 'cors',
      'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https', 'x-forwarded-for': '6.6.6.6',
      forwarded: 'for=6.6.6.6;host=evil.example', 'x-real-ip': '6.6.6.6', 'x-trail-user': 'owner',
      // Naming a header in Connection must not smuggle a gate-set one back in.
      connection: 'keep-alive, x-forwarded-proto',
    },
  })
  assert.equal(r.status, 200)
  const h = r.json.headers
  assert.equal(h['x-forwarded-host'], g.hostHeader, 'the gate\'s own, from the Host it checked')
  assert.equal(h['x-forwarded-proto'], 'http')
  for (const k of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-trail-user']) assert.equal(h[k], undefined, k)
})

test('a WebSocket handshake carrying a body is refused', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const out = await raw(g.port,
    `GET / HTTP/1.1\r\nHost: ${g.hostHeader}\r\nOrigin: ${g.local}\r\nCookie: tt_session=${session}\r\n` +
    'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
    'Transfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n')
  await settle()
  assert.deepEqual(statuses(out), [400])
  assert.equal(g.backend.seen.filter((s) => s.upgrade).length, 0)
})

test('every proxied request and upgrade carries the backend\'s token; a client\'s own copy never gets through', async (t) => {
  const g = await startGate(t)
  const { session } = await g.signIn()
  const r = await g.call({ path: '/x', headers: { cookie: `tt_session=${session}`, 'sec-fetch-mode': 'cors', 'x-trail-backend-token': 'forged', connection: 'keep-alive, x-trail-backend-token' } })
  assert.equal(r.status, 200)
  assert.equal(r.json.headers['x-trail-backend-token'], 'token-of-owner', 'the gate\'s, not the client\'s')
  const out = await raw(g.port,
    `GET /ws HTTP/1.1\r\nHost: ${g.hostHeader}\r\nOrigin: ${g.local}\r\nCookie: tt_session=${session}\r\n` +
    'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Trail-Backend-Token: forged\r\n\r\n', 300)
  assert.deepEqual(statuses(out), [101])
  const up = g.backend.seen.find((s) => s.upgrade)
  assert.equal(up.headers['x-trail-backend-token'], 'token-of-owner')
})

// ---------- a backend that does not answer ----------

/** A gate stand-in that proxies everything to `port` with short timeouts. */
async function miniGate(t, port, o = {}) {
  const server = http.createServer((req, res) => proxyHttp(req, res, { port, token: 't' }, {
    proto: 'http',
    connectTimeoutMs: 300,
    headersTimeoutMs: 300,
    onUnreachable: () => { res.writeHead(503); res.end('unreachable') },
    onTimeout: (phase) => { res.writeHead(504); res.end(`timeout:${phase}`) },
    ...o,
  }))
  server.on('upgrade', (req, socket, head) => proxyUpgrade(req, socket, head, { port, token: 't' }, { proto: 'http', connectTimeoutMs: 300, headersTimeoutMs: 300 }))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()) }))
  return server.address().port
}

/** A backend whose process is stuck: the kernel accepts, nothing ever answers. */
async function stuckBackend(t) {
  const srv = net.createServer((s) => { s.on('error', () => {}); s.resume() })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const sockets = new Set()
  srv.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  t.after(() => new Promise((r) => { for (const s of sockets) s.destroy(); srv.close(() => r()) }))
  return srv.address().port
}

/** GET through the gate; gives up (status 'hung') after `ms`. */
function get(port, p, { ms = 3000, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers, agent: false }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', (e) => resolve({ status: `ERR ${e.code}` }))
    req.setTimeout(ms, () => { req.destroy(); resolve({ status: 'hung' }) })
    req.end()
  })
}

test('a backend that never starts its answer is given up on: 504, not a request that hangs', async (t) => {
  const gate = await miniGate(t, await stuckBackend(t))
  const t0 = Date.now()
  const r = await get(gate, '/api/settings')
  assert.deepEqual(r, { status: 504, body: 'timeout:headers' })
  assert.ok(Date.now() - t0 < 2000, `answered in ${Date.now() - t0} ms`)
})

test('the timeout is only until the answer starts: a quiet SSE stream and a slow upload both go through', async (t) => {
  const backend = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: one\n\n')
        // quiet for longer than the headers timeout, then more
        setTimeout(() => res.end('data: two\n\n'), 800)
        return
      }
      res.end(`got ${body.length}`)
    })
  })
  await new Promise((r) => backend.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => { backend.closeAllConnections?.(); backend.close(() => r()) }))
  const gate = await miniGate(t, backend.address().port)

  assert.deepEqual(await get(gate, '/stream'), { status: 200, body: 'data: one\n\ndata: two\n\n' })

  const upload = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: gate, method: 'POST', path: '/upload', agent: false, headers: { 'content-length': 30 } }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', (e) => resolve({ status: `ERR ${e.code}` }))
    let sent = 0
    const tick = setInterval(() => {
      req.write('x'.repeat(5))
      if ((sent += 5) >= 30) { clearInterval(tick); req.end() }
    }, 150) // 900 ms to send it all, three times the timeout
  })
  assert.deepEqual(upload, { status: 200, body: 'got 30' })
})

test('a WebSocket handshake to a backend that never answers it is refused 504', async (t) => {
  const gate = await miniGate(t, await stuckBackend(t))
  const out = await raw(gate, 'GET /hmr HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n', 2500)
  assert.deepEqual(statuses(out), [504])
})
