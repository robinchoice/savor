// End-to-end test of remote access through the relay: real relay, real daemon, UI served by the
// relay in headless Chromium, fake agent. Also checks that the relay only ever sees ciphertext.
import { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

// Heartbeat timings: the daemon pings often and both sides give up quickly, so the tests notice a
// dead socket without waiting minutes. Every spawned relay and daemon inherits these.
process.env.SAVOR_RELAY_PING_MS = '400'
// High enough that the daemon survives event-loop stalls (parsing a 20 MB upload) without cutting
// a healthy connection; the silent relay in the regression test advertises its own shorter pong.
process.env.RELAY_PONG_MS = '8000'
// Generous next to the ping interval: the daemon's event loop stalls for seconds while it resizes
// a message full of photos, and a relay that cuts it off mid-upload is not what this tests.
process.env.RELAY_PING_TIMEOUT_MS = '8000'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-relay-'))
const TAP = path.join(TMP, 'tap.log')
const USAGE_DB = path.join(TMP, 'usage.db')
const children = []
let browser, page, daemonBase, relayBase, token

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

function start(entry, env, ready, imports = []) {
  const child = spawn(process.execPath, [...imports, path.join(ROOT, entry)], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] })
  children.push(child)
  return new Promise((resolve) => child.stdout.on('data', (d) => d.toString().includes(ready) && resolve()))
}

const call = (base, owner) => async (method, p, body) => {
  const r = await fetch(`${base}/api${p}`, { method, headers: { cookie: `savor_token=${owner}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  return r.json()
}
const local = (method, p, body) => call(daemonBase, token)(method, p, body)

const HANDSHAKE_MS = 1500

function socket(url) {
  const ws = new WebSocket(url)
  ws.closed = new Promise((resolve) => ws.addEventListener('close', (e) => resolve(e.code)))
  ws.opened = new Promise((resolve) => ws.addEventListener('open', resolve))
  return ws
}

async function relayId() {
  return (await local('GET', '/relay')).id
}

// Relay and daemon still serve, and the daemon is still connected to the relay.
async function bothAlive() {
  assert.equal((await fetch(relayBase + '/healthz')).status, 200)
  assert.equal((await local('GET', '/relay')).state, 'online')
}

async function until(fn, ms = 10_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('timed out')
}

async function setupRelay() {
  const relayPort = await freePort()
  relayBase = `http://127.0.0.1:${relayPort}`
  await start('dist/relay/server.mjs', { RELAY_PORT: String(relayPort), RELAY_TAP_FILE: TAP, RELAY_HANDSHAKE_TIMEOUT_MS: String(HANDSHAKE_MS), RELAY_DB: USAGE_DB, RELAY_USAGE_TOKEN: 'usage-token' }, 'Savor relay listening')
  browser = await chromium.launch({ executablePath: process.env.SAVOR_CHROMIUM })
}

async function setup({ daemonEnv = {} } = {}) {
  await setupRelay()
  const daemonPort = await freePort()
  daemonBase = `http://127.0.0.1:${daemonPort}`
  await start(
    'dist/server/index.mjs',
    {
      SAVOR_HOME: path.join(TMP, 'home'),
      SAVOR_PORT: String(daemonPort),
      SAVOR_CLAUDE_BIN: path.join(ROOT, 'test/fake-claude.mjs'),
      SAVOR_TUNNEL_HANDSHAKE_MS: String(HANDSHAKE_MS),
      SAVOR_USAGE_URL: relayBase + '/usage',
      ...daemonEnv,
    },
    'Savor running',
    ['--import', './test/fake-astra.mjs'],
  )
  token = JSON.parse(fs.readFileSync(path.join(TMP, 'home/state.json'), 'utf8')).token
  fs.mkdirSync(path.join(TMP, 'project'))
  await local('POST', '/projects', { path: path.join(TMP, 'project') })
  await local('PUT', '/relay', { url: relayBase, enabled: true })
  await until(async () => (await local('GET', '/relay')).state === 'online')
  page = await browser.newPage({ viewport: { width: 1400, height: 900 }, locale: 'en-US' })
}

after(async () => {
  await browser?.close()
  for (const c of children) c.kill()
  // The daemon's preview browser and agents outlive it for a moment, and the browser keeps writing its profile.
  await until(() => !execFileSync('ps', ['-eo', 'args']).toString().includes(TMP))
  fs.rmSync(TMP, { recursive: true, force: true })
})

// Someone at the computer answers the request, after checking that both show the same number.
async function answerPairing(approve, computer = local) {
  let request
  await until(async () => ([request] = await computer('GET', '/devices/requests')).length)
  assert.equal(request.via, 'relay')
  assert.equal((await page.textContent('.check-number')).replace(' ', ''), request.check)
  await computer('POST', `/devices/requests/${request.id}`, { approve })
}

async function pairPhone() {
  const { relayUrl } = await local('POST', '/devices/pairing')
  assert.ok(relayUrl.startsWith(relayBase))
  await page.goto(relayUrl)
  await page.fill('input', 'CI phone')
  await page.click('button:has-text("Pair")')
  await answerPairing(true)
  await page.waitForSelector('text=What do you want to build?')
}

async function restartRelay() {
  // Earlier tunnel failures can fill this address's connection budget on fast runners.
  const freshPort = await freePort()
  await start('dist/relay/server.mjs', { RELAY_PORT: String(freshPort), RELAY_DB: USAGE_DB, RELAY_USAGE_TOKEN: 'usage-token' }, 'Savor relay listening')
  relayBase = `http://127.0.0.1:${freshPort}`
  await local('PUT', '/relay', { url: relayBase, enabled: true })
  await until(async () => (await local('GET', '/relay')).state === 'online')
}

export { ROOT, TMP, TAP, USAGE_DB, children, browser, page, daemonBase, relayBase, token, freePort, start, call, local, HANDSHAKE_MS, socket, relayId, bothAlive, until, setupRelay, setup, answerPairing, pairPhone, restartRelay }
