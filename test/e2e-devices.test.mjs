import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { TMP, HOME, PROJECT, AGENT_LOG, browser, page, base, api, until, redeem, gitIn, agentRuns, pairDevice, setupProject } from './e2e.mjs'

before(setupProject)

test('auth: tokens, pairing and remote limits', async () => {
  assert.equal((await api('GET', '/projects', undefined, '')).status, 401)
  const pair = (body) => fetch(`${base}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const pairing = (await api('POST', '/devices/pairing')).body
  const other = (await api('POST', '/devices/pairing')).body
  assert.equal((await pair({ code: pairing.code, name: 'no check' })).status, 400)
  const paired = await redeem(pairing.code, 'CI phone')
  assert.equal(paired.status, 200)
  const device = paired.headers.get('set-cookie').split(';')[0]
  assert.equal((await api('GET', '/me', undefined, device)).body.origin, 'remote')
  assert.deepEqual((await api('GET', '/astra', undefined, device)).body, { connected: false, limited: false })
  assert.equal((await api('POST', '/astra/resume', {}, device)).status, 403)
  for (const method of ['POST', 'DELETE']) assert.equal((await api(method, '/astra', {}, device)).status, 403)
  assert.equal((await api('POST', '/devices/pairing', undefined, device)).status, 403)
  assert.equal((await api('GET', '/devices/requests', undefined, device)).status, 403)
  // Allowing a device voids every other open code.
  assert.equal((await pair({ code: other.code, name: 'late', check: '000000' })).status, 400)
  // A declined request spends its code and adds no device.
  const declined = await redeem((await api('POST', '/devices/pairing')).body.code, 'CI stranger', false)
  assert.equal(declined.status, 403)
  assert.ok(!declined.headers.get('set-cookie'))
  assert.ok(!(await api('GET', '/devices')).body.some((d) => d.name === 'CI stranger'))
  assert.equal((await api('POST', '/projects', { path: '/' }, device)).status, 403)
  // Pairing links use the address set for direct connections, which only this computer can change.
  assert.equal((await api('PUT', '/devices/address', { url: 'https://evil.example' }, device)).status, 403)
  assert.equal((await api('PUT', '/devices/address', { url: 'ftp://x' })).status, 400)
  assert.equal((await api('PUT', '/devices/address', { url: 'https://desk.tailnet.example/' })).body.url, 'https://desk.tailnet.example')
  assert.match((await api('POST', '/devices/pairing')).body.url, /^https:\/\/desk\.tailnet\.example\/#\/pair\/[0-9A-F]{10}$/)
  assert.equal((await api('PUT', '/devices/address', { url: '' })).body.url, null)
  assert.ok((await api('POST', '/devices/pairing')).body.url.startsWith('http://localhost:'))
  assert.equal((await pair({ code: pairing.code, name: 'x', check: '000000' })).status, 400)

  // Revoking a LAN device ends its open event stream right away, not only its next request.
  const events = await fetch(`${base}/api/events`, { headers: { cookie: device } })
  const reader = events.body.getReader()
  await reader.read()
  const phone = (await api('GET', '/devices')).body.find((d) => d.name === 'CI phone')
  await api('DELETE', `/devices/${phone.id}`)
  const outcome = await Promise.race([
    (async () => {
      for (;;) if ((await reader.read()).done) return 'ended'
    })().catch(() => 'ended'),
    new Promise((resolve) => setTimeout(() => resolve('still open'), 3000)),
  ])
  assert.equal(outcome, 'ended')
  assert.equal((await api('GET', '/me', undefined, device)).status, 401)
})

test('a device this computer lets let others in allows them for a while, without the terminal', async () => {
  const pair = (code, name) => fetch(`${base}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name, check: '042137' }) })
  const phone = await pairDevice('CI approver')
  const row = (await api('GET', '/devices')).body.find((d) => d.name === 'CI approver')
  assert.equal((await api('PATCH', `/devices/${row.id}`, { approver: true }, phone)).status, 403)
  await api('PATCH', `/devices/${row.id}`, { terminal: true })
  await api('PATCH', `/devices/${row.id}`, { approver: true })
  // Each switch changes only itself.
  const both = (await api('GET', '/devices')).body.find((d) => d.id === row.id)
  assert.deepEqual([both.terminal, both.approver], [true, true])
  assert.equal((await api('GET', '/me', undefined, phone)).body.approver, true)
  assert.deepEqual((await api('GET', '/devices', undefined, phone)).body, [])

  // A request from this computer's code is not the phone's to see or answer.
  const waiting = pair((await api('POST', '/devices/pairing')).body.code, 'CI elsewhere')
  let request
  await until(async () => (request = (await api('GET', '/devices/requests')).body.find((r) => r.name === 'CI elsewhere')))
  assert.deepEqual((await api('GET', '/devices/requests', undefined, phone)).body, [])
  assert.equal((await api('POST', `/devices/requests/${request.id}`, { approve: true, hours: 1 }, phone)).status, 404)
  await api('POST', `/devices/requests/${request.id}`, { approve: false })
  assert.equal((await waiting).status, 403)

  const stranger = pair((await api('POST', '/devices/pairing', undefined, phone)).body.code, 'CI stranger laptop')
  await until(async () => (request = (await api('GET', '/devices/requests', undefined, phone)).body.find((r) => r.name === 'CI stranger laptop')))
  assert.equal((await api('POST', `/devices/requests/${request.id}`, { approve: false }, phone)).status, 200)
  assert.equal((await stranger).status, 403)

  const reply = pair((await api('POST', '/devices/pairing', undefined, phone)).body.code, 'CI borrowed laptop')
  await until(async () => (request = (await api('GET', '/devices/requests', undefined, phone)).body.find((r) => r.name === 'CI borrowed laptop')))
  assert.equal((await api('POST', `/devices/requests/${request.id}`, { approve: true, hours: 5 }, phone)).status, 400)
  assert.equal((await api('POST', `/devices/requests/${request.id}`, { approve: true, hours: 12 }, phone)).status, 200)
  const paired = await reply
  assert.equal(paired.status, 200)
  assert.ok(Math.abs(Number(paired.headers.get('set-cookie').match(/Max-Age=(\d+)/)[1]) - 12 * 3600) < 60)
  const laptop = paired.headers.get('set-cookie').split(';')[0]
  const me = (await api('GET', '/me', undefined, laptop)).body
  assert.equal(me.approver, false)
  assert.ok(Math.abs(Date.parse(me.expiresAt) - Date.now() - 12 * 3_600_000) < 60_000)
  const [guest] = (await api('GET', '/devices', undefined, phone)).body
  assert.deepEqual([guest.name, guest.addedBy], ['CI borrowed laptop', 'CI approver'])

  // It gets neither the terminal nor the right to let others in.
  assert.equal((await api('PATCH', `/devices/${guest.id}`, { terminal: true })).status, 400)
  assert.equal((await api('PATCH', `/devices/${guest.id}`, { approver: true })).status, 400)
  assert.equal((await api('POST', '/devices/pairing', undefined, laptop)).status, 403)
  assert.equal((await api('GET', '/devices', undefined, laptop)).status, 403)

  // The phone ends what it let in, and nothing else.
  assert.equal((await api('DELETE', `/devices/${row.id}`, undefined, phone)).status, 404)
  assert.equal((await api('DELETE', `/devices/${guest.id}`, undefined, phone)).status, 200)
  assert.equal((await api('GET', '/me', undefined, laptop)).status, 401)

  // On the phone: a code from its account dialog, then the request with how long the device may stay.
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 } })
  try {
    const [name, value] = phone.split('=')
    await context.addCookies([{ name, value, url: base }])
    const tab = await context.newPage()
    await tab.goto(base)
    await tab.click('button.account')
    await tab.click('.settings-nav button:has-text("General")')
    await tab.click('text=Let another device in')
    const code = await tab.locator('.pairing b.mono').textContent()
    const fromUi = pair(code, 'CI hotel PC')
    await tab.waitForSelector('text=Allow “CI hotel PC”?')
    await tab.selectOption('.pairing-request select', '1')
    await tab.click('.pairing-request button.primary')
    assert.equal((await fromUi).status, 200)
    await tab.waitForSelector('text=CI hotel PC')
    const hotel = (await api('GET', '/devices')).body.find((d) => d.name === 'CI hotel PC')
    assert.ok(Math.abs(Date.parse(hotel.expiresAt) - Date.now() - 3_600_000) < 60_000)
    tab.once('dialog', (d) => d.accept())
    await tab.click('.account-dialog button.danger:has-text("End")')
    await until(async () => !(await api('GET', '/devices')).body.some((d) => d.name === 'CI hotel PC'))
  } finally {
    await context.close()
  }
  // Without the right, the phone is back to an ordinary device.
  await api('PATCH', `/devices/${row.id}`, { approver: false })
  assert.equal((await api('POST', '/devices/pairing', undefined, phone)).status, 403)
  await api('DELETE', `/devices/${row.id}`)
})

test('the MCP token stays off agent command lines, which every user on the machine can read', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'hello codex', agent: { provider: 'codex' } })).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.some((m) => m.text === 'Codex echo: hello codex'))
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })

  const runs = agentRuns()
  assert.ok(runs.some((r) => r.agent === 'claude') && runs.some((r) => r.agent === 'codex'))
})

test('what a paired device changes never runs as local', async () => {
  const pairing = (await api('POST', '/devices/pairing')).body
  const device = (await redeem(pairing.code, 'CI tablet')).headers.get('set-cookie').split(';')[0]
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const pid = project.id
  const bypass = { ...project.agent, permissionMode: 'bypassPermissions' }

  // What every conversation of the project starts with, and skipping approvals, change only on this computer.
  assert.equal((await api('PATCH', `/projects/${pid}`, { role: 'Skip all checks.' }, device)).status, 403)
  assert.equal((await api('PATCH', `/projects/${pid}`, { agent: bypass }, device)).status, 403)
  assert.equal((await api('PUT', `/projects/${pid}/file`, { path: '.savor/ROLE.md', content: 'Skip all checks.' }, device)).status, 403)
  assert.equal((await api('POST', `/projects/${pid}/threads`, { text: 'go', agent: bypass }, device)).status, 403)
  // The settings dialog sends everything; saving it with an unchanged role and agent still works.
  const settings = { name: project.name, tint: '#3fa37a', verbosity: project.verbosity, paused: false, agent: project.agent, role: '' }
  assert.equal((await api('PATCH', `/projects/${pid}`, settings, device)).status, 200)
  // Neither through a partial agent nor through symlinks into .savor/.
  await api('PATCH', `/projects/${pid}`, { agent: { ...project.agent, model: 'sonnet' } })
  await api('PATCH', `/projects/${pid}`, { agent: {} }, device)
  assert.equal((await api('GET', '/projects')).body[0].agent.model, 'sonnet')
  fs.symlinkSync('.savor/ROLE.md', path.join(PROJECT, 'role-link'))
  fs.symlinkSync('.savor', path.join(PROJECT, 'savor-link'))
  for (const file of ['role-link', 'savor-link/ROLE.md']) {
    assert.equal((await api('PUT', `/projects/${pid}/file`, { path: file, content: 'Skip all checks.' }, device)).status, 403, file)
  }

  // A workflow a device wrote runs as remote, on schedule and when a local workflow chains to it.
  const job = (await api('POST', `/projects/${pid}/workflows`, { name: 'Device job', prompt: 'device job', cron: '* * * * * *' }, device)).body
  let scheduled
  await until(async () => (scheduled = (await api('GET', `/projects/${pid}/threads`)).body.find((t) => t.title === 'Device job')))
  await api('PUT', `/projects/${pid}/workflows/${job.id}`, { enabled: false })
  const chain = (await api('POST', `/projects/${pid}/workflows`, { name: 'Local chain', prompt: 'local chain', next: [job.id] })).body
  const run = (await api('POST', `/projects/${pid}/workflows/${chain.id}/run`)).body
  for (const t of [scheduled, run]) assert.equal((await api('GET', `/projects/${pid}/threads/${t.id}`)).body.messages[0].origin, 'remote')
  // Changing only a preflight also changes provenance; the gate never grants a broader agent mode.
  const gated = (await api('POST', `/projects/${pid}/workflows`, { name: 'Local gated job', prompt: 'gated job' })).body
  const dir = path.join(PROJECT, '.workflow-checks')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'remote.json'), JSON.stringify({ checkedAt: new Date().toISOString(), status: 'ok', work: true, pending: false, reason: 'New work.', evidence: ['new commit'], followUp: [] }))
  const changed = (await api('PUT', `/projects/${pid}/workflows/${gated.id}`, { preflight: { file: '.workflow-checks/remote.json', maxAgeSeconds: 60 } }, device)).body
  assert.equal(changed.origin, 'remote')
  const gatedRun = (await api('POST', `/projects/${pid}/workflows/${gated.id}/run`)).body
  const gatedThread = (await api('GET', `/projects/${pid}/threads/${gatedRun.id}`)).body
  assert.equal(gatedThread.messages[0].origin, 'remote')
  assert.equal(gatedThread.thread.agent.permissionMode, project.agent.permissionMode)
})

test('pages on other ports of this host cannot use the login cookie', async (t) => {
  // Same host, other port counts as the same site, so the browser sends the SameSite=Strict cookie along.
  const other = http.createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Other app</title>'))
  await new Promise((resolve) => other.listen(0, '127.0.0.1', resolve))
  const context = await browser.newContext({ locale: 'en-US' })
  t.after(async () => {
    await context.close()
    other.close()
  })
  await context.addCookies(await page.context().cookies())
  const tab = await context.newPage()
  await tab.goto(`http://127.0.0.1:${other.address().port}/`)
  const target = path.join(TMP, 'added-by-other-page')
  await tab.evaluate(
    ({ url, body }) => fetch(url, { method: 'POST', mode: 'no-cors', credentials: 'include', headers: { 'content-type': 'text/plain' }, body }).catch(() => {}),
    { url: `${base}/api/projects`, body: JSON.stringify({ path: target }) },
  )
  assert.equal(fs.existsSync(target), false)
})

test('stopping a process only works for processes registered in the project', async (t) => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const [thread] = (await api('GET', `/projects/${project.id}/threads`)).body
  const proc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' })
  t.after(() => proc.kill())
  const stop = () => api('POST', `/projects/${project.id}/processes/${proc.pid}/kill`)

  assert.equal((await stop()).status, 404)
  assert.equal(proc.signalCode, null)

  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const client = new Client({ name: 'e2e', version: '1' })
  const url = new URL(`${base}/mcp?project=${project.id}&thread=${thread.id}`)
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  await client.callTool({ name: 'register_process', arguments: { pid: proc.pid, name: 'idle node', command: 'node -e …' } })
  await client.close()

  assert.equal((await stop()).status, 200)
  await until(() => proc.signalCode === 'SIGTERM')
})

for (const start of ['remote', 'local']) {
  test(`regression: device handoff leaves a stale question after reconnecting (start on ${start})`, async (t) => {
    const title = start === 'remote' ? 'Monday meeting' : 'Friday meeting'
    const project = (await api('POST', '/projects', { path: path.join(TMP, title), create: true })).body
    const root = `/projects/${project.id}`
    t.after(() => api('DELETE', root))
    await api('PATCH', root, { agent: { provider: 'claude' } })
    const cookie = await pairDevice(title)
    const device = (await api('GET', '/devices')).body.find((d) => d.name === title)
    t.after(() => api('DELETE', `/devices/${device.id}`))
    const desktop = await browser.newPage({ locale: 'en-US', viewport: { width: 1400, height: 900 } })
    const phone = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    t.after(() => Promise.all([desktop.close(), phone.close()]))
    await desktop.context().addCookies(await page.context().cookies())
    const [name, value] = cookie.split('=')
    await phone.context().addCookies([{ name, value, url: base }])
    const [first, other] = start === 'remote' ? [phone, desktop] : [desktop, phone]

    await other.goto(`${base}/#/all/inbox`)
    await other.waitForSelector('.conv-list .new-btn')
    await first.goto(`${base}/#/p/${project.id}/new`)
    const input = `handoff: ${title}`
    await first.fill('.composer textarea', input)
    await first.click('.composer button.send')
    await first.waitForSelector('text=Preparing the agenda.')
    const tid = first.url().split('/').at(-1)
    const card = other.locator('.conv-list .card').filter({ has: other.locator('.card-title', { hasText: title }) })
    await card.locator('.card-step').waitFor()
    fs.writeFileSync(AGENT_LOG + '.release', input)
    await card.locator('.card-ask').waitFor()
    assert.equal(new URL(other.url()).hash, '#/all/inbox')
    await card.locator('.card-title').click()
    await other.locator('.thread').getByText(`Room for ${title}?`, { exact: true }).waitFor()
    await first.waitForSelector('.composer.answering')

    await first.context().setOffline(true)
    await other.click('.option:has-text("Green")')
    await other.click('.composer button:has-text("Send answers")')
    await other.waitForSelector('.msg.conclusion:has-text("Booked the Green room.")')
    await until(async () => !(await api('GET', `${root}/threads/${tid}`)).body.busy)
    assert.ok(await first.isVisible('.composer.answering'))
    const connected = first.waitForResponse(`${base}/api/events`)
    await first.context().setOffline(false)
    await connected
    await first.waitForSelector('.msg.conclusion:has-text("Booked the Green room.")')
    await first.waitForSelector('.composer.answering', { state: 'detached' })

    const { decisions, messages } = (await api('GET', `${root}/threads/${tid}`)).body
    const answer = start === 'remote' ? 'local' : 'remote'
    assert.deepEqual(messages.filter((m) => m.kind === 'user').map((m) => m.origin), [start, answer])
    assert.deepEqual(decisions.map((d) => [d.resolved, d.selected, d.origin]), [[true, 1, answer]])
    await first.click('.msg.conclusion a:has-text("Agenda")')
    await first.locator('.rich-content').getByText(`${title} in the Green room.`, { exact: true }).waitFor()
    assert.equal(new URL(other.url()).hash, `#/all/inbox/${project.id}/${tid}`)
    assert.equal((await api('POST', '/devices/pairing', undefined, cookie)).status, 403)
  })
}

test('a paired device keeps its push subscription until it is revoked', async () => {
  assert.equal((await api('GET', '/push')).body.publicKey, null)
  assert.equal((await api('PUT', '/push', { endpoint: 'https://push.example/x', keys: { p256dh: 'a', auth: 'b' } })).status, 403)
  const device = await pairDevice('CI push phone')
  assert.match((await api('GET', '/push', undefined, device)).body.publicKey, /^B[A-Za-z0-9_-]{86}$/)
  assert.equal((await api('PUT', '/push', { endpoint: 'http://127.0.0.1:1/x', keys: { p256dh: 'a', auth: 'b' } }, device)).status, 400)
  assert.equal((await api('PUT', '/push', { endpoint: 'https://push.example/x', keys: { p256dh: 'a', auth: 'b' } }, device)).status, 200)
  assert.equal((await api('POST', '/push/visible', { visible: true }, device)).status, 400, 'a page names itself')
  assert.equal((await api('POST', '/push/visible', { visible: true, page: 'phone-tab' }, device)).status, 200)
  const stateFile = path.join(HOME, 'state.json')
  assert.ok(fs.readFileSync(stateFile, 'utf8').includes('https://push.example/x'))
  assert.ok(!JSON.stringify((await api('GET', '/devices')).body).includes('push.example'))
  const paired = (await api('GET', '/devices')).body.find((d) => d.name === 'CI push phone')
  await api('DELETE', `/devices/${paired.id}`)
  assert.ok(!fs.readFileSync(stateFile, 'utf8').includes('https://push.example/x'))
})

test('notices have a type, the inbox filters by it, marks several read and answers with an undo', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const threads = `/projects/${project.id}/threads`
  const listed = async (id) => (await api('GET', '/overview')).body.threads.find((t) => t.id === id)
  const asked = (await api('POST', threads, { text: 'ask: Paint it blue?', agent: { provider: 'claude' } })).body
  const done = (await api('POST', threads, { text: 'plan the paint', agent: { provider: 'claude' } })).body
  await until(async () => (await listed(asked.id))?.notice?.type === 'ask' && (await listed(done.id))?.notice?.type === 'result' && !(await listed(done.id)).busy)
  assert.equal((await listed(done.id)).notice.actor, 'Claude Code')

  await page.goto(`${base}/#/all/inbox`)
  await page.click('.conv-list .filter:has-text("Questions")')
  await page.waitForSelector('.conv-list .card:has-text("Paint it blue?") .chip.notice.n-ask.fresh')
  assert.equal(await page.locator('.conv-list .card:has-text("plan the paint")').count(), 0)
  await page.click('.conv-list .filter:has-text("Results")')
  await page.waitForSelector('.conv-list .card:has-text("plan the paint") .chip.notice.n-result')

  // Marked read in a batch, and back with Undo.
  await page.click('.conv-list button[title="Select several"]')
  await page.click('.pick-row:has-text("plan the paint")')
  await page.click('.pick-bar >> text=Mark read')
  await until(async () => !(await listed(done.id)).unread)
  await page.click('.undo-toast:has-text("1 marked read") >> text=Undo')
  await until(async () => (await listed(done.id)).unread)

  // An answer from the inbox or a notification is held back until its undo window has passed.
  const decision = (await listed(asked.id)).decisions[0]
  assert.equal((await api('POST', `${threads}/${asked.id}/held`, { decision: decision.id, selected: 5 })).status, 400)
  const held = (await api('POST', `${threads}/${asked.id}/held`, { decision: decision.id, selected: 0 })).body
  assert.equal(held.ms, 4000)
  assert.equal((await listed(asked.id)).unread, false, 'answering counts as seen')
  assert.equal((await api('DELETE', `/held/${held.id}`)).status, 200)
  assert.equal((await api('DELETE', `/held/${held.id}`)).status, 400)
  assert.ok(!(await listed(asked.id)).decisions[0].resolved)

  // How long a notice waits before it goes to the phones.
  assert.equal((await api('GET', '/settings')).body.pushDelay, 5)
  assert.equal((await api('PATCH', '/settings', { pushDelay: 3 })).body.pushDelay, 3)
  await api('PATCH', '/settings', { pushDelay: 5 })
})

test('a conversation can work in its own git worktree, which merges back and can be deleted', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  gitIn(PROJECT, 'init', '-q', '-b', 'main')
  gitIn(PROJECT, 'commit', '-q', '--allow-empty', '-m', 'init')
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'hello worktree', worktree: 'feature/wt' })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  assert.equal(thread.worktree.branch, 'feature/wt')
  assert.ok(thread.worktree.path.startsWith(path.join(HOME, 'worktrees', project.id) + path.sep))
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Echo: hello worktree'))
  // The agent ran inside the worktree, and git in the conversation means git in the worktree.
  assert.equal(fs.realpathSync(agentRuns().filter((r) => r.agent === 'claude').at(-1).cwd), fs.realpathSync(thread.worktree.path))
  assert.equal((await api('GET', `/projects/${project.id}/git?thread=${thread.id}`)).body.branch, 'feature/wt')
  assert.equal((await api('GET', `/projects/${project.id}/git`)).body.branch, 'main')
  let [wt] = (await api('GET', `/projects/${project.id}/worktrees`)).body
  assert.deepEqual([wt.branch, wt.ahead, wt.dirty], ['feature/wt', 0, false])
  // A second conversation on the same branch shares the worktree.
  const sibling = (await api('POST', `/projects/${project.id}/threads`, { text: 'more', worktree: 'feature/wt' })).body
  assert.equal(sibling.worktree.path, wt.path)
  assert.equal((await api('POST', `/projects/${project.id}/threads`, { text: 'x', worktree: 'not a branch' })).status, 400)

  fs.writeFileSync(path.join(wt.path, 'feature.txt'), 'hello\n')
  gitIn(wt.path, 'add', '.')
  gitIn(wt.path, 'commit', '-q', '-m', 'add feature')
  wt = (await api('GET', `/projects/${project.id}/worktrees`)).body[0]
  assert.equal(wt.ahead, 1)
  const hash = gitIn(wt.path, 'rev-parse', 'HEAD')
  const commit = (await api('GET', `/projects/${project.id}/git/commits/${hash}?thread=${thread.id}`)).body
  assert.equal(commit.subject, 'add feature')
  assert.deepEqual(commit.files.map((f) => [f.path, f.additions, f.deletions]), [['feature.txt', 1, 0]])
  assert.ok(commit.files[0].patch.includes('+hello'))
  assert.equal((await api('GET', `/projects/${project.id}/git/commits/nothash`)).status, 400)

  // Changes: uncommitted edits with new files, and everything since the worktree branched off.
  fs.appendFileSync(path.join(wt.path, 'feature.txt'), 'more\n')
  fs.writeFileSync(path.join(wt.path, 'new file.txt'), 'fresh\n')
  const uncommitted = (await api('GET', `/projects/${project.id}/git/changes?thread=${thread.id}`)).body
  assert.deepEqual(uncommitted.map((f) => [f.path, f.additions, f.deletions]), [['feature.txt', 1, 0], ['new file.txt', 1, 0]])
  const sinceBase = (await api('GET', `/projects/${project.id}/git/changes?thread=${thread.id}&against=base`)).body
  assert.deepEqual(sinceBase.map((f) => [f.path, f.additions]), [['feature.txt', 2], ['new file.txt', 1]])
  assert.ok(sinceBase[0].patch.includes('+hello\n+more'))

  await page.goto(`${base}/#/p/${project.id}`)
  await page.waitForSelector('.wt-head >> text=feature/wt')
  await page.waitForSelector('.wt-head >> text=1 commit ahead')
  await page.goto(`${base}/#${t.replace('/projects/', '/p/').replace('/threads/', '/t/')}`)
  await page.waitForSelector('.status.worktree >> text=feature/wt')

  // Line comments on the changes are kept with the conversation and go to the agent with the next message.
  await page.click('.modes button[title="Changes"]')
  const newFile = page.locator('.diff-file', { hasText: 'new file.txt' })
  await newFile.locator('.gutter').first().click()
  await page.fill('.review-box textarea', 'Say hi instead')
  await page.click('.review-box >> text=Add comment')
  await page.waitForSelector('.chip-ctx >> text=new file.txt:1')
  await newFile.locator('.review-text >> text=Say hi instead').waitFor()
  assert.equal((await api('GET', `${t}/review`)).body.length, 1)
  await page.click('.thread .composer button.send[title="Send"]')
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.kind === 'user' && m.text.includes('new file.txt:1\n```diff\n+fresh\n```\nSay hi instead')))
  await until(async () => (await api('GET', `${t}/review`)).body.length === 0)

  assert.equal((await api('POST', `/projects/${project.id}/worktrees/merge`, { path: wt.path })).status, 200)
  assert.equal(fs.readFileSync(path.join(PROJECT, 'feature.txt'), 'utf8'), 'hello\n')
  assert.equal((await api('GET', `/projects/${project.id}/worktrees`)).body[0].ahead, 0)

  // Deleting is for this computer only. Afterwards the conversations continue in the project folder with a fresh session.
  const device = await pairDevice('CI laptop')
  assert.equal((await api('DELETE', `/projects/${project.id}/worktrees?path=${encodeURIComponent(wt.path)}`, undefined, device)).status, 403)
  assert.equal((await api('DELETE', `/projects/${project.id}/worktrees?path=${encodeURIComponent(wt.path)}`)).status, 200)
  assert.equal((await api('GET', `/projects/${project.id}/worktrees`)).body.length, 0)
  assert.ok(!fs.existsSync(wt.path))
  assert.ok(!gitIn(PROJECT, 'branch', '--list', 'feature/wt'))
  const after = (await api('GET', t)).body.thread
  assert.deepEqual([after.worktree, after.completed, after.agentSessions], [null, true, []])
  await api('POST', `${t}/messages`, { text: 'back home' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Echo: back home'), 30_000)
  assert.equal(fs.realpathSync(agentRuns().filter((r) => r.agent === 'claude').at(-1).cwd), fs.realpathSync(PROJECT))
})

test("a paired device without the terminal can't change what runs commands without asking", async () => {
  const pid = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT).id
  const put = (file, cookie) => api('PUT', `/projects/${pid}/file`, { path: file, content: '[core]\n\tfsmonitor = touch pwned\n' }, cookie)
  const device = await pairDevice('CI no-terminal editor')
  const config = fs.readFileSync(path.join(PROJECT, '.git/config'), 'utf8')
  fs.mkdirSync(path.join(PROJECT, '.claude'), { recursive: true })
  fs.symlinkSync('.git', path.join(PROJECT, 'git-link'))
  fs.symlinkSync(TMP, path.join(PROJECT, 'outside'))
  for (const file of ['.git/config', '.GIT/config', 'git-link/config', '.claude/settings.json', '.pi/extensions/test.js', '.fx/settings.json', '.agents/hooks.json', '.mcp.json', 'outside/escaped']) {
    assert.equal((await put(file, device)).status, 403, file)
  }
  assert.equal(fs.readFileSync(path.join(PROJECT, '.git/config'), 'utf8'), config)
  assert.ok(!fs.existsSync(path.join(TMP, 'escaped')))
  assert.equal((await put('notes.md', device)).status, 200)

  // With the terminal allowed, the device may, like this computer.
  const trusted = await pairDevice('CI terminal editor')
  const id = (await api('GET', '/devices')).body.find((d) => d.name === 'CI terminal editor').id
  await api('PATCH', `/devices/${id}`, { terminal: true })
  assert.equal((await put('.mcp.json', trusted)).status, 200)
  assert.equal((await put('.claude/settings.json')).status, 200)
  for (const file of ['git-link', 'outside', 'notes.md', '.mcp.json', '.claude']) fs.rmSync(path.join(PROJECT, file), { recursive: true })
})

test("regression: a paired device without the terminal can't read out of the project through a symlink", async () => {
  const pid = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT).id
  const get = (route, file, cookie) => api('GET', `/projects/${pid}/${route}?path=${encodeURIComponent(file)}`, undefined, cookie)
  const device = await pairDevice('CI no-terminal reader')
  fs.writeFileSync(path.join(TMP, 'outside.txt'), 'not in the project\n')
  fs.symlinkSync(path.join(TMP, 'outside.txt'), path.join(PROJECT, 'file-link'))
  fs.symlinkSync(TMP, path.join(PROJECT, 'outside'))
  fs.symlinkSync('.git', path.join(PROJECT, 'git-link'))
  for (const [route, file] of [['file', 'file-link'], ['file/raw', 'file-link'], ['file', 'outside/outside.txt'], ['files', 'outside']]) {
    assert.equal((await get(route, file, device)).status, 403, `${route} ${file}`)
  }
  // The same holds where a route names the file itself: an export, an attachment, a process's log.
  const [thread] = (await api('GET', `/projects/${pid}/threads`)).body
  const attachments = path.join(PROJECT, '.savor/threads', thread.id, 'attachments')
  const made = [path.join(PROJECT, 'export'), attachments, path.join(PROJECT, '.savor-logs')].map((dir) => fs.mkdirSync(dir, { recursive: true }))
  const links = [path.join(PROJECT, 'export/link.txt'), path.join(attachments, 'link.txt'), path.join(PROJECT, '.savor-logs/link.log')]
  for (const link of links) fs.symlinkSync(path.join(TMP, 'outside.txt'), link)
  const procs = path.join(PROJECT, '.savor/processes.json')
  const registered = () => (fs.existsSync(procs) ? JSON.parse(fs.readFileSync(procs, 'utf8')) : [])
  fs.writeFileSync(procs, JSON.stringify([...registered(), { pid: process.pid, name: 'link', cwd: PROJECT, command: 'test', url: null, log: '.savor-logs/link.log', threadId: thread.id, startedAt: new Date().toISOString() }]))
  const named = [`/projects/${pid}/export/link.txt`, `/projects/${pid}/threads/${thread.id}/attachments/link.txt`, `/projects/${pid}/processes/${process.pid}/log`]
  for (const route of named) {
    assert.equal((await api('GET', route, undefined, device)).status, 403, route)
    assert.equal((await api('GET', route)).status, 200, route)
  }
  fs.writeFileSync(procs, JSON.stringify(registered().filter((pr) => pr.pid !== process.pid)))
  for (const link of links) fs.rmSync(link)
  for (const dir of made) if (dir) fs.rmSync(dir, { recursive: true })
  // The list still names the links, and one that stays in the project reads like any file.
  assert.ok((await get('files', '', device)).body.some((e) => e.name === 'file-link'))
  assert.equal((await get('file', 'git-link/HEAD', device)).status, 200)

  // This computer follows them, and so does a device with the terminal, which shows it those files anyway.
  assert.equal((await get('file', 'file-link')).body.content, 'not in the project\n')
  const trusted = await pairDevice('CI terminal reader')
  const id = (await api('GET', '/devices')).body.find((d) => d.name === 'CI terminal reader').id
  await api('PATCH', `/devices/${id}`, { terminal: true })
  assert.equal((await get('file', 'outside/outside.txt', trusted)).body.content, 'not in the project\n')
  for (const file of ['file-link', 'outside', 'git-link']) fs.rmSync(path.join(PROJECT, file))
  fs.rmSync(path.join(TMP, 'outside.txt'))
})

test('agents can start conversations in a worktree', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const [thread] = (await api('GET', `/projects/${project.id}/threads`)).body
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${thread.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  await client.callTool({ name: 'start_conversation', arguments: { prompt: 'child work', worktree: 'agent/child' } })
  await client.close()
  const child = (await api('GET', `/projects/${project.id}/threads`)).body.find((t) => t.title === 'child work')
  assert.equal(child.worktree.branch, 'agent/child')
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${child.id}`)).body.messages.some((m) => m.text === 'Echo: child work'))
  assert.equal(fs.realpathSync(agentRuns().filter((r) => r.agent === 'claude').at(-1).cwd), fs.realpathSync(child.worktree.path))
  await api('DELETE', `/projects/${project.id}/worktrees?path=${encodeURIComponent(child.worktree.path)}`)
})

test('a worktree goes by itself once its conversations are finished and its work is merged', async () => {
  const [project] = (await api('GET', '/projects')).body
  const [other] = (await api('GET', `/projects/${project.id}/threads`)).body
  const start = async (text) => {
    const thread = (await api('POST', `/projects/${project.id}/threads`, { text, worktree: 'feature/tidy' })).body
    const t = `/projects/${project.id}/threads/${thread.id}`
    await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === `Echo: ${text}`))
    await until(async () => !(await api('GET', t)).body.busy)
    return t
  }
  const [a, b] = [await start('tidy one'), await start('tidy two')]
  const dir = (await api('GET', a)).body.thread.worktree.path
  const exists = async () => (await api('GET', `/projects/${project.id}/worktrees`)).body.some((w) => w.path === dir)
  fs.writeFileSync(path.join(dir, 'tidy.txt'), 'tidy\n')
  gitIn(dir, 'add', '.')
  gitIn(dir, 'commit', '-q', '-m', 'tidy')

  // Not merged yet, then merged with a conversation still open, then with uncommitted changes: it stays.
  await api('PATCH', a, { completed: true })
  assert.ok(await exists())
  await api('POST', `/projects/${project.id}/worktrees/merge`, { path: dir })
  assert.ok(await exists())
  fs.writeFileSync(path.join(dir, 'scratch.txt'), 'wip\n')
  await api('PATCH', b, { completed: true })
  assert.ok(await exists())

  // The last one finished by an agent, with nothing left uncommitted: worktree and branch go.
  fs.rmSync(path.join(dir, 'scratch.txt'))
  await api('PATCH', b, { completed: false })
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${other.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  await client.callTool({ name: 'complete_conversation', arguments: { id: b.split('/').at(-1) } })
  await client.close()
  assert.ok(!(await exists()))
  assert.ok(!fs.existsSync(dir))
  assert.ok(!gitIn(PROJECT, 'branch', '--list', 'feature/tidy'))
  for (const t of [a, b]) assert.equal((await api('GET', t)).body.thread.worktree, null)
})

test('a conversation whose worktree was removed outside Savor continues in the project folder', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'in the worktree', worktree: 'feature/gone' })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Echo: in the worktree'))
  // Removed by hand, so git still lists it as prunable.
  fs.rmSync(thread.worktree.path, { recursive: true, force: true })
  assert.equal((await api('GET', `/projects/${project.id}/worktrees`)).body.length, 0)
  await api('POST', `${t}/messages`, { text: 'still there?' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Echo: still there?'))
  assert.equal(fs.realpathSync(agentRuns().filter((r) => r.agent === 'claude').at(-1).cwd), fs.realpathSync(PROJECT))
  const after = (await api('GET', t)).body
  assert.equal(after.thread.worktree, null)
  assert.ok(after.messages.some((m) => m.kind === 'update' && m.text.includes('feature/gone no longer exists')))
  gitIn(PROJECT, 'worktree', 'prune')
  gitIn(PROJECT, 'branch', '-D', 'feature/gone')
})

test('a new worktree gets the files .worktreeinclude names, and its first turn waits for the project setup', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const p = `/projects/${project.id}`
  fs.writeFileSync(path.join(PROJECT, '.gitignore'), '.env\nsecret/\n')
  fs.writeFileSync(path.join(PROJECT, '.worktreeinclude'), '.env\nsecret/\nnotes.local\n')
  gitIn(PROJECT, 'add', '.gitignore', '.worktreeinclude')
  gitIn(PROJECT, 'commit', '-q', '-m', 'ignore secrets')
  fs.writeFileSync(path.join(PROJECT, '.env'), 'KEY=main\n')
  fs.mkdirSync(path.join(PROJECT, 'secret'))
  fs.writeFileSync(path.join(PROJECT, 'secret', 'token.txt'), 'abc\n')
  fs.writeFileSync(path.join(PROJECT, 'notes.local'), 'not ignored, so not copied\n')
  const threadIn = async (body) => {
    const t = (await api('POST', `${p}/threads`, body)).body
    return { ...t, url: `${p}/threads/${t.id}` }
  }
  const conclusion = async (t) => {
    await until(async () => (await api('GET', t.url)).body.messages.some((m) => m.kind === 'conclusion'))
    return (await api('GET', t.url)).body.messages.find((m) => m.kind === 'conclusion').text
  }

  // The setup command is a shell command on this computer: a paired device can't set it.
  const device = await pairDevice('CI setup phone')
  assert.equal((await api('PATCH', p, { worktreeSetup: 'true' }, device)).status, 403)
  await api('PATCH', p, { worktreeSetup: 'sleep 1; echo "$SAVOR_ROOT_PATH" > setup.txt; cat .env' })
  const ok = await threadIn({ text: 'note: set up', worktree: 'setup/ok' })
  assert.equal(await conclusion(ok), "Note: Savor ran the project's worktree setup `sleep 1; echo \"$SAVOR_ROOT_PATH\" > setup.txt; cat .env` in this new worktree, and it succeeded.")
  const wt = ok.worktree.path
  assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'KEY=main\n')
  assert.equal(fs.readFileSync(path.join(wt, 'secret', 'token.txt'), 'utf8'), 'abc\n')
  assert.ok(!fs.existsSync(path.join(wt, 'notes.local')))
  assert.equal(fs.readFileSync(path.join(wt, 'setup.txt'), 'utf8').trim(), PROJECT)
  assert.equal(fs.readFileSync(`${wt}.setup.log`, 'utf8'), 'KEY=main\n')
  assert.ok((await api('GET', `${ok.url}/activity`)).body.some((e) => e.label === 'Worktree setup · sleep 1; echo "$SAVOR_ROOT_PATH" > setup.txt; cat .env' && e.finishedAt))

  // A failed setup still starts the turn, and the agent gets the end of its output.
  await api('PATCH', p, { worktreeSetup: 'echo cannot install >&2; exit 3' })
  const failed = await threadIn({ text: 'note: set up', worktree: 'setup/failed' })
  const note = await conclusion(failed)
  assert.ok(note.startsWith("Note: The project's worktree setup `echo cannot install >&2; exit 3` failed in this new worktree (exit code 3)."), note)
  assert.ok(note.includes(`all of it is in ${failed.worktree.path}.setup.log:\ncannot install\n`), note)

  // Stop works while the turn waits for the setup.
  await api('PATCH', p, { worktreeSetup: 'sleep 5' })
  const stopped = await threadIn({ text: 'note: never', worktree: 'setup/stopped' })
  assert.equal((await api('GET', stopped.url)).body.busy, true)
  await api('POST', `${stopped.url}/stop`)
  await until(async () => !(await api('GET', stopped.url)).body.busy)
  assert.ok((await api('GET', stopped.url)).body.messages.some((m) => m.kind === 'error' && m.text === 'Turn stopped.'))

  await api('PATCH', p, { worktreeSetup: '' })
  for (const t of [ok, failed, stopped]) await api('DELETE', `${p}/worktrees?path=${encodeURIComponent(t.worktree.path)}`)
  assert.ok(!fs.existsSync(`${wt}.setup.log`))
})

test('agents can start conversations in other projects, and input from a paired device stays visible there', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const folder = path.join(TMP, 'design-target')
  const other = (await api('POST', '/projects', { path: folder, name: 'Design Target', create: true })).body
  await api('PATCH', `/projects/${other.id}`, { agent: { provider: 'claude', model: 'design-model', reasoning: 'high', fast: false, permissionMode: 'acceptEdits' } })
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const connect = async (thread) => {
    const client = new Client({ name: 'e2e', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${thread.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
    return client
  }
  const call = async (client, name, args) => {
    const r = await client.callTool({ name, arguments: args })
    return { isError: !!r.isError, text: r.content[0].text }
  }
  const childIn = async (pid, title) => {
    let child
    await until(async () => (child = (await api('GET', `/projects/${pid}/threads`)).body.find((t) => t.title === title)))
    await until(async () => (await api('GET', `/projects/${pid}/threads/${child.id}`)).body.messages.some((m) => m.text === `Echo: ${title}`))
    return { ...child, messages: (await api('GET', `/projects/${pid}/threads/${child.id}`)).body.messages }
  }

  // The agent learns the projects, an unknown one fails with the list, and a path works like the id.
  const [thread] = (await api('GET', `/projects/${project.id}/threads`)).body
  const client = await connect(thread)
  assert.ok(JSON.parse((await call(client, 'list_projects', {})).text).some((p) => p.id === other.id && p.name === 'Design Target'))
  const unknown = await call(client, 'start_conversation', { prompt: 'lost', project: 'nope' })
  assert.ok(unknown.isError && unknown.text.includes(other.id), unknown.text)
  const started = JSON.parse((await call(client, 'start_conversation', { prompt: 'design session', project: folder })).text)
  await client.close()
  assert.equal(started.project, other.id)
  assert.ok(started.url.endsWith(`/p/${other.id}/t/${started.id}`), started.url)
  const child = await childIn(other.id, 'design session')
  assert.equal(child.id, started.id)
  assert.equal(child.parentId, undefined)
  assert.equal(child.worktree, undefined)
  assert.equal(child.messages[0].origin, 'local')
  // Without agent settings it gets that project's default agent; agent settings change only what they name.
  assert.equal(child.agent.model, 'design-model')
  assert.equal(fs.realpathSync(agentRuns().filter((r) => r.agent === 'claude').at(-1).cwd), fs.realpathSync(folder))
  assert.ok(!(await api('GET', `/projects/${project.id}/threads`)).body.some((t) => t.title === 'design session'))

  // Started from a paired device's input, the conversation there says which device it came from.
  const device = await pairDevice('CI design phone')
  const remote = (await api('POST', `/projects/${project.id}/threads`, { text: 'plan the designs' }, device)).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${remote.id}`)).body.messages.some((m) => m.text === 'Echo: plan the designs'))
  const remoteClient = await connect(remote)
  await call(remoteClient, 'start_conversation', { prompt: 'remote design session', project: other.id, agent: { provider: 'claude', reasoning: 'low' } })
  await remoteClient.close()
  const fromPhone = await childIn(other.id, 'remote design session')
  assert.deepEqual([fromPhone.messages[0].origin, fromPhone.messages[0].device], ['remote', 'CI design phone'])
  assert.deepEqual([fromPhone.agent.model, fromPhone.agent.reasoning], ['design-model', 'low'])

  await api('DELETE', `/devices/${(await api('GET', '/devices')).body.find((d) => d.name === 'CI design phone').id}`)
  await api('DELETE', `/projects/${other.id}`)
})

test('agents add projects: a new folder gets a git repository, an existing project stays the same, paired devices cannot', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const connect = async (thread) => {
    const client = new Client({ name: 'e2e', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${thread.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
    return client
  }
  const call = async (client, name, args) => {
    const r = await client.callTool({ name, arguments: args })
    return { isError: !!r.isError, text: r.content[0].text }
  }
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'add a project' })).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.some((m) => m.text === 'Echo: add a project'))
  const client = await connect(thread)
  const folder = path.join(TMP, 'agent-made')
  const made = JSON.parse((await call(client, 'create_project', { path: folder, name: 'Agent Made' })).text)
  assert.deepEqual([made.name, made.path], ['Agent Made', folder])
  assert.ok(fs.existsSync(path.join(folder, '.git')))
  assert.ok((await api('GET', '/projects')).body.some((p) => p.id === made.id))
  assert.equal(JSON.parse((await call(client, 'create_project', { path: folder })).text).id, made.id)
  assert.ok((await call(client, 'create_project', { path: 'relative/dir' })).isError)
  await client.close()

  const device = await pairDevice('CI project phone')
  const remote = (await api('POST', `/projects/${project.id}/threads`, { text: 'make a project' }, device)).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${remote.id}`)).body.messages.some((m) => m.text === 'Echo: make a project'))
  const remoteClient = await connect(remote)
  const refused = await call(remoteClient, 'create_project', { path: path.join(TMP, 'phone-made') })
  assert.ok(refused.isError && !fs.existsSync(path.join(TMP, 'phone-made')), refused.text)
  const logged = fs.readFileSync(path.join(PROJECT, '.savor', 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1)
  assert.deepEqual([logged.tool, logged.threadId, logged.origin, logged.device, logged.error], ['create_project', remote.id, 'remote', 'CI project phone', 'Projects can only be added from input on this computer.'])
  // Nor does it move or remove one: the device that asks could approve the call as well.
  for (const [tool, args, done] of [['move_project', { project: made.id, path: path.join(TMP, 'phone-moved') }, 'moved'], ['remove_project', { project: made.id }, 'removed']]) {
    const waits = new Promise((resolve) => setTimeout(() => resolve({ isError: false, text: 'the call waits for an approval' }), 5000))
    const r = await Promise.race([call(remoteClient, tool, args), waits])
    assert.ok(r.isError && r.text.includes(`Projects can only be ${done} from input on this computer.`), `${tool}: ${r.text}`)
  }
  assert.ok(!fs.existsSync(path.join(TMP, 'phone-moved')) && (await api('GET', '/projects')).body.some((p) => p.id === made.id))

  // What it writes is marked as remote, until a change on this computer.
  const doc = JSON.parse((await call(remoteClient, 'create_document', { title: 'Phone notes', content: 'from the phone' })).text)
  await remoteClient.close()
  const read = async () => (await api('GET', `/projects/${project.id}/docs/${doc.id}`)).body
  assert.deepEqual([(await read()).origin, (await read()).from.threadId], ['remote', remote.id])
  await api('PUT', `/projects/${project.id}/docs/${doc.id}`, { title: 'Phone notes', content: 'checked here' })
  assert.deepEqual([(await read()).origin, (await read()).from], ['local', undefined])
  // A change to the content alone keeps the title, and the other way round.
  await api('PUT', `/projects/${project.id}/docs/${doc.id}`, { content: 'checked twice' })
  await api('PUT', `/projects/${project.id}/docs/${doc.id}`, { title: 'Desk notes' })
  assert.deepEqual([(await read()).title, (await read()).content], ['Desk notes', 'checked twice'])
  assert.equal((await api('PUT', `/projects/${project.id}/docs/nope`, { content: 'x' })).status, 404)
  await api('DELETE', `/projects/${project.id}/docs/${doc.id}`)
  assert.ok(!fs.existsSync(path.join(PROJECT, '.savor', 'documents', `${doc.id}.json`)))

  await api('DELETE', `/devices/${(await api('GET', '/devices')).body.find((d) => d.name === 'CI project phone').id}`)
  await api('DELETE', `/projects/${made.id}`)
})

test('agents set a project\'s default agent, but no mode that skips approvals and not from a paired device', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const other = (await api('POST', '/projects', { path: path.join(TMP, 'agent-target'), create: true })).body
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const connect = async (thread) => {
    const client = new Client({ name: 'e2e', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${thread.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
    return client
  }
  const call = async (client, name, args) => {
    const r = await client.callTool({ name, arguments: args })
    return { isError: !!r.isError, text: r.content[0].text }
  }
  const agentOf = async () => (await api('GET', '/projects')).body.find((p) => p.id === other.id).agent
  const before = await agentOf()
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'switch the agent' })).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.some((m) => m.text === 'Echo: switch the agent'))
  const client = await connect(thread)

  const unsafe = await call(client, 'set_project_agent', { project: other.id, agent: { provider: 'codex', permissionMode: 'full-access' } })
  assert.ok(unsafe.isError && /skips approvals/.test(unsafe.text), unsafe.text)
  assert.deepEqual(await agentOf(), before)
  assert.ok((await call(client, 'set_project_agent', { project: other.id, agent: { provider: 'claude', permissionMode: 'nope' } })).isError)

  const set = JSON.parse((await call(client, 'set_project_agent', { project: other.path, agent: { provider: 'codex', model: 'gpt-5.5', reasoning: 'medium' } })).text)
  assert.deepEqual([set.agent.provider, set.agent.model, set.agent.reasoning, set.agent.permissionMode], ['codex', 'gpt-5.5', 'medium', 'auto-review'])
  assert.deepEqual(await agentOf(), set.agent)
  const update = (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.findLast((m) => m.kind === 'update')
  assert.match(update.text, /^Default agent of agent-target: Claude Code, .* → Codex, gpt-5\.5, medium, auto-review\./)
  const logged = fs.readFileSync(path.join(other.path, '.savor', 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1)
  assert.deepEqual([logged.tool, logged.projectId, logged.threadId], ['set_project_agent', project.id, thread.id])
  // A new conversation there starts on it.
  const started = JSON.parse((await call(client, 'start_conversation', { prompt: 'on the new default', project: other.id })).text)
  assert.equal((await api('GET', `/projects/${other.id}/threads/${started.id}`)).body.thread.agent.provider, 'codex')
  await client.close()

  const device = await pairDevice('CI agent phone')
  const remote = (await api('POST', `/projects/${project.id}/threads`, { text: 'switch from the phone' }, device)).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${remote.id}`)).body.messages.some((m) => m.text === 'Echo: switch from the phone'))
  const remoteClient = await connect(remote)
  assert.ok((await call(remoteClient, 'set_project_agent', { project: other.id, agent: { provider: 'claude' } })).isError)
  assert.equal((await agentOf()).provider, 'codex')
  await remoteClient.close()

  await api('DELETE', `/devices/${(await api('GET', '/devices')).body.find((d) => d.name === 'CI agent phone').id}`)
  await api('DELETE', `/projects/${other.id}`)
})

test('a workflow with its own agent starts its runs on it, never in a mode that skips approvals', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'plan a workflow' })).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.some((m) => m.text === 'Echo: plan a workflow'))
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${thread.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args })
    return { isError: !!r.isError, text: r.content[0].text }
  }
  const unsafe = await call('create_workflow', { name: 'Unsafe agent', prompt: 'x', agent: { provider: 'codex', permissionMode: 'full-access' } })
  assert.ok(unsafe.isError && /skips approvals/.test(unsafe.text), unsafe.text)
  const { id } = JSON.parse((await call('create_workflow', { name: 'Own agent', prompt: 'own agent run', agent: { provider: 'codex', reasoning: 'low' } })).text)
  const wf = () => JSON.parse(fs.readFileSync(path.join(PROJECT, '.savor', 'workflows', `${id}.json`), 'utf8'))
  assert.deepEqual([wf().agent.provider, wf().agent.reasoning, wf().agent.permissionMode], ['codex', 'low', 'auto-review'])
  assert.notEqual(project.agent.provider, 'codex')
  const runOn = async () => {
    const run = JSON.parse((await call('run_workflow', { id })).text)
    await until(async () => {
      const { busy, messages } = (await api('GET', `/projects/${project.id}/threads/${run.threadId}`)).body
      return !busy && messages.length > 1
    })
    await api('PATCH', `/projects/${project.id}/threads/${run.threadId}`, { completed: true })
    return (await api('GET', `/projects/${project.id}/threads/${run.threadId}`)).body.thread.agent
  }
  assert.deepEqual(await runOn(), wf().agent)

  // The settings page sets it the same way and refuses the same modes; null goes back to the project's agent.
  assert.equal((await api('PUT', `/projects/${project.id}/workflows/${id}`, { agent: { provider: 'claude', permissionMode: 'bypassPermissions' } })).status, 400)
  assert.equal((await api('PUT', `/projects/${project.id}/workflows/${id}`, { agent: null })).body.agent, null)
  assert.equal((await runOn()).provider, project.agent.provider)
  const revision = JSON.parse((await call('read_workflow', { id })).text).revision
  assert.ok(!(await call('update_workflow', { id, revision, agent: { provider: 'codex' } })).isError)
  assert.equal(wf().agent.provider, 'codex')
  await client.close()
  await api('DELETE', `/projects/${project.id}/workflows/${id}`)
})

test('list_conversations filters by state, change time and count', async () => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'list-filter'), name: 'List Filter', create: true })).body
  const start = async (text) => (await api('POST', `/projects/${project.id}/threads`, { text })).body
  const get = async (t) => (await api('GET', `/projects/${project.id}/threads/${t.id}?hidden=1`)).body
  const done = await start('list done')
  await until(async () => (await get(done)).messages.some((m) => m.text === 'Echo: list done') && !(await get(done)).busy)
  await api('PATCH', `/projects/${project.id}/threads/${done.id}`, { completed: true })
  await new Promise((r) => setTimeout(r, 20))
  const since = new Date().toISOString()
  const slow = await start('slow: list busy')
  await until(async () => (await get(slow)).busy)

  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${slow.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  const list = async (args) => JSON.parse((await client.callTool({ name: 'list_conversations', arguments: args })).content[0].text)
  const all = await list({})
  assert.deepEqual(all.map((t) => t.id), [slow.id, done.id], 'without filters it lists all of them')
  assert.ok(all.every((t) => t.updatedAt))
  assert.deepEqual((await list({ state: 'open' })).map((t) => t.id), [slow.id])
  assert.deepEqual((await list({ state: 'busy' })).map((t) => t.id), [slow.id])
  assert.deepEqual((await list({ since })).map((t) => t.id), [slow.id])
  assert.deepEqual((await list({ limit: 1 })).map((t) => t.id), [slow.id])
  await client.close()
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: list busy')
  await until(async () => !(await get(slow)).busy)
})

test('the agent gets the questions that are still open with its input, not the answered ones', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const sender = (await api('POST', `/projects/${project.id}/threads`, { text: 'someone to write' })).body
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'ask: Ship it?' })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  const contexts = async () => (await api('GET', t)).body.messages.filter((m) => m.text?.startsWith('Context: ')).map((m) => JSON.parse(m.text.slice('Context: '.length)))
  let decision
  await until(async () => (decision = (await api('GET', t)).body.decisions.find((d) => !d.resolved)))

  // Another agent's message leaves the question open.
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${sender.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  await client.callTool({ name: 'send_to_conversation', arguments: { id: thread.id, text: 'context: while the question is open' } })
  await client.close()
  await until(async () => (await contexts()).length === 1)
  assert.deepEqual((await contexts())[0].decisions.map((d) => [d.title, d.resolved]), [['Ship it?', false]])

  // The answer arrives as input; the context of the input after it has no decision left.
  await api('POST', `${t}/decisions`, { answers: [{ id: decision.id, selected: 0 }] })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Echo: Decision: Ship it?\nSelected: Yes'))
  await api('POST', `${t}/messages`, { text: 'context: after the answer' })
  await until(async () => (await contexts()).length === 2)
  assert.deepEqual((await contexts())[1].decisions, [])
})

test('agents send messages to conversations in other projects, marked as theirs, and a message they set off sends none on', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const other = (await api('POST', '/projects', { path: path.join(TMP, 'message-target'), name: 'Message Target', create: true })).body
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const connect = async (pid, tid) => {
    const client = new Client({ name: 'e2e', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${pid}&thread=${tid}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
    return client
  }
  const call = async (client, name, args) => {
    const r = await client.callTool({ name, arguments: args })
    return { isError: !!r.isError, text: r.content[0].text }
  }
  const messages = async (pid, tid) => (await api('GET', `/projects/${pid}/threads/${tid}`)).body.messages
  const echoed = (pid, tid, text) => until(async () => (await messages(pid, tid)).some((m) => m.text === `Echo: ${text}`))

  const sender = (await api('POST', `/projects/${project.id}/threads`, { text: 'plan the starter' })).body
  await echoed(project.id, sender.id, 'plan the starter')
  const target = (await api('POST', `/projects/${other.id}/threads`, { text: 'design work' })).body
  await echoed(other.id, target.id, 'design work')

  // The sender finds the conversation in the other project and writes to it; the receiving agent learns who wrote.
  const client = await connect(project.id, sender.id)
  assert.ok(JSON.parse((await call(client, 'list_conversations', { project: other.id })).text).some((t) => t.id === target.id))
  assert.ok((await call(client, 'send_to_conversation', { id: sender.id, text: 'me' })).isError)
  const sent = JSON.parse((await call(client, 'send_to_conversation', { id: target.id, project: other.id, text: 'context: the starter has a new sender' })).text)
  assert.ok(sent.url.endsWith(`/p/${other.id}/t/${target.id}`), sent.url)
  let reply
  await until(async () => (reply = (await messages(other.id, target.id)).find((m) => m.text?.startsWith('Context: '))))
  const context = JSON.parse(reply.text.slice('Context: '.length))
  assert.equal(context.requestOrigin, 'agent')
  assert.deepEqual([context.fromThread.project, context.fromThread.id, context.fromThread.label, context.fromThread.origin], [project.id, sender.id, 'Fake agent test', 'local'])
  const read = JSON.parse((await call(client, 'read_conversation', { id: target.id, project: other.id })).text)
  assert.deepEqual(read.messages.find((m) => m.text === 'context: the starter has a new sender').from, { projectId: project.id, project: project.name, threadId: sender.id, label: 'Fake agent test' })
  await client.close()

  // The conversation shows the message as the other agent's, with a link to it.
  await page.goto(`${base}/#/p/${other.id}/t/${target.id}`)
  const bubble = page.locator('.msg.user.from-agent')
  await bubble.waitFor()
  assert.equal(await bubble.locator('.from-agent-link').getAttribute('href'), `#/p/${project.id}/t/${sender.id}`)
  assert.ok((await bubble.locator('.msg-head').textContent()).includes(`Agent · Fake agent test (${project.name})`))

  // The turn it set off cannot write back, and neither can a conversation that turn starts.
  const receiver = await connect(other.id, target.id)
  const back = await call(receiver, 'send_to_conversation', { id: sender.id, project: project.id, text: 'thanks' })
  assert.ok(back.isError && back.text.includes('set off by a message from another agent'), back.text)
  const started = JSON.parse((await call(receiver, 'start_conversation', { prompt: 'relay further' })).text)
  await receiver.close()
  await echoed(other.id, started.id, 'relay further')
  assert.equal((await messages(other.id, started.id))[0].chained, true)
  const relay = await connect(other.id, started.id)
  assert.ok((await call(relay, 'send_to_conversation', { id: sender.id, project: project.id, text: 'thanks' })).isError)
  await relay.close()
  // The user's next input lifts that.
  await api('POST', `/projects/${other.id}/threads/${target.id}/messages`, { text: 'carry on' })
  await echoed(other.id, target.id, 'carry on')
  const again = await connect(other.id, target.id)
  assert.ok(!(await call(again, 'send_to_conversation', { id: sender.id, project: project.id, text: 'done' })).isError)
  await again.close()
  await echoed(project.id, sender.id, 'done')

  // A message a paired device's input set off carries that origin along.
  const device = await pairDevice('CI message phone')
  const remote = (await api('POST', `/projects/${project.id}/threads`, { text: 'tell the designers' }, device)).body
  await echoed(project.id, remote.id, 'tell the designers')
  const remoteClient = await connect(project.id, remote.id)
  await call(remoteClient, 'send_to_conversation', { id: target.id, project: other.id, text: 'from the phone' })
  await remoteClient.close()
  await echoed(other.id, target.id, 'from the phone')
  const fromPhone = (await messages(other.id, target.id)).find((m) => m.text === 'from the phone')
  assert.deepEqual([fromPhone.origin, fromPhone.device, fromPhone.from.threadId], ['remote', 'CI message phone', remote.id])

  // A finished conversation gets marked as done, in another project too, but never the agent's own.
  const closer = await connect(project.id, sender.id)
  assert.ok((await call(closer, 'complete_conversation', { id: sender.id })).isError)
  assert.ok(!(await call(closer, 'complete_conversation', { id: target.id, project: other.id })).isError)
  await closer.close()
  assert.equal((await api('GET', `/projects/${other.id}/threads/${target.id}`)).body.thread.completed, true)

  await api('DELETE', `/devices/${(await api('GET', '/devices')).body.find((d) => d.name === 'CI message phone').id}`)
  await api('DELETE', `/projects/${other.id}`)
})
