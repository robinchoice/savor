import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import * as tunnel from '../shared/tunnel.ts'
import { ROOT, TMP, USAGE_DB, page, relayBase, freePort, start, call, local, HANDSHAKE_MS, socket, relayId, until, setup, answerPairing, pairPhone, restartRelay } from './relay.mjs'

before(async () => {
  await setup()
  await pairPhone()
})

test('a device pairs with a second computer and switches between both', async () => {
  const home = path.join(TMP, 'home2')
  const base = `http://127.0.0.1:${await freePort()}`
  await start('dist/server/index.mjs', { SAVOR_HOME: home, SAVOR_PORT: new URL(base).port, SAVOR_CLAUDE_BIN: path.join(ROOT, 'test/fake-claude.mjs') }, 'Savor running')
  const second = call(base, JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).token)
  await second('PUT', '/relay', { url: relayBase, enabled: true })
  await until(async () => (await second('GET', '/relay')).state === 'online')

  const { relayUrl } = await second('POST', '/devices/pairing')
  await page.goto(relayUrl)
  await page.fill('input', 'CI phone')
  await page.click('button:has-text("Pair")')
  await answerPairing(true, second)
  await page.click('.account')
  await page.waitForSelector('.account-dialog >> text=Computers')
  assert.equal(await page.locator('.account-dialog >> text="Connected"').count(), 1)
  assert.equal(await page.locator('.account-dialog button:has-text("Switch")').count(), 1)
  const [first] = await local('GET', '/devices')
  const [paired] = await second('GET', '/devices')
  assert.equal(paired.name, 'CI phone')

  // Pairing the same computer again keeps its one device entry, so revoking it still cuts the device off.
  await page.click('.account-dialog >> text=Done')
  await page.goto((await second('POST', '/devices/pairing')).relayUrl)
  await page.fill('input', 'CI phone again')
  await page.click('button:has-text("Pair")')
  await answerPairing(true, second)
  await page.waitForSelector('.account')
  assert.deepEqual((await second('GET', '/devices')).map((d) => [d.id, d.name]), [[paired.id, 'CI phone again']])

  await page.click('.account')
  await page.click('.account-dialog button:has-text("Switch")')
  await page.click('text=Projects')
  await page.waitForSelector('text=Your projects')
  assert.deepEqual((await local('GET', '/devices')).map((d) => d.id), [first.id])

  // The desktop app opens either of them by its key, on a page of the relay that is already open or a new one.
  const active = () => page.evaluate(() => JSON.parse(localStorage.getItem('savor-remote')).daemonPk)
  const keyOf = (link) => link.split('/#/rpair/')[1].split('/')[0]
  const [firstPk, secondPk] = [keyOf((await local('POST', '/devices/pairing')).relayUrl), keyOf(relayUrl)]
  assert.equal(await active(), firstPk)
  await page.goto(`${relayBase}/#/computer/${secondPk}`)
  await page.waitForSelector('.account')
  assert.equal(await active(), secondPk)
  await page.goto('about:blank')
  await page.goto(`${relayBase}/#/computer/${firstPk}`)
  await page.waitForSelector('.account')
  assert.equal(await active(), firstPk)
})

test('idle sockets cannot lock real devices out', async () => {
  const id = await relayId()
  const sockets = Array.from({ length: 10 }, () => socket(relayBase.replace('http', 'ws') + '/connect?id=' + id))
  const codes = await Promise.all(sockets.map((ws) => ws.closed))
  assert.ok(codes.includes(4429), 'one address cannot take every slot: ' + codes)
  // 4408: the relay's handshake timeout, 1000: the daemon's (whichever fires first)
  assert.ok(codes.every((c) => [4429, 4408, 1000].includes(c)), 'idle sockets are closed after the handshake timeout: ' + codes)
  await page.fill('.composer textarea', 'still reachable')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.msg >> text=Echo: still reachable')
})

// A phone coming back to the page finds its tunnel closed, and the next request reopens it before the timed reconnect does.
test('events keep flowing when a request reopens a lost tunnel', async () => {
  await page.addInitScript(() => {
    const Native = WebSocket
    window.WebSocket = class extends Native {
      constructor(...args) {
        super(...args)
        window.lastSocket = this
      }
    }
  })
  await page.reload()
  await page.waitForSelector('.composer textarea')
  await page.evaluate(() => new Promise((resolve) => (window.lastSocket.addEventListener('close', resolve), window.lastSocket.close())))
  await page.fill('.composer textarea', 'after the tunnel came back')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.msg >> text=Echo: after the tunnel came back', { timeout: 10_000 })
})

test('revoking the device cuts its open tunnel at once', async () => {
  const [device] = await local('GET', '/devices')
  await local('DELETE', `/devices/${device.id}`)
  await page.waitForSelector('.link-banner', { timeout: 5000 })
  await page.reload()
  await page.waitForSelector('text=unknown device')
})

// Last: fills this address's rate-limit window.
test('a relay that accepts but never answers does not leave the daemon connecting', async () => {
  const held = []
  const silent = net.createServer((c) => held.push(c)).listen(0)
  try {
    await local('PUT', '/relay', { url: `http://127.0.0.1:${silent.address().port}`, enabled: true })
    await until(async () => (await local('GET', '/relay')).state === 'error', HANDSHAKE_MS * 3)
  } finally {
    silent.close()
    for (const c of held) c.destroy()
    await local('PUT', '/relay', { url: relayBase, enabled: true })
    await until(async () => (await local('GET', '/relay')).state === 'online')
  }
})

// regression: the daemon showed "online" on a socket no network delivered to anymore (a switched
// WLAN, suspend, a dropped carrier), and devices got "daemon offline" while it never reconnected.
test('regression: a silent relay socket is noticed and the daemon reconnects', async () => {
  // A relay that logs the daemon in and then answers nothing, like a socket the old network kept
  // ESTABLISHED after the laptop moved to a new WLAN.
  const wss = new WebSocketServer({ port: 0 })
  let logins = 0
  wss.on('connection', (ws) => {
    const { challenge, verify } = tunnel.relayChallenge()
    ws.send(JSON.stringify(challenge))
    // Logs the daemon in, then answers nothing, not even its pings.
    ws.on('message', (raw) => {
      let m
      try {
        m = JSON.parse(String(raw))
      } catch {
        return
      }
      if (m.t !== 'auth') return
      if (!verify(tunnel.publicKey(m.pk), m.mac)) return ws.close(4400, 'no')
      logins++
      ws.send(JSON.stringify({ t: 'ready', id: 'silent-relay', pong: 1200 }))
    })
  })
  try {
    await local('PUT', '/relay', { url: `http://127.0.0.1:${wss.address().port}`, enabled: true })
    await until(async () => (await local('GET', '/relay')).state === 'online')
    await until(async () => (await local('GET', '/relay')).state === 'error', 15_000)
    assert.match((await local('GET', '/relay')).error, /stopped answering/)
    // The daemon gives up on the dead socket and logs in again on its own.
    await until(() => logins >= 2, 15_000)
  } finally {
    wss.close()
    await local('PUT', '/relay', { url: relayBase, enabled: true })
    await until(async () => (await local('GET', '/relay')).state === 'online')
  }
})

test('the relay closes a daemon socket that stops pinging', async () => {
  // A daemon that pings and then goes silent: the relay drops the dead socket instead of telling
  // devices "daemon offline" on its behalf forever.
  const identity = tunnel.keypair()
  const ws = socket(relayBase.replace('http', 'ws') + '/daemon')
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    if (m.t === 'challenge') ws.send(JSON.stringify({ t: 'auth', pk: tunnel.b64.enc(identity.pk), mac: tunnel.answerChallenge(identity, m), v: '0.0.0' }))
  })
  await new Promise((resolve) => ws.addEventListener('message', (ev) => JSON.parse(ev.data).t === 'ready' && resolve()))
  ws.send('{"t":"ping"}')
  await new Promise((resolve) => ws.addEventListener('message', (ev) => JSON.parse(ev.data).t === 'pong' && resolve()))
  assert.equal(await ws.closed, 4408)
})

test('the relay counts installations from their daily ping, and keeps the counts across a restart', async () => {
  await restartRelay()
  const usage = (base, token = 'usage-token') => fetch(base + '/usage', { headers: { authorization: `Bearer ${token}` } })
  const ping = (body) => fetch(relayBase + '/usage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  await until(async () => (await (await usage(relayBase)).json()).active7.external === 1)
  const state = JSON.parse(fs.readFileSync(path.join(TMP, 'home/state.json'), 'utf8'))
  assert.match(state.installId, /^[\w-]{22}$/)
  assert.ok(state.usagePingedAt)
  assert.equal((await local('GET', '/settings')).usagePing, true)

  assert.equal((await ping({ id: 'x'.repeat(22), version: '1.0.0', platform: 'darwin', internal: true })).status, 204)
  for (const bad of [{ id: 'short', version: '1.0.0', platform: 'linux', internal: false }, { id: 'y'.repeat(22), version: '<b>', platform: 'linux', internal: false }, { id: 'y'.repeat(22), version: '1.0.0', platform: 'beos', internal: false }, { id: 'y'.repeat(22), version: '1.0.0', platform: 'linux' }])
    assert.equal((await ping(bad)).status, 400)
  assert.equal((await usage(relayBase, 'wrong')).status, 401)

  // A second relay on the same database, as after a redeploy.
  const port = await freePort()
  await start('dist/relay/server.mjs', { RELAY_PORT: String(port), RELAY_DB: USAGE_DB, RELAY_USAGE_TOKEN: 'usage-token' }, 'Savor relay listening')
  const counts = await (await usage(`http://127.0.0.1:${port}`)).json()
  assert.deepEqual(counts.active7, { internal: 1, external: 1 })
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
  assert.deepEqual(
    counts.weeks.map(({ week, ...rest }) => rest).sort((a, b) => a.platform.localeCompare(b.platform)),
    [
      { internal: true, platform: 'darwin', version: '1.0.0', installs: 1 },
      { internal: false, platform: process.platform, version, installs: 1 },
    ],
  )
})

test('the relay lists online daemons with their version, behind the usage token', async () => {
  const instances = (token = 'usage-token') => fetch(relayBase + '/instances', { headers: { authorization: `Bearer ${token}` } })
  const mine = async () => (await (await instances()).json()).instances.find((i) => i.id === relay.id)
  const relay = await local('GET', '/relay')
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
  assert.equal((await instances('wrong')).status, 401)
  assert.equal((await fetch(relayBase + '/instances')).status, 401)
  const online = await mine()
  assert.deepEqual(Object.keys(online).sort(), ['id', 'lastSeen', 'online', 'since', 'version'])
  assert.equal(online.version, version)
  assert.equal(online.online, true)

  await local('PUT', '/relay', { url: relayBase, enabled: false })
  try {
    await until(async () => (await mine())?.online === false)
    const offline = await mine()
    assert.equal(offline.version, version)
    assert.ok(offline.lastSeen >= online.since && offline.lastSeen <= Date.now())
  } finally {
    await local('PUT', '/relay', { url: relayBase, enabled: true })
    await until(async () => (await local('GET', '/relay')).state === 'online')
  }
  assert.equal((await mine()).online, true)
})

test('spoofed X-Forwarded-For does not bypass the rate limit', async () => {
  const outcomes = []
  for (let i = 0; i < 70; i++) {
    const r = await new Promise((resolve) => {
      const req = http.request(relayBase + '/connect?id=x', { headers: { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.from('the sample nonce').toString('base64'), 'x-forwarded-for': `10.0.${i}.1` } })
      req.on('upgrade', (res, sock) => (sock.destroy(), resolve('upgraded')))
      req.on('error', () => resolve('refused'))
      req.on('response', () => resolve('refused'))
      req.end()
    })
    outcomes.push(r)
  }
  assert.ok(outcomes.includes('refused'), 'the relay kept counting the real address')
})
