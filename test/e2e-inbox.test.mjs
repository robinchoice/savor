import { test, before } from 'node:test'
import { login } from './astra-login.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { TMP, HOME, PROJECT, AGENT_LOG, page, base, api, until, redeem, newConversation, send, gitIn, agentRuns, pairDevice, setupProject } from './e2e.mjs'

before(setupProject)

test('the All tab answers questions in place and starts what waits in the backlog', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const threads = `/projects/${project.id}/threads`
  const read = async (id) => (await api('GET', `${threads}/${id}`)).body
  const asked = (await api('POST', threads, { text: 'ask: Ship the footer?', agent: { provider: 'claude' } })).body
  const done = (await api('POST', threads, { text: 'plan the footer', agent: { provider: 'claude' } })).body
  const design = (await api('POST', '/projects', { path: path.join(TMP, 'design'), create: true })).body
  const third = (await api('POST', `/projects/${design.id}/threads`, { text: 'plan the sidebar', agent: { provider: 'claude' } })).body
  const sidebar = async () => (await api('GET', `/projects/${design.id}/threads/${third.id}`)).body
  await until(async () => (await read(asked.id)).decisions.some((d) => !d.resolved) && (await read(done.id)).messages.some((m) => m.kind === 'conclusion') && !(await read(done.id)).busy && (await sidebar()).messages.some((m) => m.kind === 'conclusion') && !(await sidebar()).busy)

  // Savor starts without keys; Next gets J in the shortcuts dialog.
  await page.click('button.account')
  await page.click('summary:has-text("App settings")')
  await page.click('button.setting:has-text("Keyboard shortcuts")')
  await page.click('.shortcuts-dialog .setting:has-text("Next conversation") button.key')
  await page.keyboard.press('j')
  await page.waitForSelector('.shortcuts-dialog kbd:text-is("J")')
  await page.click('.shortcuts-dialog >> text=Done')

  // The inbox opens the next conversation that needs you, across projects, as in a project.
  await page.goto(`${base}/#/all/inbox`)
  await page.click('.conv-list .next-btn')
  await page.waitForFunction(() => /^#\/all\/inbox\/[^/]+\/[^/]+$/.test(location.hash))
  const first = await page.evaluate(() => location.hash)
  // The hash changes before Savor renders the conversation; until then J would still lead to it.
  await page.waitForSelector(`.conv-list .card.active[href="${first}"]`)
  // The composer has the focus now, so J needs Alt.
  await page.keyboard.press('Alt+j')
  await page.waitForFunction((first) => location.hash !== first, first)
  const second = await page.evaluate(() => location.hash)
  await page.waitForSelector(`.conv-list .card.active[href="${second}"]`)
  // Next walks on through the list instead of back to the first one you left unanswered.
  await page.keyboard.press('Alt+j')
  await page.waitForFunction((second) => location.hash !== second, second)
  assert.notEqual(await page.evaluate(() => location.hash), first)
  await page.click('.conv-list .prev-btn')
  await page.waitForFunction((second) => location.hash === second, second)
  // Previous leads back to where Next came from.
  await page.click('.conv-list .prev-btn')
  await page.waitForFunction((first) => location.hash === first, first)

  // Finish & next closes a settled conversation and opens the next one that needs you.
  const settled = (await api('POST', threads, { text: 'plan the header', agent: { provider: 'claude' } })).body
  await until(async () => (await read(settled.id)).messages.some((m) => m.kind === 'conclusion') && !(await read(settled.id)).busy)
  await page.goto(`${base}/#/all/inbox/${project.id}/${settled.id}`)
  await page.click('.mark-complete:has-text("Finish & next")')
  await page.waitForFunction((id) => /^#\/all\/inbox\/[^/]+\/[^/]+$/.test(location.hash) && !location.hash.endsWith(id), settled.id)
  assert.ok((await read(settled.id)).thread.completed)

  // While the agent works on your prompt, Next sits where Finish will be.
  const working = (await api('POST', threads, { text: 'slow: the header' })).body
  await page.goto(`${base}/#/all/inbox/${project.id}/${working.id}`)
  await page.click('.complete-actions .mark-complete:has-text("Next")')
  await page.waitForFunction((id) => /^#\/all\/inbox\/[^/]+\/[^/]+$/.test(location.hash) && !location.hash.endsWith(id), working.id)
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: the header')
  await until(async () => !(await read(working.id)).busy)

  // The overview brings the open question along and answers it right there.
  const listed = (await api('GET', '/overview')).body.threads.find((t) => t.id === asked.id)
  assert.deepEqual(listed.decisions.map((d) => d.options), [['Yes', 'No']])
  await page.goto(`${base}/#/all`)
  // The answer waits a few seconds for an undo before it reaches the agent.
  await page.click(`.wait-card:has-text("Ship the footer?") >> button:text-is("Yes")`)
  await page.click('.undo-toast:has-text("Answered: Yes") >> text=Undo')
  await page.click(`.wait-card:has-text("Ship the footer?") >> button:text-is("Yes")`)
  await page.waitForSelector('.undo-toast:has-text("Answered: Yes")')
  assert.ok((await read(asked.id)).decisions.every((d) => !d.resolved))
  await until(async () => (await read(asked.id)).decisions.every((d) => d.resolved && d.selected === 0), 15_000)

  // The backlog holds the items put there, until started or deleted, and not the next steps conversations suggest.
  assert.equal((await api('POST', `/projects/${project.id}/backlog`, { title: '  ' })).status, 400)
  assert.equal((await api('POST', `/projects/${project.id}/backlog`, { title: 'x'.repeat(301) })).status, 400)
  assert.deepEqual((await api('GET', '/backlog')).body, { items: [] })
  await page.goto(`${base}/#/all/board`)
  await page.fill('.board-add textarea', 'Write the footer copy')
  await page.click('.board-add >> text=Add')
  await page.waitForSelector('.board-card:has-text("Write the footer copy")')
  // It goes to the first tab.
  const tab = (await api('GET', '/projects')).body.find((p) => p.pinned)
  const [item] = (await api('GET', '/backlog')).body.items
  assert.deepEqual([item.title, item.projectId], ['Write the footer copy', tab.id])
  // The project menu counts the cards of each project, so nobody has to filter them one by one.
  await page.click('.board-head .pill')
  const count = await page.locator(`.menu button:has(.avatar):has-text("${tab.name}") .board-menu-count`).textContent()
  assert.ok(Number(count) >= 1)
  await page.click('.board-head .pill')
  await page.click('.board-card:has-text("Write the footer copy") >> text=Start')
  await until(async () => (await api('GET', `/projects/${tab.id}/threads`)).body.some((t) => t.title === 'Write the footer copy'))
  await until(async () => !(await api('GET', '/backlog')).body.items.length)

  // Agents put follow-ups on the backlog and find them there.
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${done.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text)
  const added = await call('add_to_backlog', { title: 'Translate the footer' })
  assert.ok(added.url.endsWith('/#/all/board'))
  assert.deepEqual((await call('list_backlog', {})).map((i) => [i.id, i.title, i.origin, i.from.threadId]), [[added.id, 'Translate the footer', 'local', done.id]])
  await page.waitForSelector('.board-card:has-text("Translate the footer")')

  // They remove items that are done, and an unknown id says so.
  const unknown = await client.callTool({ name: 'remove_from_backlog', arguments: { id: 'nope' } })
  assert.ok(unknown.isError && unknown.content[0].text.includes('No backlog item nope'))
  assert.deepEqual(await call('remove_from_backlog', { id: added.id }), { id: added.id, project: project.id })
  assert.deepEqual(await call('list_backlog', {}), [])
  await page.waitForSelector('.board-card:has-text("Translate the footer")', { state: 'detached' })
  await client.close()

  // The action log has each change, the refused one too, with the conversation that made it.
  const actions = fs.readFileSync(path.join(PROJECT, '.savor', 'actions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a.threadId === done.id)
  assert.deepEqual(
    actions.map((a) => [a.tool, a.args.id ?? a.args.title, a.origin, !!a.error]),
    [['add_to_backlog', 'Translate the footer', 'local', false], ['remove_from_backlog', 'nope', 'local', true], ['remove_from_backlog', added.id, 'local', false]],
  )
})

test('on a phone the bar below a conversation swipes to its neighbours, and a result swipes to Finish', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const threads = `/projects/${project.id}/threads`
  const read = async (id) => (await api('GET', `${threads}/${id}`)).body
  const settled = async (id) => {
    const d = await read(id)
    return !d.busy && d.messages.some((m) => m.kind === 'conclusion')
  }
  const menu = (await api('POST', threads, { text: 'plan the menu', agent: { provider: 'claude' } })).body
  const footer = (await api('POST', threads, { text: 'plan the footer', agent: { provider: 'claude' } })).body
  await until(async () => (await settled(menu.id)) && (await settled(footer.id)))
  await page.setViewportSize({ width: 390, height: 844 })
  try {
    await page.goto(`${base}/#/p/${project.id}/t/${menu.id}`)
    const bar = await page.waitForSelector('.thumb-bar')
    const title = (await page.textContent('.thread-head h1')).trim()

    // Dragging the bar to the left opens the next conversation, which leads back with the left title.
    const box = await bar.boundingBox()
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x - 220, y, { steps: 8 })
    await page.mouse.up()
    await page.waitForFunction((id) => !location.hash.endsWith(id), menu.id)
    await page.waitForSelector(`.thumb-prev:has-text("${title}")`)

    // Swiping up shows all conversations of the project; Escape closes them again.
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y - 120, { steps: 6 })
    await page.mouse.up()
    await page.waitForSelector(`.thumb-sheet .card[href="#/p/${project.id}/t/${menu.id}"]`)
    await page.locator('.thumb-sheet').evaluate((sheet) => Promise.all(sheet.getAnimations().map((animation) => animation.finished)))
    await page.keyboard.press('Escape')
    await page.waitForSelector('.thumb-sheet', { state: 'detached' })

    // In the list, a read result swipes to the right to Finish, and Undo opens it again.
    await page.goto(`${base}/#/p/${project.id}`)
    const card = `.swipe-row .card[href="#/p/${project.id}/t/${menu.id}"]`
    await page.waitForSelector(card)
    await page.evaluate((sel) => {
      const el = document.querySelector(sel)
      const r = el.getBoundingClientRect()
      const at = (type, dx) => el.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', clientX: r.left + 20 + dx, clientY: r.top + 10, bubbles: true }))
      at('pointerdown', 0)
      for (const dx of [20, 80, 160, 260]) at('pointermove', dx)
      at('pointerup', 260)
    }, card)
    await until(async () => (await read(menu.id)).thread.completed)
    await page.click('.undo-toast button:text-is("Undo")')
    await until(async () => !(await read(menu.id)).thread.completed)
  } finally {
    await page.setViewportSize({ width: 1400, height: 900 })
  }
})

test('apply the default model to open conversations without interrupting questions or approvals', async () => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'models'), create: true })).body
  const p = '/projects/' + project.id
  const start = async (text) => p + '/threads/' + (await api('POST', p + '/threads', { text, agent: { provider: 'claude', permissionMode: 'manual' } })).body.id
  const read = async (path) => (await api('GET', path)).body
  const done = await start('finished')
  await until(async () => (await read(done)).messages.some((m) => m.kind === 'conclusion'))
  await api('PATCH', done, { completed: true })
  const waiting = await start('ask: Continue?')
  const active = await start('approve: command')
  let approval
  await until(async () => (approval = (await read(active)).messages.find((m) => m.approval?.status === 'pending')))
  await until(async () => (await read(waiting)).decisions.length)
  const before = await read(waiting)
  const workflow = (await api('POST', p + '/workflows', { name: 'Fixed', prompt: 'fixed', agent: { provider: 'claude', model: 'opus' } })).body
  const run = (await api('POST', p + '/workflows/' + workflow.id + '/run')).body
  const fallback = await read('/fallback')
  const choice = { provider: 'codex', model: 'custom-model' }
  await api('PUT', '/agent', { ...choice, permissionMode: 'full-access' })
  assert.equal((await api('PUT', '/agent/model', { ...choice, model: 'stale', apply: true })).status, 400)
  const applied = await api('PUT', '/agent/model', { ...choice, apply: true })
  assert.equal(applied.status, 200)
  const projects = await read('/projects')
  assert.equal(applied.body.projects, projects.length)
  assert.ok(projects.every((p) => p.agent.model === choice.model && p.agent.permissionMode !== 'full-access'))
  assert.equal((await read(done)).thread.agent.provider, 'claude')
  assert.deepEqual((await read(waiting)).decisions, before.decisions)
  assert.deepEqual((await read(waiting)).messages, before.messages)
  assert.equal((await read(waiting)).thread.agent.model, choice.model)
  assert.equal((await read(waiting)).thread.agent.permissionMode, 'default')
  assert.equal((await read(p + '/threads/' + run.id)).thread.agent.model, 'opus')
  assert.equal((await read(p + '/workflows')).find((w) => w.id === workflow.id).agent.model, 'opus')
  assert.deepEqual((await read('/fallback')).agents, fallback.agents)
  await api('POST', active + '/messages', { text: 'next turn' })
  await api('POST', active + '/approvals/' + approval.id, { choice: 'deny' })
  await until(async () => (await read(active)).messages.some((m) => m.text?.startsWith('Codex echo: next turn')))
  assert.equal((await read(active)).messages.find((m) => m.text === 'Permission: deny').modelInfo.provider, 'claude')
  const device = (await redeem((await api('POST', '/devices/pairing')).body.code, 'Model test')).headers.get('set-cookie').split(';')[0]
  assert.equal((await api('PUT', '/agent', choice, device)).status, 403)
  assert.equal((await api('PUT', '/agent/model', { ...choice, permissionMode: 'full-access' }, device)).status, 403)
  assert.equal((await api('PUT', '/agent/model', { ...choice, model: '--unsafe' }, device)).status, 400)
  assert.equal((await api('PUT', '/agent/model', { ...choice, provider: 'unknown' }, device)).status, 400)
  assert.equal((await api('PUT', '/agent/model', choice, device)).body.permissionMode, 'default')
})

test('new Astra chats answer standalone questions without starting Codex and leave follow-ups to the agent', async () => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'definitions'), create: true })).body
  const p = '/projects/' + project.id
  await api('PATCH', p, { agent: { provider: 'codex', model: 'gpt-6.3-astra' } })
  await login(async () => (await api('POST', '/astra')).body)
  try {
    await page.goto(base + '/#/p/' + project.id + '/new')
    await page.waitForSelector('.new-thread .agent-btn[title^="Codex:"]:has-text("gpt-6.3-astra")')
    await page.waitForSelector('.new-thread .quick-btn[aria-pressed=false]')
    const starts = () => agentRuns().filter(r => r.agent === 'codex' && r.argv?.some(a => a.includes(project.id))).length
    await send('Was ist ein Compiler?')
    await page.waitForSelector('.msg.fast-lane >> text=Pilot Was ist ein Compiler?')
    assert.equal(starts(), 0)
    await send('What is a compiler?')
    await page.waitForSelector('text=Codex echo: What is a compiler?')
    assert.equal(starts(), 1)
    await newConversation()
    await send('Was ist in unserem Projekt kaputt?')
    await page.waitForSelector('text=Codex echo: Was ist in unserem Projekt kaputt?')
    assert.equal(starts(), 2)
  } finally {
    await api('DELETE', '/astra')
  }
})

test('automatic Astra from the overview keeps Pi approvals and Codex permissions on handoff', async () => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'pi-quick'), create: true })).body
  const p = '/projects/' + project.id
  const pi = { provider: 'pi', model: 'openai-codex/gpt-6.3-astra', reasoning: 'low', permissionMode: 'ask' }
  const codex = { provider: 'codex', model: 'gpt-6.3-astra', permissionMode: 'read-only' }
  const start = async (text, extra = {}) => {
    const thread = (await api('POST', p + '/threads', { autoQuick: true, text, ...extra })).body
    const url = p + '/threads/' + thread.id
    return { url, read: async () => (await api('GET', url)).body }
  }
  const expectPi = async (text, handed, extra) => {
    const { url, read } = await start(text, extra)
    let approval
    await until(async () => (approval = (await read()).messages.find(m => m.approval?.status === 'pending')))
    assert.ok(approval.approval.requiresTerminal)
    const deny = approval.approval.options.find(o => o.kind === 'deny')
    await api('POST', url + '/approvals/' + approval.id, { choice: deny.id })
    await until(async () => !(await read()).busy)
    const { thread, messages } = await read()
    assert.equal(thread.agent.provider, 'pi')
    assert.equal(thread.agent.model, extra?.agent?.model ?? pi.model)
    assert.equal(thread.agent.permissionMode, 'ask')
    assert.equal(!!messages[0].handedOff, handed)
    assert.deepEqual(messages.filter(m => m.kind === 'conclusion').map(m => m.text), ['Pi denied'])
  }
  await api('PATCH', p, { agent: pi })
  await expectPi('Was ist DNS?', false)
  await login(async () => (await api('POST', '/astra')).body)
  try {
    await page.goto(base + '/#/all')
    await page.click('.start-anywhere .pill')
    await page.click('.start-anywhere .menu button:has-text("pi-quick")')
    await page.waitForSelector('.start-anywhere .agent-btn[title^="Pi:"]')
    const starts = () => agentRuns().filter(r => r.agent === 'pi').length
    const before = starts()
    await send('Was ist HTTP?')
    await page.waitForSelector('.msg.fast-lane >> text=Pilot Was ist HTTP?')
    assert.equal(starts(), before)
    await expectPi('Was ist SMTP?', true)
    await expectPi('-2 + 5', true)
    await expectPi('Translate to German: README.md', false)
    await expectPi('What is UDP?', false, { autoQuick: false, agent: pi })
    await expectPi('5 + 2', false, { attachments: [{ name: 'file.txt', dataUrl: 'data:text/plain;base64,YQ==' }] })
    gitIn(project.path, 'init', '-q', '-b', 'main')
    gitIn(project.path, 'commit', '-q', '--allow-empty', '-m', 'init')
    await expectPi('8 + 1', false, { worktree: 'feature/quick' })
    await expectPi('30% of 90', true)
    assert.equal((await api('GET', '/astra')).body.limited, true)
    await expectPi('2 + 1', false)
    await api('POST', '/astra/resume')
    await api('PATCH', p, { agent: codex })
    const { read } = await start('What is TCP?')
    await until(async () => (await read()).messages.at(-1).text === 'Codex echo: What is TCP?')
    const { thread, messages } = await read()
    assert.equal(messages[0].handedOff, true)
    assert.equal(thread.agent.provider, 'codex')
    assert.equal(thread.agent.permissionMode, 'read-only')
    await expectPi('What is SMTP?', false, { agent: pi })
    const other = { ...pi, model: 'other/gpt-6.3-astra' }
    assert.deepEqual((await api('GET', '/projects')).body.find(item => item.id === project.id).agent, thread.agent)
    await api('PATCH', p, { agent: other })
    await expectPi('What is DNS?', false, { agent: other })
  } finally {
    await api('DELETE', '/astra')
  }
})

test('Astra streams without tools, stops and hands off once on failure or when access is needed', async () => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'astra') })).body
  const quick = { fast: true, astra: true }
  const thread = (await api('POST', '/projects/' + project.id + '/threads', { ...quick, text: 'no login', agent: { provider: 'claude' } })).body
  const url = '/projects/' + project.id + '/threads/' + thread.id
  const data = async () => (await api('GET', url)).body
  const ask = (text, extra = {}) => api('POST', url + '/messages', { ...quick, text, ...extra })
  const before = (await api('GET', '/astra')).body.stats
  const replied = async text => (await data()).messages.some(m => m.kind === 'conclusion' && m.text === 'Echo: ' + text)
  await until(() => replied('no login'))
  await login(async () => (await api('POST', '/astra')).body)
  await page.goto(base + '/#/p/' + project.id + '/t/' + thread.id)
  await page.click('.quick-btn[aria-pressed=false]')
  await page.click('.quick-models button:has-text("Astra")')
  await page.waitForSelector('.quick-models:has-text("Usage limits apply")')
  await ask('hello')
  await page.waitForSelector('.msg.fast-lane >> text=Pilot hello')
  await ask('stop me')
  await page.waitForSelector('.msg.fast-lane.drafting >> text=waiting')
  await ask('drop this')
  await page.click('.working-row.fast button')
  await until(async () => !(await data()).answering)
  for (const text of ['read the project', 'broken', 'fail', 'rate limit', 'paused']) {
    await ask(text)
    await until(() => replied(text))
  }
  assert.equal((await api('GET', '/astra')).body.limited, true)
  await ask('/example')
  await until(async () => (await data()).messages.some(m => m.text === '/example' && m.handedOff))
  await ask('attached', { attachments: [{ name: 'file.txt', dataUrl: 'data:text/plain;base64,YQ==' }] })
  await until(async () => (await data()).messages.some(m => m.text?.startsWith('Echo: attached') && m.text.includes('file.txt')))
  const { messages, drafts } = await data()
  assert.equal(messages.filter(m => m.handedOff).length, 8)
  assert.equal(messages.filter(m => m.kind === 'conclusion').length, 9)
  assert.deepEqual(drafts, [])
  assert.doesNotMatch(JSON.stringify(messages), /private failure|unfinished|HANDOFF/)
  const { stats } = (await api('GET', '/astra')).body
  const changes = keys => keys.map(k => stats[k] - before[k])
  assert.deepEqual(changes(['count', 'direct', 'handed', 'errors', 'limits', 'stopped']), [6, 1, 4, 3, 1, 1])
  assert.deepEqual(changes(['input', 'cached', 'output']), [20, 6, 4])
  assert.ok(stats.first >= 0 && stats.duration >= 0)
  assert.doesNotMatch(fs.readFileSync(path.join(HOME, 'astra-pilot.json'), 'utf8'), /hello|project|login|waiting|limit me/)
  await api('DELETE', '/astra')
})

test('Pi, fx, Grok Build and Antigravity stream, use Savor MCP, require one-time approval and resume the selected model', async () => {
  const device = await pairDevice('CI harness phone')
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'harnesses') })).body
  const base = `/projects/${project.id}/threads`
  for (const provider of ['pi', 'fx', 'agy', 'grok-build']) {
    const manualModel = { agy: 'gemini-4-neon', 'grok-build': 'fake-grok' }[provider]
    const agent = manualModel ? { provider, model: manualModel } : { provider, model: 'fake/model', reasoning: 'low' }
    assert.equal((await api('PUT', '/agent/model', { provider, model: agent.model, apply: true }, device)).status, 400)
    for (const permissionMode of ['full-access', 'auto']) {
      assert.equal((await api('POST', base, { text: 'no', agent: { ...agent, permissionMode } }, device)).status, 400)
    }
    const thread = (await api('POST', base, { text: 'approve: this', agent }, device)).body
    const t = `${base}/${thread.id}`
    const read = async () => (await api('GET', t)).body
    let m
    await until(async () => (m = (await read()).messages.find((m) => m.approval?.status === 'pending')))
    assert.equal((await api('GET', '/overview')).body.threads.find((r) => r.id === thread.id).approval, null)
    const [allow, deny] = m.approval.options
    assert.deepEqual(m.approval.options.map((o) => o.kind), ['allow', 'deny'])
    const url = `${t}/approvals/${m.id}`
    assert.equal((await api('POST', url, { choice: allow.id }, device)).status, 403)
    assert.equal((await api('POST', `${t}/held`, { approval: m.id, choice: allow.id }, device)).status, 403)
    assert.equal((await api('POST', url, { choice: deny.id }, device)).status, 200)
    await until(async () => !(await read()).busy)
    assert.equal((await read()).messages.at(-1).text, provider === 'pi' ? 'Pi denied' : 'ACP permission: reject_once')
    await api('POST', `${t}/messages`, { text: 'approve: again' }, device)
    await until(async () => (m = (await read()).messages.find((m) => m.approval?.status === 'pending')))
    assert.equal((await api('POST', `${t}/approvals/${m.id}`, { choice: allow.id })).status, 200)
    await until(async () => !(await read()).busy)
    assert.equal((await read()).messages.at(-1).text, provider === 'pi' ? 'Pi allowed' : 'ACP permission: allow_once')
    await api('PATCH', t, { agent: manualModel ? { model: 'fake/model' } : { reasoning: 'high' } }, device)
    await api('POST', `${t}/messages`, { text: 'wait' }, device)
    await until(async () => (await read()).drafts.some((d) => d.text === (provider === 'pi' ? 'Pi draft' : provider + ' draft')))
    assert.ok(agentRuns().some((r) => r.agent === provider && r.resumed === (provider === 'pi' ? 'fake-pi' : 'fake-acp-session')))
    await api('POST', `${t}/stop`)
    await until(async () => !(await read()).busy)
    assert.deepEqual((await read()).drafts, [])
    if (provider === 'grok-build') {
      assert.deepEqual(agentRuns().filter(r => r.agent === provider && r['session/set_model']).map(r => r['session/set_model']), ['fake-grok', 'fake/model'])
      assert.equal((await api('PUT', '/agent', agent)).status, 400)
      assert.equal((await api('PUT', '/fallback', { on: true, agents: [agent] })).status, 400)
      assert.equal((await api('POST', `/projects/${project.id}/workflows`, { name: 'No', prompt: 'no', agent })).status, 400)
    }
    if (provider === 'agy') {
      await api('POST', t + '/messages', { text: 'resume Neon test' })
      await until(async () => !(await read()).busy)
      assert.equal((await read()).messages.at(-1).text, 'ACP echo: resume Neon test')
      assert.ok(agentRuns().some(r => r.agent === provider && r.prompt?.input === 'resume Neon test' && r.prompt.protocol))
      assert.equal(agentRuns().filter(r => r.agent === provider && r.resumed).length, 2)
      assert.ok(agentRuns().some(r => r.agent === provider && r.configId === 'model' && r.value === agent.model))
      await api('POST', t + '/messages', { text: 'model drift' })
      await until(async () => !(await read()).busy)
      assert.match((await read()).thread.error, /model and default permissions/)
      await api('POST', t + '/messages', { text: 'invalid: crash' })
      await until(async () => !(await read()).busy)
      assert.match((await read()).thread.error, /exited with 1/)
    }
    await api('PATCH', t, { agent: { model: 'unsupported' } }, device)
    await api('POST', `${t}/messages`, { text: 'fail' }, device)
    await until(async () => !(await read()).busy)
    assert.match((await read()).thread.error, /model/i)
    if (provider === 'grok-build') continue
    await api('PATCH', t, { agent: { model: 'fake/unsafe' } }, device)
    await api('POST', `${t}/messages`, { text: 'reject unsafe session' }, device)
    await until(async () => !(await read()).busy)
    assert.match((await read()).thread.error, /approvals|permissions/)
  }
  await api('DELETE', `/projects/${project.id}`)
})

test('Antigravity stays manual and stops on auth, capability or model errors even with fallback enabled', async () => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'manual-agy') })).body
  const p = '/projects/' + project.id
  const agent = { provider: 'agy', model: 'gemini-4-neon' }
  const models = (await api('POST', '/agents/agy', {})).body
  assert.deepEqual(models[0], { id: agent.model, label: 'Gemini Neon' })
  for (const [method, route, body] of [
    ['PUT', '/agent', agent], ['PUT', '/agent/model', agent], ['PATCH', p, { agent }],
    ['PUT', '/fallback', { on: true, agents: [agent] }], ['POST', p + '/workflows', { name: 'No', prompt: 'no', agent }],
    ['POST', p + '/threads', { text: 'no', agent: { provider: 'agy' } }],
  ]) assert.equal((await api(method, route, body)).status, 400, route)
  await api('PUT', '/fallback', { on: true, agents: [{ provider: 'claude' }] })
  for (const [marker, expected] of [['signed-out', /agy acp --login/], ['no-http', /HTTP MCP/], ['', /available Antigravity model/]]) {
    if (marker) fs.writeFileSync(path.join(project.path, marker), '')
    const thread = (await api('POST', p + '/threads', { text: 'must not run', agent: marker ? agent : { ...agent, model: 'missing' } })).body
    const read = async () => (await api('GET', p + '/threads/' + thread.id)).body
    await until(async () => !(await read()).busy)
    assert.match((await read()).thread.error, expected)
    assert.equal((await read()).thread.agent.provider, 'agy')
    if (marker) fs.unlinkSync(path.join(project.path, marker))
  }
  assert.deepEqual((await api('GET', '/projects')).body.find(x => x.id === project.id).agent, project.agent)
  assert.ok(!agentRuns().some(r => r.prompt?.input === 'must not run'))
  await api('DELETE', p)
})
