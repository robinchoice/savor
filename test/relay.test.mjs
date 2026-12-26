import { test, before } from 'node:test'
import { login } from './astra-login.mjs'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as tunnel from '../shared/tunnel.ts'
import { TMP, TAP, page, daemonBase, relayBase, token, local, socket, relayId, bothAlive, until, setup, answerPairing, pairPhone } from './relay.mjs'

before(setup)

test('state.json is readable by the owner only', () => {
  assert.equal(fs.statSync(path.join(TMP, 'home/state.json')).mode & 0o777, 0o600)
})

test('relay and daemon send a strict CSP and security headers', async () => {
  for (const base of [relayBase, daemonBase]) {
    const r = await fetch(base + '/')
    const csp = r.headers.get('content-security-policy')
    assert.match(csp, /script-src 'self'/)
    assert.match(csp, /frame-ancestors 'none'/)
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(r.headers.get('x-frame-options'), 'DENY')
  }
  const relayCsp = (await fetch(relayBase + '/')).headers.get('content-security-policy')
  assert.ok(relayCsp.includes('ws://' + new URL(relayBase).host), relayCsp)
})

test('the relay vouches for the Android app (Trusted Web Activity)', async () => {
  const r = await fetch(relayBase + '/.well-known/assetlinks.json')
  assert.equal(r.headers.get('content-type'), 'application/json')
  assert.equal((await r.json())[0].target.package_name, 'org.pleasance.savor')
})

test('malformed daemon logins do not take the relay down', async () => {
  for (const frame of [JSON.stringify({ t: 'auth', pk: '!!!', mac: '' }), JSON.stringify({ t: 'auth', pk: 42, mac: [] }), JSON.stringify({ t: 'auth', pk: tunnel.b64.enc(new Uint8Array(32)), mac: 'AAAA' }), 'not json', '[]']) {
    const ws = socket(relayBase.replace('http', 'ws') + '/daemon')
    ws.addEventListener('message', () => ws.send(frame), { once: true })
    assert.equal(await ws.closed, frame === '[]' || frame === 'not json' ? 4400 : 4401)
  }
  const silent = socket(relayBase.replace('http', 'ws') + '/daemon')
  assert.equal(await silent.closed, 4408, 'unauthenticated daemon sockets time out')
  await bothAlive()
})

test('malformed handshakes do not take the daemon down', async () => {
  await local('POST', '/devices/pairing') // an open pairing window, as when a QR code is shown
  const id = await relayId()
  const hellos = [
    { type: 'hello', mode: 'pair', e: 'AAAA' },
    { type: 'hello', mode: 'pair', e: 42 },
    { type: 'hello', mode: 'session', e: 'AAAA', device: 'BBBB' },
    { type: 'hello', mode: 'session', e: tunnel.b64.enc(tunnel.keypair().pk), device: '!!!' },
    'not json',
  ]
  for (const hello of hellos) {
    const ws = socket(relayBase.replace('http', 'ws') + '/connect?id=' + id)
    await ws.opened
    ws.send(typeof hello === 'string' ? hello : JSON.stringify(hello))
    await ws.closed
  }
  await bothAlive()
})

test('pairing refuses a device key that is not a key', async () => {
  const { code } = await local('POST', '/devices/pairing')
  const daemonPk = tunnel.b64.dec((await local('GET', '/relay')).publicKey)
  const ws = socket(relayBase.replace('http', 'ws') + '/connect?id=' + (await relayId()))
  const pairing = tunnel.devicePairing(daemonPk, code)
  await ws.opened
  const welcome = new Promise((resolve) => ws.addEventListener('message', (m) => resolve(JSON.parse(m.data)), { once: true }))
  ws.send(JSON.stringify(pairing.hello))
  const { channel } = pairing.finish(await welcome)
  const reply = new Promise((resolve) => ws.addEventListener('message', (m) => resolve(String(m.data)), { once: true }))
  ws.send(channel.seal({ name: 'bad key', device: 'AAAA' }))
  assert.equal(JSON.parse(await reply).error, 'bad handshake')
  assert.deepEqual(await local('GET', '/devices'), [])
  await bothAlive()
})

test('a wrong pairing code is rejected', async () => {
  const { relayUrl } = await local('POST', '/devices/pairing')
  await page.goto(relayUrl.replace(/\/[0-9A-F]+$/, '/0000000000'))
  await page.click('button:has-text("Pair")')
  await page.waitForSelector('text=Pairing code invalid or expired.')
})

test('a pairing declined on the computer adds no device', async () => {
  const { relayUrl } = await local('POST', '/devices/pairing')
  await page.goto(relayUrl)
  await page.fill('input', 'CI stranger')
  await page.click('button:has-text("Pair")')
  await answerPairing(false)
  await page.waitForSelector('text=Pairing was not allowed on your computer.')
  assert.deepEqual(await local('GET', '/devices'), [])
})

test('pair through the relay and work on the project remotely', async () => {
  await pairPhone()
  await page.fill('.composer textarea', 'hello through the relay')
  await page.keyboard.press('Enter')
  await page.waitForSelector('text=Echo: hello through the relay')

  const devices = await local('GET', '/devices')
  assert.deepEqual(
    devices.map((d) => [d.name, d.via]),
    [['CI phone', 'relay']],
  )
  assert.equal(await page.locator('.account svg').count(), 1, 'account shows a remote device')
  const key = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const open = indexedDB.open('savor', 1)
        open.onsuccess = () => {
          const get = open.result.transaction('keys').objectStore('keys').get('device')
          get.onsuccess = () => resolve({ webcrypto: get.result.privateKey instanceof CryptoKey, extractable: get.result.privateKey?.extractable, raw: 'sk' in get.result })
        }
      }),
  )
  assert.deepEqual(key, { webcrypto: true, extractable: false, raw: false }, 'the device key cannot be read out')
  assert.deepEqual(Object.keys(JSON.parse(await page.evaluate(() => localStorage.getItem('savor-remote')))).sort(), ['daemonPk', 'host', 'name'], 'only public pairing metadata in localStorage')

  await login(() => local('POST', '/astra'))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.click('.quick-btn')
  await page.click('.quick-models button:has-text("Astra")')
  await page.waitForSelector('.quick-models:has-text("Usage limits apply")')
  assert.equal(await page.locator('.quick-models button').count(), 2)
  assert.equal(await page.locator('.quick-models details').count(), 0)
  await page.fill('.composer textarea', 'remote pilot')
  await page.click('.composer button.send:not(.stop)')
  await page.waitForSelector('.msg.fast-lane >> text=Pilot remote pilot')
  await page.click('.quick-models button:has-text("Sonnet")')
  await page.click('.quick-btn')
  await page.setViewportSize({ width: 1400, height: 900 })
  assert.equal((await local('GET', '/astra')).stats.direct, 1)
  await local('DELETE', '/astra')
  const tapped = fs.readFileSync(TAP, 'utf8')
  assert.ok(tapped.length > 1000, 'traffic went through the relay')
  for (const plain of ['remote pilot', 'hello through the relay', 'Echo:', 'Fake agent test', token]) assert.ok(!tapped.includes(plain), `relay saw "${plain}"`)
})

test('a paired device sets and applies the default model without permission controls', async () => {
  const [, pid, tid] = page.url().match(/#\/p\/(\w+)\/t\/(\w+)/)
  const thread = `/projects/${pid}/threads/${tid}`
  const before = (await local('GET', thread)).thread.agent
  await page.click('.account')
  await page.click('.account-dialog summary:has-text("Agents")')
  await page.click('.account-dialog .agent-btn')
  assert.equal(await page.locator('.account-dialog .agent-menu [role=radio]').count(), 0)
  await page.click('.account-dialog .ap-model:has-text("Haiku")')
  await until(async () => (await local('GET', '/agent')).model === 'fake-haiku')
  const apply = page.getByText('Apply model to all projects and open conversations')
  page.once('dialog', (d) => d.dismiss())
  await apply.click()
  assert.deepEqual((await local('GET', thread)).thread.agent, before)
  await page.evaluate(() => {
    const stringify = JSON.stringify
    JSON.stringify = (value, ...args) => {
      if (value?.apply === true) {
        JSON.stringify = stringify
        value.permissionMode = 'bypassPermissions'
      }
      return stringify(value, ...args)
    }
  })
  page.once('dialog', (d) => d.accept())
  await apply.click()
  await page.waitForSelector('.account-dialog .error-text:has-text("Only the provider and model")')
  assert.deepEqual((await local('GET', thread)).thread.agent, before)
  page.once('dialog', (d) => d.accept())
  await apply.click()
  await page.waitForSelector('.account-dialog [role=status]:has-text("Open conversations 1")')
  assert.deepEqual((await local('GET', thread)).thread.agent, { ...before, model: 'fake-haiku' })
  assert.equal((await local('GET', '/projects'))[0].agent.model, 'fake-haiku')
  await page.click('.account-dialog >> text=Done')
})

test('twenty phone photos go through the relay in one message, and a reply too large for the relay leaves the connection up', async () => {
  // A 12-megapixel photo, several MB like the ones from a phone.
  const photo = Buffer.from(
    await page.evaluate(async () => {
      const noise = document.createElement('canvas')
      noise.width = 672
      noise.height = 504
      const pixels = noise.getContext('2d').createImageData(noise.width, noise.height)
      for (let i = 0; i < pixels.data.length; i += 65536) crypto.getRandomValues(pixels.data.subarray(i, i + 65536))
      for (let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255
      noise.getContext('2d').putImageData(pixels, 0, 0)
      const canvas = document.createElement('canvas')
      canvas.width = 4032
      canvas.height = 3024
      canvas.getContext('2d').drawImage(noise, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.95))
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let bin = ''
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(bin)
    }),
    'base64',
  )
  assert.ok(photo.length > 3 * 1024 * 1024, `the test photo has ${photo.length} bytes`)
  const photos = Array.from({ length: 20 }, (_, i) => path.join(TMP, `IMG_00${String(i).padStart(2, '0')}.JPG`))
  for (const file of photos) fs.writeFileSync(file, photo)
  await page.setInputFiles('.composer input[type=file]', photos)
  await page.waitForFunction(() => document.querySelectorAll('.composer .thumb').length === 20)
  await page.fill('.composer textarea', 'twenty photos')
  await page.keyboard.press('Enter')
  await page.waitForSelector('text=Echo: twenty photos', { timeout: 30_000 })
  const [, pid, tid] = page.url().match(/#\/p\/(\w+)\/t\/(\w+)/)
  const t = `/projects/${pid}/threads/${tid}`
  const sent = (await local('GET', t)).messages.findLast((m) => m.kind === 'user')
  assert.equal(sent.images.length, 20)
  for (const name of sent.images) {
    assert.match(name, /-IMG_00\d\d\.jpg$/)
    const r = await fetch(`${daemonBase}/api${t}/attachments/${name}`, { headers: { cookie: `savor_token=${token}` } })
    const size = (await r.arrayBuffer()).byteLength
    assert.ok(size < 1024 * 1024, `${name} was made smaller (${size} bytes)`)
  }

  // An attachment that only fits the daemon's limit: the device's request for it gets an error, nothing else breaks.
  await page.evaluate(() => {
    window.lostConnection = false
    new MutationObserver(() => (window.lostConnection ||= !!document.querySelector('.link-banner'))).observe(document.body, { subtree: true, childList: true })
  })
  const big = `data:image/png;base64,${crypto.randomBytes(20 * 1024 * 1024).toString('base64')}`
  await local('POST', `${t}/messages`, { text: 'a huge image', attachments: [{ name: 'huge.png', dataUrl: big }] })
  await page.waitForSelector('text=Echo: a huge image', { timeout: 30_000 })
  await page.fill('.composer textarea', 'still connected')
  await page.keyboard.press('Enter')
  await page.waitForSelector('text=Echo: still connected')
  assert.equal((await local('GET', '/relay')).state, 'online')
  assert.equal(await page.evaluate(() => window.lostConnection), false)
})

test('the live preview streams through the tunnel', async () => {
  await page.click('.modes [title="Browser"]')
  await page.fill('.preview-bar input', relayBase + '/healthz')
  assert.equal(await page.inputValue('.preview-bar input'), relayBase + '/healthz')
  await page.keyboard.press('Enter')
  await page.waitForSelector('img.screen')
  assert.match(await page.getAttribute('img.screen', 'src'), /^data:image\/jpeg;base64,/)
})

test("regression: the account dialog's sender overlaps its footer buttons on a phone", async () => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.click('.account')
  const forget = await page.locator('.account-dialog button:has-text("Forget this computer")').boundingBox()
  for (const part of ['a', '.band']) {
    const box = await page.locator(`.account-dialog .absender ${part}`).boundingBox()
    assert.ok(box.y + box.height <= forget.y || box.x + box.width <= forget.x, `the sender's ${part} overlaps the footer buttons on a phone`)
  }
  await page.click('.account-dialog >> text=Done')
  await page.setViewportSize({ width: 1400, height: 900 })
})

test('remote devices can create projects in the projects folder but cannot manage devices or open other folders', async () => {
  await page.click('.account')
  assert.equal(await page.locator('text=Devices & remote access').count(), 0)
  assert.equal(await page.locator('text=Forget this computer').count(), 1)
  await page.click('.account-dialog >> text=Done')
  await page.click('text=Projects')
  await page.waitForSelector('text=Your projects')
  assert.equal(await page.locator('text=Start new project').count(), 1)
  assert.equal(await page.locator('text=Open any folder').count(), 0)
  await page.click('text=Start new project')
  assert.equal(await page.locator('text=Change folder').count(), 0)
  await page.click('.project-type:has-text("Academic writing")')
  await page.fill('input[placeholder="Name of the new project"]', 'Relay Thesis')
  await page.click('button:has-text("Next")')
  await page.click('.type-form button:has-text("Create project")')
  // The new project opens on its own page once its setup is done.
  await until(async () => (await local('GET', '/projects')).some((p) => p.name === 'Relay Thesis'))
  const thesis = (await local('GET', '/projects')).find((p) => p.name === 'Relay Thesis')
  await page.waitForURL(new RegExp(`#/p/${thesis.id}$`))
  await page.waitForSelector('.study-work:has-text("Manuscript")')
  assert.equal(thesis.path, path.join(TMP, 'relay-thesis'))
  assert.equal(thesis.type, 'academic-writing')
  assert.match((await local('GET', `/projects/${thesis.id}/role`)).role, /This project is a piece of academic writing/)
  assert.ok((await local('GET', `/projects/${thesis.id}/workflows`)).every((w) => w.origin === 'remote'))
  await local('DELETE', `/projects/${thesis.id}`)
})
