import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { TMP, ROOT, children, start, daemonBase, local, page, pairPhone, setup, until } from './relay.mjs'

const root = path.join(TMP, 'dev')
const folder = path.join(root, 'sample')
const moved = path.join(root, 'renamed')
const image = path.join(TMP, 'Applications', 'Savor.AppImage')
const gh = path.join(TMP, 'gh')
const mode = path.join(TMP, 'mode')
const state = () => JSON.parse(fs.readFileSync(path.join(TMP, 'home/state.json')))
const daemonEnv = { HOME: TMP, FAKE_AGENT_LOG: path.join(TMP, 'agents.log'), SAVOR_GH_BIN: gh, SAVOR_EXIT_ON_UPDATE: image, SAVOR_CLAUDE_BIN: path.join(ROOT, 'test/fake-claude.mjs') }
let id, other

// Repeat the authenticated requests the relay forwards. Never transport the owner cookie.
async function request(device, method, url, body) {
  const res = await fetch(daemonBase + '/api' + url, {
    method, headers: { 'content-type': 'application/json', 'x-savor-relay': state().relayToken, 'x-savor-device': device },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  })
  return res.status
}
const grant = () => local('PUT', '/primary-client', { id, root })
const revoke = () => local('PUT', '/primary-client', { id: null })
const version = '9.9.9'
before(async () => {
  fs.mkdirSync(folder, { recursive: true })
  fs.mkdirSync(path.dirname(image))
  fs.writeFileSync(image, 'old')
  fs.writeFileSync(mode, 'ok')
  fs.writeFileSync(gh, `#!/bin/sh
set -eu
[ "$1" = release ] || exit 1
echo "$*" >> "$HOME/releases"
mode=$(cat "$HOME/mode")
case "$2" in
  view) if [ "$mode" = mutable ]; then
          echo '{"tagName":"v9.9.9","isDraft":false,"isPrerelease":false,"isImmutable":false}'
          exit 0
        fi
        echo '{"tagName":"v9.9.9","isDraft":false,"isPrerelease":false,"isImmutable":true}' ;;
  download) [ "$mode" != offline ] && echo new > "$7/$5" ;;
  verify-asset)
    [ "$3" = v9.9.9 ] && [ "$(cat "$4")" = new ] || exit 1
    if [ "$mode" = wait ]; then
      touch "$HOME/verifying"
      while [ "$(cat "$HOME/mode")" = wait ]; do sleep 0.1; done
    fi
    [ "$mode" != tampered ] ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 })
  await setup({ daemonEnv })
  await page.addInitScript(() => {
    window.savorDesktop = {
      appInfo: async () => ({ version: '0.5.0', platform: 'darwin' }),
      checkForUpdates: async () => '0.5.1',
      installUpdate: async (version) => { window.installed = version },
      notify: () => {}, onOpen: () => {}, onUpdateReady: () => {},
    }
  })
  await pairPhone()
  ;[{ id }] = await local('GET', '/devices')
  // A second independent pairing with the same name cannot inherit the first one's grant.
  const second = await page.context().browser().newPage({ locale: 'en-US' })
  const { relayUrl } = await local('POST', '/devices/pairing')
  await second.goto(relayUrl)
  await second.fill('input', 'CI phone')
  await second.click('button:has-text("Pair")')
  await until(async () => (await local('GET', '/devices/requests')).length)
  const [req] = await local('GET', '/devices/requests')
  await local('POST', '/devices/requests/' + req.id, { approve: true })
  await until(async () => (await local('GET', '/devices')).length === 2)
  other = (await local('GET', '/devices'))[1].id
  await second.close()
})

test('only the host grants primary access and it grants neither local origin nor a terminal', async () => {
  assert.equal(await request(id, 'PUT', '/primary-client', { id, root }), 403)
  assert.equal(await request(id, 'POST', '/projects', { path: folder, confirm: folder }), 403)
  assert.deepEqual(await grant(), {})
  assert.ok((await local('PUT', '/primary-client', { id: other, root })).error)
  assert.equal(await request(id, 'GET', '/devices'), 403)
  assert.equal(await request(id, 'PATCH', '/settings', { autoUpdate: true }), 403)
  assert.equal(await request(id, 'GET', '/projects/' + state().projects[0].id + '/terminal'), 403)
  for (const [method, url] of [['POST', '/projects'], ['GET', '/server-update'], ['POST', '/server-update'], ['POST', '/restart']])
    assert.equal(await request(other, method, url, { path: folder, confirm: folder, version }), 403)
  const link = path.join(root, 'link')
  fs.symlinkSync(TMP, link)
  for (const dir of [link, TMP, root, path.join(root, '../home'), path.join(folder, '.git')])
    assert.equal(await request(id, 'POST', '/projects', { path: dir, confirm: dir }), 403)
  assert.equal(await request(id, 'POST', '/projects', { path: folder }), 400)
})

test('the Mac opens, previews a move and removes a server project after confirmation', async () => {
  await page.click('text=Projects')
  await page.getByText('Open server folder').click()
  await page.fill('input[placeholder="/path/to/project"]', folder)
  page.once('dialog', (d) => d.accept())
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await until(() => state().projects.some((p) => p.path === folder))
  const pid = state().projects.find((p) => p.path === folder).id
  const p = '/projects/' + pid
  assert.equal(await request(other, 'DELETE', p), 403)
  assert.equal(await request(other, 'POST', p + '/move', { path: moved, from: folder }), 403)
  assert.equal(await request(id, 'DELETE', p), 400)
  assert.equal(await request(id, 'POST', p + '/move', { path: moved }), 400)
  assert.equal(await request(id, 'POST', p + '/move', { path: moved, from: folder, force: true }), 400)
  await page.evaluate((id) => { location.hash = '/p/' + id + '/settings' }, pid)
  await page.getByLabel('New path').fill(moved)
  await page.getByRole('button', { name: 'Check', exact: true }).click()
  await page.waitForSelector('.move-plan')
  assert.ok(!fs.existsSync(moved))
  await page.getByRole('button', { name: 'Move', exact: true }).click()
  await until(() => fs.existsSync(moved))
  await page.getByText('The project is now at', { exact: false }).waitFor()
  await page.getByText(moved, { exact: true }).waitFor()
  page.once('dialog', (d) => d.dismiss())
  await page.getByText('Remove project').click()
  assert.ok(state().projects.some((p) => p.id === pid))
  page.once('dialog', (d) => d.accept())
  await page.getByText('Remove project').click()
  await until(async () => {
    const error = await page.locator('.page .error-text').first().textContent({ timeout: 200 }).catch(() => '')
    assert.ok(!error, error)
    return !state().projects.some((p) => p.id === pid)
  })
  assert.ok(fs.existsSync(path.join(moved, '.savor/project.json')))
})

test('separate Mac and server targets, cancellation and verification failures leave the image intact', async () => {
  await page.click('.account')
  await page.getByText('Update Mac').click()
  await page.getByText('Install and restart').click()
  await until(() => page.evaluate(() => window.installed === '0.5.1'))
  assert.ok(!fs.existsSync(path.join(TMP, 'releases')))
  page.once('dialog', (d) => d.dismiss())
  await page.getByText('Update server').click()
  await until(() => fs.existsSync(path.join(TMP, 'releases')))
  await page.click('.account-dialog button[title="Close"]')
  assert.equal(await request(id, 'POST', '/server-update', { version: '0.0.1' }), 400)
  for (const fault of ['offline', 'mutable', 'tampered']) {
    fs.writeFileSync(mode, fault)
    assert.equal(await request(id, 'POST', '/server-update', { version }), 400)
    assert.equal(fs.readFileSync(image, 'utf8'), 'old')
    assert.ok(!fs.existsSync(image + '.previous'))
  }
})

test('work started during a download blocks replacement and a second attempt', async () => {
  fs.writeFileSync(mode, 'wait')
  const result = request(id, 'POST', '/server-update', { version })
  const marker = path.join(TMP, 'verifying')
  await until(() => fs.existsSync(marker))
  const p = '/projects/' + state().projects[0].id + '/threads'
  const thread = await local('POST', p, { text: 'slow: busy' })
  const messages = async () => (await local('GET', p + '/' + thread.id)).messages
  try {
    await until(async () => (await messages()).some((m) => m.kind === 'ack'))
    fs.writeFileSync(mode, 'ok')
    assert.equal(await result, 400)
    assert.equal(await request(id, 'POST', '/server-update', { version }), 400)
    assert.equal(fs.readFileSync(image, 'utf8'), 'old')
  } finally {
    fs.writeFileSync(mode, 'ok')
    fs.writeFileSync(daemonEnv.FAKE_AGENT_LOG + '.release', 'slow: busy')
    fs.unlinkSync(marker)
  }
  await until(async () => (await messages()).some((m) => m.text === 'Echo: busy'))
})

test('revocation during verification ends open access and prevents replacement', async () => {
  fs.writeFileSync(mode, 'wait')
  const result = request(id, 'POST', '/server-update', { version }).catch(() => 0)
  await until(() => fs.existsSync(path.join(TMP, 'verifying')))
  assert.equal(await request(id, 'POST', '/server-update', { version }), 400)
  await revoke()
  fs.writeFileSync(mode, 'ok')
  assert.notEqual(await result, 200)
  assert.equal(await request(id, 'POST', '/server-update', { version }), 403)
  assert.equal(await request(id, 'POST', '/projects', { path: moved, confirm: moved }), 403)
  await until(() => !fs.readdirSync(path.dirname(image)).some((p) => p.startsWith('.savor-update-')))
  assert.equal(fs.readFileSync(image, 'utf8'), 'old')
  await page.click('.account')
  await until(async () => !(await page.getByText('Update server').count()))
  await page.click('.account-dialog button[title="Close"]')
})

test('idle update keeps the prior image, the relay reconnects after restart and the console can restore it', async () => {
  await grant()
  const daemon = children[1]
  const exited = new Promise((resolve) => daemon.once('exit', resolve))
  await page.click('.account')
  page.once('dialog', (d) => d.accept())
  await page.getByText('Update server').click()
  await until(() => daemon.exitCode !== null, 15000)
  assert.equal(await exited, 0)
  await page.getByText(/Waiting for the server to (restart|reconnect)/).waitFor()
  assert.equal(await page.evaluate(() => window.installed), '0.5.1')
  assert.equal(fs.readFileSync(image, 'utf8').trim(), 'new')
  assert.equal(fs.readFileSync(image + '.previous', 'utf8'), 'old')
  assert.ok(fs.readFileSync(path.join(TMP, 'releases'), 'utf8').trim().split('\n').every((s) => s.endsWith('--repo github.com/robinchoice/savor')))
  fs.renameSync(image + '.previous', image)
  assert.equal(fs.readFileSync(image, 'utf8'), 'old')
  await start('dist/server/index.mjs', { ...daemonEnv, SAVOR_HOME: path.join(TMP, 'home'), SAVOR_PORT: new URL(daemonBase).port }, 'Savor running')
  await revoke()
  await page.getByText('Update server').waitFor({ state: 'hidden', timeout: 15000 })
  await grant()
  await page.getByText('Update server').waitFor({ timeout: 15000 })
  await local('DELETE', '/devices/' + id)
  assert.equal(await request(id, 'GET', '/server-update'), 401)
  assert.ok(!state().primaryClient)
})
