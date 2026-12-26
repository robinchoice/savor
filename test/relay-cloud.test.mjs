import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import * as tunnel from '../shared/tunnel.ts'
import { ROOT, TMP, children, browser, relayBase, freePort, start, call, until, setupRelay } from './relay.mjs'

before(setupRelay)

test('a demo instance lets every device in with its fixed code, without asking', async () => {
  const home = path.join(TMP, 'demo')
  const base = `http://127.0.0.1:${await freePort()}`
  await start('dist/server/index.mjs', { SAVOR_HOME: home, SAVOR_PORT: new URL(base).port, SAVOR_CLAUDE_BIN: path.join(ROOT, 'test/fake-claude.mjs'), SAVOR_DEMO_PAIRING: 'demo2026' }, 'Savor running')
  const demo = call(base, JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')).token)
  await demo('PUT', '/relay', { url: relayBase, enabled: true })
  await until(async () => (await demo('GET', '/relay')).state === 'online')

  for (const name of ['Reviewer 1', 'Reviewer 2']) {
    const reviewer = await browser.newPage({ locale: 'en-US' })
    await reviewer.goto(`${relayBase}/#/rpair/${(await demo('GET', '/relay')).publicKey}/DEMO2026`)
    await reviewer.fill('input', name)
    await reviewer.click('button:has-text("Pair")')
    await reviewer.waitForSelector('.account')
    await reviewer.close()
  }
  assert.deepEqual((await demo('GET', '/devices')).map((d) => [d.name, d.terminal ?? false]), [['Reviewer 1', false], ['Reviewer 2', false]])
  assert.deepEqual(await demo('GET', '/devices/requests'), [])
})

// A cloud instance: the daemon started with SAVOR_SETUP, and its output so far. Like cloud/install.sh, the
// state it starts with holds the relay, the daemon's key and the setup code cloud/new-instance.sh put in its link.
async function startCloud(home, env = {}, base) {
  base ??= `http://127.0.0.1:${await freePort()}`
  const child = spawn(process.execPath, [path.join(ROOT, 'dist/server/index.mjs')], {
    env: { ...process.env, SAVOR_HOME: home, SAVOR_PORT: new URL(base).port, SAVOR_CLAUDE_BIN: path.join(ROOT, 'test/fake-claude.mjs'), SAVOR_SETUP: '1', ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  children.push(child)
  const daemon = { base, child, out: '' }
  child.stdout.on('data', (d) => (daemon.out += d))
  return until(() => daemon.out.includes('Savor running')).then(() => daemon)
}
async function stopCloud(cloud) {
  cloud.child.kill()
  await new Promise((resolve) => cloud.child.once('exit', resolve))
}
function provision(home, expires = Date.now() + 60_000) {
  const identity = tunnel.b64.enc(crypto.getRandomValues(new Uint8Array(32)))
  const code = 'AB12CD34EF56AB12CD34EF56AB12CD34'
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ relay: { url: relayBase, enabled: true }, identity, setupCode: { code, expires } }))
  const created = Math.floor(Date.now() / 1000) - 60
  return { code, link: `${relayBase}/#/rpair/${tunnel.b64.enc(tunnel.keypairFrom(tunnel.b64.dec(identity)).pk)}/${code}/${created}` }
}
const pairLan = (base, code, name = 'Owner laptop') =>
  fetch(`${base}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name, check: '042137' }) })

test('a setup link waits for its instance, lets the first device in as the owner once, and then says it was used', async () => {
  const home = path.join(TMP, 'cloud')
  const { code, link } = provision(home)
  const phone = await browser.newPage({ locale: 'en-US' })
  await phone.goto(link)
  await phone.waitForSelector('text=Your Savor is being set up')
  assert.match(await phone.textContent('.gate'), /About \d+ minutes left/)

  let cloud = await startCloud(home)
  await phone.goto('about:blank')
  await phone.goto(link)
  await phone.waitForSelector('text=Your Savor is ready')
  await phone.click('button:has-text("Change")')
  await phone.fill('input', 'Owner phone')
  await phone.click('button:has-text("Open Savor")')
  // Through the tunnel the owner counts as this computer, which alone gets the first-start setup.
  await phone.waitForSelector('text=Welcome to your Savor')
  await phone.close()
  const state = () => JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8'))
  assert.deepEqual(state().devices.map((d) => [d.name, d.owner]), [['Owner phone', true]])
  assert.equal(state().setupCode, undefined)
  assert.ok(!cloud.out.includes(code), 'the setup code is never logged')

  const again = await browser.newPage({ locale: 'en-US' })
  await again.goto(link)
  await again.waitForSelector('text=This link was used already')
  await again.close()
  assert.equal((await pairLan(cloud.base, code)).status, 400)

  // Even with the owner gone, the link stays spent, also across restarts.
  await stopCloud(cloud)
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ ...state(), devices: [] }))
  cloud = await startCloud(home, {}, cloud.base)
  assert.equal((await pairLan(cloud.base, code)).status, 400)
  assert.deepEqual(state().devices, [])
})

test('a device paired with the setup code has the rights of this computer, also after a restart', async () => {
  const home = path.join(TMP, 'cloud-lan')
  const { code } = provision(home)
  let cloud = await startCloud(home)
  const reply = await pairLan(cloud.base, code)
  assert.equal(reply.status, 200)
  const cookie = reply.headers.get('set-cookie').split(';')[0]
  const asOwner = (method, p) => fetch(`${cloud.base}/api${p}`, { method, headers: { cookie, 'content-type': 'application/json' } })
  assert.equal((await (await asOwner('GET', '/me')).json()).origin, 'local')
  for (const method of ['POST', 'DELETE']) assert.equal((await asOwner(method, '/astra')).status, 403)
  const listed = await asOwner('GET', '/devices')
  assert.equal(listed.status, 200)
  assert.deepEqual((await listed.json()).map((d) => [d.name, d.via, d.owner]), [['Owner laptop', 'lan', true]])

  await stopCloud(cloud)
  cloud = await startCloud(home, {}, cloud.base)
  assert.equal((await (await asOwner('GET', '/me')).json()).origin, 'local')
})

test('the owner of a cloud instance signs Claude Code and GitHub in from the setup and starts with a repository', async () => {
  const home = path.join(TMP, 'cloud-signin')
  const { code } = provision(home)
  const file = path.join(home, 'state.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), projectsDir: path.join(home, 'projects') }))
  const missing = path.join(home, 'missing')
  const cloud = await startCloud(home, {
    FAKE_CLAUDE_LOGIN: path.join(home, 'claude-login'),
    SAVOR_GH_BIN: path.join(ROOT, 'test/fake-gh.mjs'),
    FAKE_GH_LOGIN: path.join(home, 'gh-login'),
    ...Object.fromEntries(['CODEX', 'OPENCODE'].map((a) => [`SAVOR_${a}_BIN`, missing])),
  })
  const [name, value] = (await pairLan(cloud.base, code)).headers.get('set-cookie').split(';')[0].split('=')
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 } })
  await context.addCookies([{ name, value, url: cloud.base }])
  const phone = await context.newPage()
  await phone.goto(cloud.base)

  // Only installed agents show; nothing goes on before one is signed in.
  await phone.waitForSelector('text=Welcome to your Savor')
  await phone.waitForSelector('button:has-text("Sign in with Claude")')
  await phone.waitForSelector('button:has-text("Connect GitHub")')
  assert.deepEqual(await phone.locator('.setup-list .agent-status b').allTextContents(), ['Claude Code', 'GitHub'])
  assert.ok(await phone.locator('.dialog-foot button:has-text("Continue")').isDisabled())

  // Claude Code: its page opens on the phone, and the code from its end goes back to the server.
  await phone.click('button:has-text("Sign in with Claude")')
  assert.match(await phone.getAttribute('a:has-text("Open Claude\'s sign-in page")', 'href'), /^https:\/\/claude\.test\/oauth\/authorize/)
  await phone.fill('input[placeholder="Paste the code"]', 'wrong')
  await phone.click('button:has-text("Done")')
  await phone.waitForSelector("text=Login failed: That code wasn't accepted.")
  await phone.click('button:has-text("Sign in with Claude")')
  await phone.fill('input[placeholder="Paste the code"]', 'good#code')
  await phone.click('button:has-text("Done")')
  await phone.waitForSelector('.agent-status:has-text("Claude Code") >> text=Signed in')

  // GitHub: a one-time code to enter on GitHub's page, then Savor notices the sign-in on its own.
  await phone.click('button:has-text("Connect GitHub")')
  await phone.waitForSelector('.signin-code:has-text("FA4E-C0DE")')
  assert.equal(await phone.getAttribute('a:has-text("Copy code and open the page")', 'href'), 'https://github.com/login/device')
  await phone.waitForSelector('text=@octo')

  // The agent and how much it may do are one step, then the first project comes from GitHub.
  await phone.click('.dialog-foot button:has-text("Continue")')
  await phone.waitForSelector('text=Which agent should start?')
  await phone.waitForSelector('.mode-card.selected:has-text("Auto")')
  await phone.click('.dialog-foot button:has-text("Continue")')
  await phone.waitForSelector('text=Where do you want to start?')
  assert.equal(await phone.locator('text=Open any folder').count(), 0)
  await phone.click('button:has-text("Get a repository from GitHub")')
  await phone.waitForSelector('.repo-list .repo')
  assert.deepEqual(await phone.locator('.repo-list .repo b').allTextContents(), ['octo/shop', 'octo/old-site'])
  await phone.fill('input[placeholder="Search your repositories"]', 'shop')
  await phone.click('.repo:has-text("octo/shop")')
  await phone.waitForURL(/#\/p\//)
  await phone.waitForSelector('.setup-dialog', { state: 'detached' })
  const state = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(state.projects.map((p) => p.path), [path.join(home, 'projects', 'shop')])
  assert.equal(state.agent.provider, 'claude')
  assert.ok(fs.existsSync(path.join(home, 'projects', 'shop', 'README.md')))
  await context.close()
  await stopCloud(cloud)
})

test('an expired setup code lets no device in and its link says so; without SAVOR_SETUP no code works', async () => {
  const home = path.join(TMP, 'cloud-expired')
  const { code, link } = provision(home, Date.now() - 1)
  const expired = await startCloud(home)
  assert.equal((await pairLan(expired.base, code)).status, 400)
  const phone = await browser.newPage({ locale: 'en-US' })
  await phone.goto(link)
  await phone.waitForSelector('text=This link has run out')
  await phone.close()

  const plainHome = path.join(TMP, 'cloud-plain')
  const plain = provision(plainHome)
  const cloud = await startCloud(plainHome, { SAVOR_SETUP: '' })
  assert.equal((await pairLan(cloud.base, plain.code)).status, 400)
})
