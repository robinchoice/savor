import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { TMP, PROJECT, ROOT, page, browser, base, api, until, pairDevice, setupProject } from './e2e.mjs'

before(setupProject)

test('paired phone drives isolated native previews and returns to the web preview', async t => {
  const project = (await api('GET', '/projects')).body.find(p => p.path === PROJECT)
  const thread = (await api('POST', '/projects/' + project.id + '/threads', { text: 'mobile' })).body
  const route = '/projects/' + project.id + '/threads/' + thread.id
  const url = base + '/#/p/' + project.id + '/t/' + thread.id
  const cookie = await pairDevice('Phone')
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'en-US' })
  await phone.context().addCookies([{ url: base, name: 'savor_device', value: cookie.split('=')[1] }])
  await phone.goto(url)
  await page.goto(url)
  for (const p of [page, phone]) {
    p.setDefaultTimeout(20000)
    await p.click('.modes [title="Browser"]')
  }
  const fixture = path.join(TMP, 'tools')
  fs.mkdirSync(fixture)
  const frames = await browser.newPage({ viewport: { width: 540, height: 960 } })
  for (const color of ['red', 'blue']) {
    await frames.setContent('<body style="background:' + color + '">Test</body>')
    await frames.screenshot({ path: path.join(fixture, color) + '.png' })
  }
  const log = path.join(fixture, 'calls')
  const exe = (name, body) => {
    const file = path.join(fixture, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '#!/bin/sh\nset -eu\necho "$(basename "$0") $*" >> "$HOME/calls"\n' + body + '\n', { mode: 0o755 })
  }
  exe('build', 'cp Main.java "$HOME/color"')
  exe('cmdline-tools/latest/bin/avdmanager', 'echo "$4" > "$HOME/avd"')
  exe('emulator/emulator', 'exec sleep 60')
  exe('platform-tools/adb', `case "$3" in
    get-state) echo device;;
    install) echo Success;;
    emu) cat "$HOME/avd";;
    shell) echo 1;;
    exec-out) cat "$HOME/$(cat "$HOME/color").png";;
  esac`)
  exe('xcrun', `case "$2" in
    list) echo '{"runtimes":[{"isAvailable":true,"identifier":"com.apple.CoreSimulator.SimRuntime.iOS-18-3"}]}';;
    create) echo 11111111-1111-4111-8111-111111111111;;
    io) cat "$HOME/$(cat "$HOME/color").png";;
  esac`)
  exe('idb_companion', 'touch "$4"; exec sleep 60')
  exe('idb', 'exit 0')
  let dir
  await page.exposeFunction('fileRead', name => fs.readFileSync(path.join(dir, name), 'utf8'))
  await page.exposeFunction('writeCommand', text => {
    fs.writeFileSync(path.join(dir, 'tmp'), text)
    fs.renameSync(path.join(dir, 'tmp'), path.join(dir, 'command.json'))
  })
  await page.addInitScript(() => {
    window.showDirectoryPicker = async () => ({ getFileHandle: async name => ({
      getFile: async () => ({ text: () => window.fileRead(name) }),
      createWritable: async () => ({ write: window.writeCommand, close: async () => {} }),
    }) })
  })
  await page.reload()
  const source = path.join(PROJECT, 'Main.java')
  const pick = (p, target) => p.selectOption('[aria-label="Preview target"]', target)
  for (const target of ['android', 'ios']) {
    fs.writeFileSync(source, 'red')
    fs.writeFileSync(log, '')
    const calls = () => fs.readFileSync(log, 'utf8')
    const proc = spawn(process.execPath, [path.join(ROOT, 'mobile/preview.mjs'), target, path.join(fixture, 'build'), 'test.app', 'Main.java'], {
      env: { ...process.env, PATH: fixture + ':' + process.env.PATH, HOME: fixture, ANDROID_HOME: fixture }, stdio: ['ignore', 'pipe', 'inherit'],
    })
    t.after(() => proc.kill())
    dir = String((await once(proc.stdout, 'data'))[0]).trim().split(': ').at(-1)
    await page.route('**/mobile/' + target + '/host', route => route.abort(), { times: 1 })
    await pick(page, target)
    await pick(phone, target)
    await phone.waitForSelector('text=No preview host')
    const mobile = route + '/mobile/' + target
    assert.equal((await api('POST', mobile + '/host', {}, cookie)).status, 403)
    assert.equal((await api('GET', mobile, null, 'none')).status, 401)
    await page.click('text=Connect folder on test computer')
    await phone.click('text=Build & run')
    const img = phone.locator('.native-screen img')
    await img.waitFor()
    const first = await img.getAttribute('src')
    const rect = await img.boundingBox()
    assert.ok(rect.width > 100 && rect.x >= 0 && rect.x + rect.width <= 390 && rect.y + rect.height <= 844)
    const { run, revision } = (await api('GET', mobile)).body
    assert.equal((await api('GET', mobile + '?after=' + revision)).body.frame, undefined)
    assert.equal((await api('POST', mobile + '/host', { host: crypto.randomUUID(), run, status: 'live' })).status, 400)
    const other = (await api('POST', '/projects', { path: fs.mkdtempSync(path.join(TMP, 'other-')) })).body
    assert.ok(other.id)
    assert.equal((await api('GET', mobile.replace(project.id, other.id))).status, 404)
    assert.equal((await api('POST', mobile, { run, type: 'input', input: { shell: 'whoami' } })).status, 400)
    await img.tap()
    const x = rect.x + rect.width / 2
    await phone.mouse.move(x, rect.y + 120)
    await phone.mouse.down()
    await phone.mouse.move(x, rect.y + 40)
    await phone.mouse.up()
    await phone.fill('input[placeholder="Type in the app"]', 'Savor')
    await phone.click('.preview-bar button:has-text("Send")')
    await until(() => /tap \d+ \d+/.test(calls()) && /swipe \d+/.test(calls()) && /text .*Savor/.test(calls()))
    fs.unlinkSync(source)
    fs.symlinkSync(path.join(fixture, 'color'), source)
    assert.equal((await api('POST', mobile, { type: 'build', run })).status, 400)
    fs.unlinkSync(source)
    fs.writeFileSync(source, 'blue')
    await phone.click('text=Rebuild')
    await until(async () => await img.count() && await img.getAttribute('src') !== first)
    assert.equal((await api('POST', mobile, { type: 'stop', run })).status, 400)
    fs.writeFileSync(path.join(fixture, 'color'), 'missing')
    await phone.waitForSelector('text=Preview failed')
    assert.equal(await img.count(), 0)
    await phone.click('.preview-bar button:has-text("Stop")')
    await phone.waitForSelector('text=Ready to build')
    assert.equal((await api('GET', mobile)).body.frame, undefined)
    if (target === 'ios') assert.equal(calls().match(/simctl delete/g).length, 2)
    const tool = path.join(fixture, target === 'android' ? 'cmdline-tools/latest/bin/avdmanager' : 'xcrun')
    fs.writeFileSync(tool, '#!/bin/sh\nexit 1\n')
    await phone.click('text=Build & run')
    await phone.waitForSelector(target === 'android' ? 'text=Check the Android SDK' : 'text=Check Xcode')
    await phone.click('.preview-bar button:has-text("Stop")')
    await phone.waitForSelector('text=Ready to build')
    proc.kill()
    await once(proc, 'exit')
    assert.ok(!fs.existsSync(dir))
    await pick(page, 'web')
    await pick(phone, 'web')
    await phone.waitForSelector('.preview-bar input[placeholder^="http"]')
  }
})
