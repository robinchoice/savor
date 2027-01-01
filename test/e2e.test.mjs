import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ROOT, TMP, HOME, PROJECT, AGENT_LOG, page, base, freePort, api, until, newConversation, send, setup, openProject } from './e2e.mjs'

before(setup)

test('add a project and get a conclusion with next actions', async () => {
  await openProject()
  await send('hello savor')
  await page.waitForSelector('text=Echo: hello savor')
  await page.waitForSelector('.label-pill:has-text("Fake agent test")')
  await page.waitForSelector('.next-actions >> text=Do it again')
  await page.click('.mark-complete')
  await page.waitForSelector('.status:has-text("Finished")')
})

test('only new input moves a conversation up, finishing hides it right away', async () => {
  const start = async (text) => {
    await newConversation()
    await send(text)
    await page.waitForSelector(`text=Echo: ${text}`)
    return new URL(page.url()).hash
  }
  const older = await start('older one')
  const newer = await start('newer one')
  const order = () => page.locator('.cards a.card').evaluateAll((cards) => cards.map((c) => c.getAttribute('href')))
  await until(async () => (await order())[0] === newer)
  assert.deepEqual((await order()).slice(0, 2), [newer, older])
  await page.click(`a.card[href="${older}"]`)
  await page.waitForSelector(`a.card.active[href="${older}"]`)
  assert.deepEqual((await order()).slice(0, 2), [newer, older], 'opening keeps the order')
  await send('again')
  await page.waitForSelector('text=Echo: again')
  await until(async () => (await order())[0] === older)
  await page.click('.mark-complete')
  await page.waitForSelector(`a.card[href="${older}"]`, { state: 'detached' })
})

test('regression: opening a conversation replays old message animations', async () => {
  await newConversation()
  await send('violet notebook')
  await page.waitForSelector('.msg.conclusion:has-text("Echo: violet notebook")')
  await page.reload()
  await page.waitForSelector('.msg.conclusion')
  const animations = () => page.locator('.messages, .messages .msg').evaluateAll((els) =>
    els.filter((el) => getComputedStyle(el).animationName !== 'none').length)
  const motion = await page.evaluate(() => !matchMedia('(prefers-reduced-motion: reduce)').matches)
  assert.equal(await animations(), 0)

  await send('green pencil')
  await page.waitForSelector('.msg.conclusion:has-text("Echo: green pencil")')
  if (motion) assert.ok(await animations() > 1)
  await page.keyboard.press('Control+f')
  const find = page.locator('.find-bar input')
  await find.fill('violet')
  await page.waitForSelector('.msg.user mark:has-text("violet")')
  await find.fill('pencil')
  await page.waitForSelector('.msg.user mark:has-text("pencil")')
  assert.deepEqual(await page.locator('.msg.user mark').allTextContents(), ['pencil'])
  await page.keyboard.press('Escape')
  await page.waitForSelector('.msg.user mark', { state: 'detached' })
})

test('a new answer in an open conversation shows from its start', async () => {
  await newConversation()
  await send(`long answer\n\n${Array.from({ length: 80 }, (_, i) => `Line ${i + 1}`).join('\n\n')}`)
  await page.waitForSelector('.msg.conclusion >> text=Line 80')
  const answerTop = () =>
    page.evaluate(() => {
      const list = document.querySelector('.messages')
      return [...list.querySelectorAll('.msg.conclusion')].at(-1).getBoundingClientRect().top - list.getBoundingClientRect().top
    })
  await until(async () => Math.abs((await answerTop()) - 20) < 5)
})

test('navigation menus stay reachable as a narrow window gets shorter', async (t) => {
  t.after(() => page.setViewportSize({ width: 1400, height: 900 }))
  await page.setViewportSize({ width: 844, height: 390 })
  await page.click('.subbar-right > .more')
  const menu = page.locator('.menu.more')
  for (const height of [390, 200, 390]) {
    await page.setViewportSize({ width: 844, height })
    const bounds = await menu.boundingBox()
    assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= height - 8, JSON.stringify(bounds))
  }
  await page.setViewportSize({ width: 844, height: 200 })
  await menu.getByText('Project settings', { exact: true }).click()
  await page.waitForSelector('.form')
  await page.click('.project-tab.active')
})

test('safe areas protect the page and fixed dialogs', async (t) => {
  // Synthetic CSS insets test layout arithmetic, not a native device or its keyboard.
  const insets = { top: 24, right: 44, bottom: 34, left: 44 }
  const css = fs.readFileSync(path.join(ROOT, 'web/style.css'), 'utf8')
    .replace(/env\(safe-area-inset-(top|right|bottom|left)\)/g, (_, side) => `${insets[side]}px`)
  const style = await page.addStyleTag({ content: css })
  t.after(async () => {
    await style.evaluate((el) => el.remove())
    await page.setViewportSize({ width: 1400, height: 900 })
  })
  for (const viewport of [{ width: 1024, height: 768 }, { width: 390, height: 844 }, { width: 844, height: 250 }]) {
    await page.setViewportSize(viewport)
    const main = await page.locator('.app main').boundingBox()
    assert.ok(main.y + main.height <= viewport.height - insets.bottom, JSON.stringify(main))
    await page.click('.account')
    const bounds = await page.locator('.account-dialog').boundingBox()
    assert.ok(bounds.x >= insets.left && bounds.y >= insets.top && bounds.x + bounds.width <= viewport.width - insets.right && bounds.y + bounds.height <= viewport.height - insets.bottom, JSON.stringify(bounds))
    await page.getByRole('button', { name: 'Done', exact: true }).click()
  }
})

test('window resizing keeps unsaved file edits, focus and selection', async (t) => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const previous = page.url()
  const file = path.join(PROJECT, 'resize.txt')
  fs.writeFileSync(file, 'saved text')
  t.after(async () => {
    fs.rmSync(file, { force: true })
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.goto(previous)
  })
  await page.goto(`${base}/#/p/${project.id}/files/f/resize.txt`)
  await page.locator('.cm-content').fill('unsaved resize text')
  await page.keyboard.press('Control+Home')
  for (let i = 0; i < 7; i++) await page.keyboard.press('Shift+ArrowRight')
  await page.evaluate(() => { window.resizeEditor = document.querySelector('.cm-content') })
  for (const [width, height] of [[1024, 768], [860, 600], [390, 844], [844, 390], [861, 600], [1200, 800]]) {
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(100)
    assert.deepEqual(await page.evaluate(() => ({
      same: window.resizeEditor === document.querySelector('.cm-content'),
      focused: document.activeElement === window.resizeEditor,
      selection: getSelection().toString(),
      text: window.resizeEditor.textContent,
    })), { same: true, focused: true, selection: 'unsaved', text: 'unsaved resize text' })
    assert.equal(await page.getByText('Unsaved changes', { exact: true }).count(), 1)
  }
  await page.locator('.editor-page button[title="Save (Ctrl+S)"]').click()
  await until(() => fs.readFileSync(file, 'utf8') === 'unsaved resize text')
})

test('window resizing keeps conversation search, text selection and scroll position', async (t) => {
  const previous = page.url()
  t.after(async () => {
    await page.setViewportSize({ width: 1400, height: 900 })
    await page.goto(previous)
  })
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: Array.from({ length: 120 }, (_, i) => `Resize line ${i}`).join('\n\n') })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('.msg.conclusion')
  await page.keyboard.press('Control+f')
  await page.locator('.find-bar input').fill('Resize line')
  await page.waitForTimeout(200)
  await page.evaluate(() => {
    const text = document.querySelector('.msg.conclusion .md p').firstChild
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 4)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
    window.resizeMessages = document.querySelector('.messages')
    window.resizeMessages.scrollTop = 400
  })
  for (const [width, height] of [[861, 600], [860, 600], [390, 844], [844, 390], [1200, 800]]) {
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(100)
    assert.equal(await page.locator('.find-bar input').inputValue(), 'Resize line')
    const state = await page.evaluate(() => ({ same: window.resizeMessages === document.querySelector('.messages'), selection: getSelection().toString(), scroll: window.resizeMessages.scrollTop }))
    assert.equal(state.same, true)
    assert.equal(state.selection, 'Echo')
    assert.ok(Math.abs(state.scroll - 400) < 32, JSON.stringify(state))
    if (height < 400) {
      await page.locator('.composer').scrollIntoViewIfNeeded()
      const composer = await page.locator('.composer').boundingBox()
      const thread = await page.locator('.thread').boundingBox()
      assert.ok(composer.y >= thread.y && composer.y + composer.height <= thread.y + thread.height + 1)
    }
  }
  await page.click('.modes button[title="Browser"]')
  await page.locator('.composer textarea').fill('browser resize draft')
  await page.evaluate(() => {
    window.resizeComposer = document.querySelector('.composer textarea')
    window.resizeComposer.setSelectionRange(3, 9)
    window.resizeMessages.scrollTop = 400
  })
  for (const [width, height] of [[390, 844], [844, 390], [1024, 768], [600, 400], [1200, 800]]) {
    await page.setViewportSize({ width, height })
    await page.waitForTimeout(100)
    assert.deepEqual(await page.evaluate(() => ({
      same: window.resizeComposer === document.querySelector('.composer textarea'),
      focus: document.activeElement === window.resizeComposer,
      start: window.resizeComposer.selectionStart,
      end: window.resizeComposer.selectionEnd,
      value: window.resizeComposer.value,
    })), { same: true, focus: true, start: 3, end: 9, value: 'browser resize draft' })
    assert.equal(await page.evaluate(() => window.resizeMessages === document.querySelector('.messages')), true)
    if (width > 860) assert.ok(Math.abs(await page.locator('.messages').evaluate((el) => el.scrollTop) - 400) < 32)
  }
  await page.click('.modes button[title="Chat"]')
})

test('agent settings fit the viewport and apply right away', async () => {
  await newConversation()
  for (const viewport of [{ width: 1400, height: 900 }, { width: 900, height: 600 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.click('.agent-btn')
    await page.waitForSelector('.agent-menu')
    const bounds = await page.locator('.agent-menu').evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, overflow: el.scrollWidth - el.clientWidth }
    })
    assert.ok(bounds.left >= 0 && bounds.top >= 0 && bounds.right <= viewport.width && bounds.bottom <= viewport.height, JSON.stringify(bounds))
    assert.ok(bounds.overflow <= 1, JSON.stringify(bounds))
    await page.keyboard.press('Escape')
    await page.waitForSelector('.agent-menu', { state: 'detached' })
  }
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.click('.agent-btn')
  await page.locator('.ap-agent', { hasText: 'Codex' }).click()
  assert.equal(await page.locator('.ap-model.selected b').innerText(), 'Default')
  await page.locator('.ap-effort button', { hasText: 'Low' }).click()
  assert.equal(await page.locator('.ap-effort button.selected').innerText(), 'Low')
  assert.match(await page.locator('.agent-btn').innerText(), /Low/)
  await page.click('.conv-head h2')
  await page.waitForSelector('.agent-menu', { state: 'detached' })
  // A click beside the menu inside the composer closes it too.
  await page.click('.agent-btn')
  await page.click('.composer textarea')
  await page.waitForSelector('.agent-menu', { state: 'detached' })
})

test('changing provider or model selects automatic permissions on desktop and phone', async () => {
  await newConversation()
  for (const viewport of [{ width: 1400, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.click('.agent-btn')
    for (const [provider, mode] of [['Codex', 'Approve for me'], ['OpenCode', 'Auto'], ['Claude Code', 'Auto']]) {
      await page.locator('.ap-agent', { hasText: provider }).click()
      const automatic = page.getByRole('radio', { name: mode, exact: false })
      await until(async () => await automatic.getAttribute('aria-checked') === 'true')
      await page.getByRole('radiogroup', { name: 'Permissions', exact: true }).getByRole('radio').first().click()
      await page.locator('.ap-model').last().click()
      await until(async () => await automatic.getAttribute('aria-checked') === 'true')
    }
    for (const [provider, model] of [['Antigravity', 'Gemini Neon'], ['Grok Build', 'Fake Grok']]) {
      await page.locator('.ap-agent', { hasText: provider }).click()
      await page.locator('.ap-model', { hasText: model }).click()
      assert.equal(await page.locator('.ap-model.selected b').innerText(), model)
      assert.equal(await page.locator('.ap-model', { hasText: 'Default' }).count(), 0)
      assert.equal(await page.getByRole('radio', { name: /Ask for approval/ }).getAttribute('aria-checked'), 'true')
      assert.equal(await page.locator('.quick-btn').count(), 0)
    }
    for (const name of ['Pi', 'fx']) {
      await page.locator('.ap-agent', { hasText: name }).click()
      const mode = page.getByRole('radiogroup', { name: 'Permissions', exact: true }).getByRole('radio')
      assert.equal(await mode.count(), 1)
      assert.equal(await mode.getAttribute('aria-checked'), 'true')
      await page.locator('.agent-menu input[placeholder="Default"]').fill('fake/model')
      await page.locator('.ap-effort button', { hasText: 'Low' }).click()
      assert.match(await page.locator('.agent-btn').innerText(), /Low/)
    }
    await page.locator('.ap-agent', { hasText: 'Claude Code' }).click()
    await page.keyboard.press('Escape')
    await page.waitForSelector('.agent-menu', { state: 'detached' })
  }
  await page.setViewportSize({ width: 1400, height: 900 })
})

test('the status bar warns about what keeps Savor from working, after a delay for the relay', async (t) => {
  const bin = path.join(TMP, 'opencode'), off = bin + '.off'
  fs.renameSync(bin, off)
  t.after(async () => { if (fs.existsSync(off)) fs.renameSync(off, bin); await api('GET', '/agents?refresh=1') })
  await api('GET', '/agents?refresh=1')
  assert.equal(await page.locator('.status-health').count(), 0)
  await api('PUT', '/agent', { provider: 'opencode' })
  await page.click('.status-health.high')
  await page.waitForSelector('.health-row >> text=OpenCode is not installed')
  await page.click('.health-row button:has-text("Choose agent")')
  await page.waitForSelector('.account-dialog')
  await page.click('.account-dialog .dialog-head .icon-btn')
  await api('PUT', '/agent', { provider: 'claude' })
  await page.waitForSelector('.status-health', { state: 'detached' })

  // A relay that can't be reached only shows once it stayed away for the delay.
  const closed = await freePort()
  await api('PUT', '/relay', { url: `http://127.0.0.1:${closed}`, enabled: true })
  assert.equal((await api('GET', '/health')).body.length, 0)
  await page.waitForSelector('.status-health.medium')
  await page.click('.status-health')
  await page.click('.health-row button:has-text("Open remote access")')
  assert.equal(new URL(page.url()).hash, '#/devices')
  await api('PUT', '/relay', { url: null, enabled: false })
  await page.waitForSelector('.status-health', { state: 'detached' })
  await page.goBack()
})

test('errors retain their provider after switching agents', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const t = (await api('POST', `/projects/${project.id}/threads`, { text: 'fail: Session limit reached', agent: project.agent })).body
  const route = `/projects/${project.id}/threads/${t.id}`
  await until(async () => (await api('GET', route)).body.messages.some((m) => m.kind === 'error'))
  await api('PATCH', route, { agent: { ...project.agent, provider: 'codex', permissionMode: 'on-request' } })
  await page.goto(`${base}/#/p/${project.id}/t/${t.id}`)
  await page.waitForSelector('.msg.error')
  assert.equal(await page.locator('.msg.error .msg-head b').innerText(), 'Claude Code')
  assert.equal((await api('GET', route)).body.messages.find((m) => m.kind === 'error').modelInfo.provider, 'claude')
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('a Claude Code that is too old says how to update it', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  fs.writeFileSync(AGENT_LOG + '.outdated', '')
  const t = (await api('POST', `/projects/${project.id}/threads`, { text: 'hello', agent: project.agent })).body
  const route = `/projects/${project.id}/threads/${t.id}`
  await until(async () => (await api('GET', route)).body.messages.some((m) => m.kind === 'error'))
  fs.rmSync(AGENT_LOG + '.outdated')
  assert.equal(
    (await api('GET', route)).body.messages.find((m) => m.kind === 'error').text,
    "Claude Code is too old for Savor (error: unknown option '--permission-prompts'). Update it with `claude update` and send your message again.",
  )
  await api('POST', `${route}/messages`, { text: 'hello again' })
  await until(async () => (await api('GET', route)).body.messages.some((m) => m.kind === 'conclusion' && m.text === 'Echo: hello again'))
})

test('historical approvals render and failed conversation loads can be retried', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const t = (await api('POST', `/projects/${project.id}/threads`, { text: 'historical approval' })).body
  const endpoint = `${base}/api/projects/${project.id}/threads/${t.id}`
  await until(async () => !(await api('GET', `/projects/${project.id}/threads/${t.id}`)).body.busy)
  let fail = true
  await page.route(endpoint, async (route) => {
    if (fail) return route.fulfill({ status: 500, json: { error: 'Temporary read failure' } })
    const response = await route.fetch()
    const data = await response.json()
    data.messages.splice(1, 0, { id: 'historical-approval', kind: 'approval', ts: t.createdAt, approval: { tool: 'Bash', input: { command: 'pwd' }, status: 'allowed' } })
    data.messages.splice(2, 0, { id: 'historical-error', kind: 'error', ts: t.createdAt, text: 'Earlier session limit' })
    data.thread.agent.provider = 'codex'
    await route.fulfill({ response, json: data })
  })
  const errors = []
  const collect = (error) => errors.push(error.message)
  page.on('pageerror', collect)
  try {
    await page.goto(`${base}/#/p/${project.id}/t/${t.id}`)
    await page.waitForSelector('text=Could not load this conversation')
    fail = false
    await page.getByRole('button', { name: 'Try again' }).click()
    await page.waitForSelector('#msg-historical-approval')
    assert.match(await page.locator('#msg-historical-approval').innerText(), /Allowed/)
    assert.equal(await page.locator('#msg-historical-error .msg-head b').innerText(), 'Claude Code')
    assert.ok(await page.locator('.composer textarea').isVisible())
    assert.deepEqual(errors, [])
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.locator('.msg.conclusion button[title="Copy message"]').click()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Echo: historical approval')
  } finally {
    page.off('pageerror', collect)
    await page.unroute(endpoint)
  }
})

test('questions are answered in one reply', async (t) => {
  await newConversation()
  await send('ask: Ship it?')
  await page.waitForSelector('.option')
  // On a phone "Send answers" fits into the bar without the buttons before it running into each other.
  t.after(() => page.setViewportSize({ width: 1400, height: 900 }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForSelector('.composer.answering .composer-bottom')
  const overlaps = await page.locator('.composer-bottom').evaluate((bar) => {
    const items = [...bar.children].filter((el) => el.getClientRects().length).map((el) => [el.className, el.getBoundingClientRect()])
    const agent = bar.querySelector('.agent-btn')
    return [
      ...items.filter(([, r], i) => i && r.left < items[i - 1][1].right - 1).map(([name]) => name),
      ...(agent.scrollWidth > agent.clientWidth + 1 ? ['agent-btn content'] : []),
      ...(bar.scrollWidth > bar.clientWidth + 1 ? ['bar'] : []),
    ]
  })
  assert.deepEqual(overlaps, [])
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.waitForSelector('.sec.for-you .card.active .chip.blocked >> text=Question')
  // The filters show one group as a flat list.
  await page.click('.conv-list .filter:has-text("For you")')
  await page.waitForSelector('.conv-list .cards:not(:has(.sec)) .card.active')
  await page.click('.conv-list .filter:has-text("Working")')
  assert.equal(await page.locator('.conv-list .card.active').count(), 0, 'a conversation waiting for an answer is not working')
  await page.click('.conv-list .filter:has-text("All")')
  assert.deepEqual(await page.locator('.option:not(.other)').allTextContents(), ['NoRecommended', 'Yes'], 'the recommended option comes first')
  assert.ok(await page.locator('.composer button:has-text("Send answers")').isDisabled(), 'nothing is sent before every question has an answer')
  await page.click('.option:has-text("Yes")')
  await page.fill('.composer textarea', 'Tag the release too.')
  await page.click('.composer button:has-text("Send answers")')
  await page.waitForSelector('text=Selected: Yes')
  await page.waitForSelector('text=Comment: Tag the release too.')
})

test('picked answers stay with their conversation until they are sent', async () => {
  await newConversation()
  await send('ask: Ship it?')
  await page.waitForSelector('.option')
  const asked = await page.evaluate(() => location.hash)
  const back = async () => {
    await page.goto(`${base}/${asked}`)
    await page.waitForSelector('.option')
  }
  await page.click('.option:has-text("Yes")')
  await newConversation()
  await back()
  await page.waitForSelector('.option.selected:has-text("Yes")')
  // A free answer survives switching conversations and reloading the page.
  await page.fill('.option.other .other-answer', 'On Friday')
  await page.goto(`${base}/#/all/inbox`)
  await page.reload()
  await page.waitForSelector('.conv-list h2:has-text("Inbox")')
  await back()
  assert.equal(await page.inputValue('.option.other .other-answer'), 'On Friday')
  await page.click('.composer button:has-text("Send answers")')
  await page.waitForSelector('text=Answer: On Friday')
  assert.equal(await page.evaluate((id) => localStorage.getItem(`savor-answers:${id}`), asked.split('/').at(-1)), null)
})

test('Enter sends the answers from a picked option, Alt+Enter also opens the next conversation', async () => {
  await newConversation()
  await send('ask: Ship it?')
  await page.waitForSelector('.option')
  // With another conversation waiting, Enter still only sends.
  await newConversation()
  await send('ask: Ship it?')
  await page.click('.option:has-text("Yes")')
  const here = await page.evaluate(() => location.hash)
  await page.keyboard.press('Enter')
  await page.waitForSelector('text=Selected: Yes')
  assert.equal(await page.evaluate(() => location.hash), here)
  await newConversation()
  await send('ask: Ship it?')
  await page.click('.option:has-text("Yes")')
  const last = await page.evaluate(() => location.hash)
  await page.keyboard.press('Alt+Enter')
  await page.waitForFunction((h) => location.hash !== h, last)
})

test('a comment can be sent before every question is answered', async () => {
  await newConversation()
  await send('ask: Ship it?')
  await page.waitForSelector('.option')
  await page.fill('.composer textarea', 'Drop this, try another way.')
  await page.click('.composer button:has-text("Send comment")')
  await page.waitForSelector('text=Not answered')
  await page.waitForSelector('text=Comment: Drop this, try another way.')
  await page.waitForSelector('.answered:has-text("Skipped")')
  assert.equal(await page.locator('.card.active .chip.blocked').count(), 0, 'nothing waits for the user anymore')
})

test("the user's input passes over open questions, another agent's leaves them open", async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const threads = `/projects/${project.id}/threads`
  const sender = (await api('POST', threads, { text: 'plan the release', agent: { provider: 'claude' } })).body
  const target = (await api('POST', threads, { text: 'ask: Ship it?', agent: { provider: 'claude' } })).body
  const t = `${threads}/${target.id}`
  const settled = (check) => until(async () => {
    const { messages, busy, thread, decisions } = (await api('GET', t)).body
    return !busy && messages.at(-1).kind === 'conclusion' && check(decisions, thread)
  })
  await settled((ds) => ds.length === 1)
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${sender.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  await client.callTool({ name: 'send_to_conversation', arguments: { id: target.id, text: 'ask: Tag it?' } })
  await client.close()
  await settled((ds) => ds.length === 2)
  // Both questions wait for the user and can be answered.
  await settled((ds, thread) => ds.every((d) => !d.resolved) && thread.needsYou)
  await page.goto(`${base}/#/p/${project.id}/t/${target.id}`)
  await page.waitForSelector('.question:has-text("Ship it?") .option')
  await page.waitForSelector('.question:has-text("Tag it?") .option')
  assert.equal(await page.locator('.complete-actions').count(), 0)
  // The user's own message passes over them, and the conversation can be finished.
  await api('POST', `${t}/messages`, { text: 'never mind' })
  await settled((ds, thread) => ds.every((d) => d.resolved) && !thread.needsYou)
  await page.waitForSelector('.complete-actions button:has-text("Finish")')
  assert.equal(await page.locator('.answered:has-text("Skipped")').count(), 2)
  // Deleting the conversation takes its decisions with it.
  await api('DELETE', t)
  const decisionsDir = path.join(PROJECT, '.savor', 'decisions')
  assert.ok(!fs.readdirSync(decisionsDir).some((f) => JSON.parse(fs.readFileSync(path.join(decisionsDir, f), 'utf8')).threadId === target.id))
})

test('approvals are routed to the user, "Always allow" remembers the rule', async () => {
  await newConversation()
  await send('approve: now')
  await page.waitForSelector('.approval >> text=Allow')
  await page.click('.approval button:has-text("Always allow")')
  await page.waitForSelector('text=Permission: allow always')
  await send('approve: again')
  await page.waitForSelector('.approval:has(button:has-text("Deny"))')
  await page.click('.approval button:has-text("Deny")')
  await page.waitForSelector('text=Permission: deny')
})

test('an MCP server can ask to open a page, as a link with Done and Decline', async () => {
  await newConversation()
  await send('open-page: https://docs.example/sign-in')
  await page.waitForSelector('.approval:has-text("docs asks you to open a page") >> text=Sign in to Docs.')
  assert.equal(await page.locator('.approval a.approval-link').getAttribute('href'), 'https://docs.example/sign-in')
  await page.click('.approval button:has-text("Done, continue")')
  await page.waitForSelector('text=Page: accept')
  // Only web pages become links.
  await send('open-page: javascript:alert(1)')
  await page.waitForSelector('text=Page: refused')

  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'open-page: https://docs.example/codex', agent: { provider: 'codex', permissionMode: 'default' } })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  let approval
  await until(async () => (approval = (await api('GET', t)).body.messages.find((m) => m.approval?.status === 'pending')))
  assert.equal(approval.approval.url, 'https://docs.example/codex')
  await api('POST', `${t}/approvals/${approval.id}`, { choice: 'decline' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Codex page: decline'))
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('an MCP server can ask to fill in a form, answered with what the user entered', async () => {
  await newConversation()
  await send('fill-form: Tell us about the release.')
  const form = page.locator('.approval:has-text("docs asks for details"):has-text("Tell us about the release.") form')
  await form.locator('input[name="name"]').fill('Ada')
  await form.locator('input[name="count"]').fill('3')
  await form.locator('select[name="color"]').selectOption({ label: 'Blue' })
  assert.equal(await form.locator('label:has-text("Notify me") input').isChecked(), true)
  await form.locator('button:has-text("Submit")').click()
  await page.waitForSelector('text=Form: accept {"name":"Ada","count":3,"notify":true,"color":"b"}')
  await send('fill-form: Once more.')
  await page.click('.approval:has-text("Once more.") button:has-text("Decline")')
  await page.waitForSelector('text=Form: decline null')

  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'fill-form: Who are you?', agent: { provider: 'codex', permissionMode: 'default' } })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  let approval
  await until(async () => (approval = (await api('GET', t)).body.messages.find((m) => m.approval?.status === 'pending')))
  assert.deepEqual(approval.approval.fields.map((f) => [f.name, f.type, f.required]), [['name', 'string', true], ['color', 'enum', false]])
  // The server checks what comes back against the form.
  assert.equal((await api('POST', `${t}/approvals/${approval.id}`, { choice: 'accept', content: { color: 'b' } })).status, 400)
  assert.equal((await api('POST', `${t}/approvals/${approval.id}`, { choice: 'accept', content: { name: 'Ada', color: 'green' } })).status, 400)
  await api('POST', `${t}/approvals/${approval.id}`, { choice: 'accept', content: { name: 'Ada', color: 'b', extra: 1 } })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Codex form: accept {"name":"Ada","color":"b"}'))
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test("an agent's own clarifying questions become decisions", async () => {
  await newConversation()
  await send('native-ask: Which color?')
  const other = page.locator('.option.other textarea.other-answer')
  await other.fill('Purple')
  const oneLine = (await other.boundingBox()).height
  await other.fill('A long answer that wraps onto more lines. '.repeat(10))
  assert.ok((await other.boundingBox()).height > oneLine * 2)
  await other.fill('Purple')
  await page.click('.composer button:has-text("Send answers")')
  await page.waitForSelector('text=Answered: Purple')
})

test('new projects start with the default agent set on this computer', async () => {
  assert.equal((await api('GET', '/agent')).body.permissionMode, 'auto')
  assert.equal((await api('GET', '/me')).body.setup, false, 'this computer already has projects')
  assert.equal((await api('PUT', '/agent', { permissionMode: 'nope' })).status, 400)
  const agent = (await api('PUT', '/agent', { permissionMode: 'auto', reasoning: 'max' })).body
  assert.equal(agent.permissionMode, 'auto')
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'default-agent'), create: true })).body
  assert.deepEqual(project.agent, agent)
  await api('DELETE', `/projects/${project.id}`)
  await api('PUT', '/agent', { permissionMode: 'acceptEdits', reasoning: 'high' })
})
