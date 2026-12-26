import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { crc32 } from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'
import { TMP, PROJECT, AGENT_LOG, browser, page, token, base, api, until, send, gitIn, agentRuns, pairDevice, setupRepository } from './e2e.mjs'

before(setupRepository)

test('the terminal starts with a shell per folder and worktree, opens and closes more, on paired devices only once allowed here', async (ctx) => {
  // A failure in the middle must not leave a phone-sized window to the tests after it.
  ctx.after(() => page.setViewportSize({ width: 1400, height: 900 }))
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const t = `/projects/${project.id}/terminal`
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'terminal work', worktree: 'term/wt' })).body

  // The panel follows the open conversation into its worktree, and the shell runs there.
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.click('.subbar button[title^="Terminal"]')
  await page.waitForSelector('.terminal-place.on >> text=term/wt')
  await page.waitForFunction(() => document.querySelector('.terminal-screen .xterm-rows')?.textContent.trim())
  // Opened on request, the shell takes the focus.
  await page.waitForFunction(() => document.activeElement?.closest('.terminal-screen'))
  await page.keyboard.type('pwd; echo $((6*7))-terminal\n')
  await page.waitForSelector('.terminal-screen >> text=42-terminal')
  await page.evaluate(() => { window.resizeTerminal = document.querySelector('.terminal-screen .xterm') })
  const resizeTerms = (await api('GET', t)).body.terminals.map((term) => term.id)
  for (const [width, height] of [[860, 600], [390, 844], [844, 390], [1400, 900]]) {
    const resized = page.waitForResponse(`${base}/api${t}/resize`)
    await page.setViewportSize({ width, height })
    await resized
    await page.waitForFunction(() => document.querySelector('.terminal-screen')?.textContent.includes('42-terminal'))
    // Says what happened when it fails now and then in CI: which terminal is shown and whether the old one is still on the page.
    const shown = await page.evaluate(() => ({ same: window.resizeTerminal === document.querySelector('.terminal-screen .xterm'), connected: window.resizeTerminal?.isConnected, screens: document.querySelectorAll('.terminal-screen').length, on: document.querySelector('.terminal-place.on')?.textContent }))
    assert.ok(shown.same, `the terminal was drawn anew at ${width}x${height}: ${JSON.stringify(shown)}`)
    assert.deepEqual((await api('GET', t)).body.terminals.map((term) => term.id), resizeTerms)
    assert.ok((await page.textContent('.terminal-screen')).includes('42-terminal'))
  }
  // Back in the project with the panel still open, the conversation keeps it.
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.terminal-screen .xterm-rows')?.textContent.trim())
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(await page.evaluate(() => document.activeElement?.matches('.composer textarea')), true)
  assert.ok((await page.textContent('.terminal-screen')).includes(path.basename(thread.worktree.path)))
  const { places, terminals } = (await api('GET', t)).body
  assert.deepEqual(places.map((p) => p.branch), [null, 'term/wt'])
  assert.deepEqual(places[1].threads, [thread.id])
  assert.deepEqual(terminals.map((x) => [x.path, x.running]), [[project.path, false], [thread.worktree.path, true]])
  assert.equal((await api('POST', `${t}/open`, { id: 'nope', cols: 80, rows: 24 })).status, 404)
  assert.equal((await api('POST', t, { path: TMP })).status, 404)

  // More terminals open in any folder, and close again.
  await page.click('.terminal-bar button[title="New terminal"]')
  await page.click('.terminal-bar .menu button:has-text("term/wt")')
  await page.waitForSelector('.terminal-place.on >> text=term/wt 2')
  await until(async () => (await api('GET', t)).body.terminals.filter((x) => x.running).length === 2)
  await page.click('.terminal-place.on button[title="Close terminal"]')
  await page.waitForSelector('.terminal-place.on >> text=term/wt')
  assert.deepEqual((await api('GET', t)).body.terminals.map((x) => [x.path, x.running]), [[project.path, false], [thread.worktree.path, true]])
  const id = terminals[1].id

  // A paired device gets it only once it is switched on for that device at this computer, and loses it when it is switched off.
  const device = await pairDevice('CI terminal')
  const other = await pairDevice('CI no terminal')
  const deviceId = (await api('GET', '/devices')).body.find((d) => d.name === 'CI terminal').id
  const wt = thread.worktree.path
  assert.equal((await api('GET', t, undefined, device)).status, 403)
  assert.equal((await api('POST', `${t}/input`, { id, data: 'touch from-device\r' }, device)).status, 403)
  assert.equal((await api('PATCH', `/devices/${deviceId}`, { terminal: true }, device)).status, 403)
  assert.equal((await api('PATCH', `/devices/${deviceId}`, { terminal: true })).status, 200)
  assert.equal((await api('GET', '/devices')).body.find((d) => d.id === deviceId).terminal, true)
  assert.equal((await api('GET', t, undefined, device)).status, 200)
  assert.equal((await api('GET', t, undefined, other)).status, 403)
  const stream = await fetch(`${base}/api${t}/stream?id=${id}`, { headers: { cookie: device } })
  const reader = stream.body.getReader()
  let seen = ''
  while (!seen.includes('42-terminal')) seen += new TextDecoder().decode((await reader.read()).value)
  await api('POST', `${t}/input`, { id, data: 'touch from-device\r' }, device)
  await until(() => fs.existsSync(path.join(wt, 'from-device')))
  await api('PATCH', `/devices/${deviceId}`, { terminal: false })
  const outcome = await Promise.race([
    (async () => {
      for (;;) if ((await reader.read()).done) return 'ended'
    })().catch(() => 'ended'),
    new Promise((resolve) => setTimeout(() => resolve('still open'), 3000)),
  ])
  assert.equal(outcome, 'ended')
  assert.equal((await api('GET', t, undefined, device)).status, 403)

  // Deleting the worktree ends its shell.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.click('.terminal-bar button[title="Maximize"]')
  await page.click('.terminal-bar button[title="Close"]')
  await page.waitForSelector('.terminal-panel', { state: 'detached' })
  assert.equal(await page.locator('.conversations').isVisible(), true)
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.click('.subbar button[title="Terminal"]')
  await page.click('.terminal-bar button[title="Restore"]')
  await page.click('.terminal-bar button[title="Close"]')
  await api('DELETE', `/projects/${project.id}/worktrees?path=${encodeURIComponent(wt)}`)
  assert.deepEqual((await api('GET', t)).body.terminals.map((x) => [x.path, x.running]), [[project.path, false]])
})

test("a conversation continues in the agent's own terminal UI", async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'before the terminal' })).body
  const url = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', url)).body.messages.some((m) => m.text === 'Echo: before the terminal'))
  await until(async () => !(await api('GET', url)).body.busy)
  const sid = (await api('GET', url)).body.thread.agentSessions[0].sessionId

  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.click('.thread-head button[title="More"]')
  await page.click('.menu button:has-text("Open in terminal")')
  // A new terminal in the conversation's folder resumes the agent's session there.
  await page.waitForSelector(`.terminal-screen >> text=--resume ${sid}`)
  const { terminals } = (await api('GET', `/projects/${project.id}/terminal`)).body
  assert.equal(terminals.filter((x) => x.path === project.path).length, 2)
  await page.click('.terminal-place.on button[title="Close terminal"]')
  await page.click('.terminal-bar button[title="Close"]')
  await api('PATCH', url, { completed: true })
})

test('a shell command in a message runs in the terminal with one click', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'Run this:\n\n```bash\necho $((6*7))-clicked\n```\n\n```js\nconsole.log(1)\n```\n\n```\nnpm test\n```' })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('.msg .md-command')
  // The shell block and the one without a language get the button, the js block doesn't.
  assert.equal(await page.locator('.msg .md-command').count(), 2)
  await page.click('.msg .md-command >> nth=0 >> button:has-text("Run in terminal")')
  await page.waitForSelector('.terminal-screen >> text=42-clicked')
  await page.click('.terminal-bar button[title="Close"]')
  await api('PATCH', `/projects/${project.id}/threads/${thread.id}`, { completed: true })
})

test("links to Savor and to the project's files and folders stay in the app", async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  fs.mkdirSync(path.join(PROJECT, 'docs'), { recursive: true })
  fs.writeFileSync(path.join(PROJECT, 'docs', 'notes.md'), '# Notes\n')
  const other = (await api('POST', `/projects/${project.id}/threads`, { text: 'The other one' })).body
  const savor = `http://localhost:4317/#/p/${project.id}/t/${other.id}`
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: `[chat](${savor}) [notes](${PROJECT}/docs/notes.md:1) [folder](${PROJECT}/docs) [web](https://example.com)` })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  const link = (text) => page.locator(`.msg .md a:has-text("${text}")`).first()
  await link('chat').waitFor()
  assert.equal(await link('chat').getAttribute('href'), `#/p/${project.id}/t/${other.id}`)
  assert.equal(await link('chat').getAttribute('target'), null)
  assert.equal(await link('web').getAttribute('target'), '_blank')
  await link('notes').click()
  await until(async () => (await page.evaluate(() => location.hash)) === `#/p/${project.id}/files/f/${encodeURIComponent('docs/notes.md')}/1`)
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await link('folder').click()
  await page.waitForSelector('.file-view >> text=A folder')
  await page.waitForSelector('.file-tree a:has-text("notes.md")')
  await api('PATCH', `/projects/${project.id}/threads/${other.id}`, { completed: true })
  await api('PATCH', `/projects/${project.id}/threads/${thread.id}`, { completed: true })
})

test('in the inbox, the context menu and the run button reach the project of the conversation', async (t) => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'Inbox run:\n\n```bash\necho $((6*8))-inbox\n```' })).body
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: 'en-US' })
  t.after(() => context.close())
  await context.addCookies(await page.context().cookies())
  await context.addInitScript(() => {
    window.savorDesktop = { pickFolder: async () => null, checkForUpdates: async () => null, installUpdate: async () => {}, onUpdateReady: () => {}, setContextActions: (root, cb) => ((window.contextRoot = root), (window.contextAction = cb)) }
  })
  const tab = await context.newPage()
  await tab.goto(`${base}/#/all/inbox/${project.id}/${thread.id}`)
  // The inbox offers the context menu's actions for the project of the open conversation.
  await tab.waitForFunction((root) => window.contextRoot === root, project.path)
  // It has no terminal, so running a command opens the conversation in its project.
  await tab.click('.msg .md-command button:has-text("Run in terminal")')
  await tab.waitForURL(`${base}/#/p/${project.id}/t/${thread.id}`)
  await tab.waitForSelector('.terminal-screen >> text=48-inbox')
  await tab.click('.terminal-bar button[title="Close"]')
  await api('PATCH', `/projects/${project.id}/threads/${thread.id}`, { completed: true })
})

test('on a touch screen, the terminal pastes from the clipboard and shows its text for copying', async (t) => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, locale: 'en-US' })
  t.after(() => context.close())
  await context.addCookies(await page.context().cookies())
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  await context.addInitScript(() => localStorage.setItem('savor-prefs', JSON.stringify({ terminalOpen: true })))
  const tab = await context.newPage()
  await tab.goto(`${base}/#/p/${project.id}`)
  await tab.waitForFunction(() => document.querySelector('.terminal-screen .xterm-rows')?.textContent.trim())
  const enter = () => tab.focus('.terminal-screen textarea').then(() => tab.keyboard.press('Enter'))

  // The paste key reads the clipboard within the tap.
  await tab.evaluate(() => navigator.clipboard.writeText('echo $((6*9))-pasted'))
  await tab.tap('.terminal-keys button[aria-label="Paste"]')
  await tab.waitForSelector('.terminal-screen >> text=echo $((6*9))-pasted')
  await enter()
  await tab.waitForSelector('.terminal-screen >> text=54-pasted')

  // Where the clipboard can't be read, the text goes in through a dialog.
  await tab.evaluate(() => (navigator.clipboard.readText = () => Promise.reject(new Error('denied'))))
  tab.once('dialog', (d) => d.accept('echo $((7*9))-typed'))
  await tab.tap('.terminal-keys button[aria-label="Paste"]')
  await tab.waitForSelector('.terminal-screen >> text=echo $((7*9))-typed')
  await enter()
  await tab.waitForSelector('.terminal-screen >> text=63-typed')

  // With the keyboard open, the panel takes the part of the page it leaves visible, down to the prompt.
  await tab.focus('.terminal-screen textarea')
  await tab.keyboard.type('seq 1 80\n')
  await tab.waitForSelector('.terminal-screen >> text=80')
  const keyboard = (height) => tab.evaluate((h) => {
    if (h) Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => h })
    else delete visualViewport.height
    visualViewport.dispatchEvent(new Event('resize'))
  }, height)
  await keyboard(400)
  await tab.waitForFunction(() => document.querySelector('.terminal-panel[data-typing]')?.getBoundingClientRect().height === 400)
  await until(async () => (await tab.locator('.terminal-screen .xterm-cursor').boundingBox())?.y < 400 - 50)
  await keyboard(0)
  await tab.waitForSelector('.terminal-panel[data-typing]', { state: 'detached' })

  // The copy key shows the whole buffer as selectable text, scrolled to its end, until it is tapped again.
  await tab.tap('.terminal-keys button[aria-label="Select text to copy"]')
  const shown = await tab.locator('.terminal-text').textContent()
  assert.match(shown, /54-pasted[\s\S]*63-typed/)
  assert.equal(await tab.locator('.terminal-text').evaluate((el) => getComputedStyle(el).userSelect), 'text')
  await tab.tap('.terminal-keys button[aria-label="Back to the terminal"]')
  await tab.waitForSelector('.terminal-text', { state: 'detached' })
  await tab.click('.terminal-bar button[title="Close"]')
})

test('text from the context menu runs in a new or an open conversation of another project', async (t) => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const other = (await api('POST', '/projects', { path: path.join(TMP, 'elsewhere-target'), name: 'Elsewhere Target', create: true })).body
  const source = (await api('POST', `/projects/${project.id}/threads`, { text: 'plan both sides' })).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${source.id}`)).body.messages.some((m) => m.text === 'Echo: plan both sides'))
  // The desktop shell's bridge, faked: the test plays the clicks of its context menu.
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: 'en-US' })
  t.after(() => context.close())
  await context.addCookies(await page.context().cookies())
  await context.addInitScript(() => {
    window.savorDesktop = { pickFolder: async () => null, checkForUpdates: async () => null, installUpdate: async () => {}, onUpdateReady: () => {}, setContextActions: (_root, cb) => (window.contextAction = cb) }
  })
  const tab = await context.newPage()
  await tab.goto(`${base}/#/p/${project.id}/t/${source.id}`)
  await tab.waitForFunction(() => window.contextAction)
  const user = async (pid, tid, text) => (await api('GET', `/projects/${pid}/threads/${tid}`)).body.messages.find((m) => m.kind === 'user' && m.text.startsWith(text))?.text

  await tab.evaluate(() => window.contextAction('elsewhere', 'Add the same endpoint here'))
  await tab.selectOption('.elsewhere-dialog select >> nth=0', other.id)
  await tab.click('.elsewhere-dialog button:has-text("Start")')
  await tab.waitForSelector('.elsewhere-dialog >> text=Started a new conversation in Elsewhere Target.')
  const [started] = (await api('GET', `/projects/${other.id}/threads`)).body
  let sent
  await until(async () => (sent = await user(other.id, started.id, 'Add the same endpoint here')))
  assert.match(sent, new RegExp(`\\n\\n---\\nFrom “.+” in ${project.name} \\(read_conversation id ${source.id}, project ${project.id}\\)$`))
  await tab.click('.elsewhere-dialog button:has-text("Done")')

  // Into the open conversation, edited and without the line naming its source.
  await tab.evaluate(() => window.contextAction('elsewhere', 'And a test'))
  await tab.selectOption('.elsewhere-dialog select >> nth=0', other.id)
  await tab.waitForSelector(`.elsewhere-dialog option[value="${started.id}"]`, { state: 'attached' })
  await tab.selectOption('.elsewhere-dialog select >> nth=1', started.id)
  await tab.fill('.elsewhere-dialog textarea', 'And a test for it')
  await tab.uncheck('.elsewhere-dialog input[type=checkbox]')
  await tab.press('.elsewhere-dialog textarea', 'Enter')
  await tab.click('.elsewhere-dialog button:has-text("Open conversation")')
  await tab.waitForURL(`**/#/p/${other.id}/t/${started.id}`)
  await until(async () => (await user(other.id, started.id, 'And a test')) === 'And a test for it')
  await api('DELETE', `/projects/${other.id}`)
})

test('a prompt fans out to several agents in worktrees of their own, and the picked one merges', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  assert.equal((await api('POST', `/projects/${project.id}/fanout`, { text: 'x', agents: [{ provider: 'claude' }] })).status, 400)
  const runs = (await api('POST', `/projects/${project.id}/fanout`, { text: 'Add a dark mode toggle', agents: [{ provider: 'claude' }, { provider: 'codex' }, { provider: 'claude' }] })).body
  const branches = runs.map((t) => t.worktree.branch)
  assert.ok(branches.every((b) => b.startsWith('add-a-dark-mode/')) && new Set(branches).size === 3, branches.join(', '))
  assert.equal(new Set(runs.map((t) => t.fanout.id)).size, 1)
  const id = runs[0].fanout.id
  for (const t of runs) await until(async () => (await api('GET', `/projects/${project.id}/threads/${t.id}`)).body.messages.some((m) => m.kind === 'conclusion'))
  const third = fs.realpathSync(runs[2].worktree.path)
  assert.ok(agentRuns().some((r) => r.agent === 'claude' && r.cwd && fs.existsSync(r.cwd) && fs.realpathSync(r.cwd) === third))

  // What each worktree changed shows up, committed or not; only Codex committed.
  const [a, b] = runs
  fs.writeFileSync(path.join(a.worktree.path, 'notes.txt'), 'one\ntwo\n')
  fs.writeFileSync(path.join(b.worktree.path, 'dark.css'), 'body {}\n')
  gitIn(b.worktree.path, 'add', '.')
  gitIn(b.worktree.path, 'commit', '-q', '-m', 'dark mode')
  let cmp = (await api('GET', `/projects/${project.id}/fanout/${id}`)).body
  assert.deepEqual(cmp.map((r) => r.changes.map((c) => [c.path, c.additions, c.deletions])), [[['notes.txt', 2, 0]], [['dark.css', 1, 0]], []])
  assert.deepEqual(cmp.map((r) => [r.worktree.ahead, r.worktree.dirty, r.merged]), [[0, true, false], [1, false, false], [0, false, false]])
  assert.equal(cmp[1].answer, 'Codex echo: Add a dark mode toggle')
  assert.equal((await api('GET', `/projects/${project.id}/fanout/nope`)).status, 404)

  // The list groups them; the comparison picks Codex's, merges it and deletes the other two worktrees.
  await page.goto(`${base}/#/p/${project.id}`)
  await page.click('.fan-head')
  await page.waitForSelector('.fan-col >> nth=2')
  await page.locator('.fan-col').nth(1).locator('button:has-text("Pick")').click()
  await page.click('.pick-dialog button:has-text("Merge and delete")')
  await page.waitForSelector('.fan-col.won')
  // The dialog closes once the other worktrees are deleted, which follows the merge.
  await page.waitForSelector('.pick-dialog', { state: 'detached' })
  assert.equal(fs.readFileSync(path.join(PROJECT, 'dark.css'), 'utf8'), 'body {}\n')
  cmp = (await api('GET', `/projects/${project.id}/fanout/${id}`)).body
  assert.deepEqual(cmp.map((r) => [!!r.worktree, r.merged, r.thread.completed]), [[false, false, true], [true, true, false], [false, false, true]])
  assert.deepEqual(cmp[1].changes.map((c) => c.path), ['dark.css'])
  assert.ok(!fs.existsSync(a.worktree.path))
  await api('DELETE', `/projects/${project.id}/worktrees?path=${encodeURIComponent(b.worktree.path)}`)
})

test('a stopped fan-out run reads as stopped, not as an error', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const runs = (await api('POST', `/projects/${project.id}/fanout`, { text: 'slow: compare', agents: [{ provider: 'claude' }, { provider: 'claude' }] })).body
  const read = async (t) => (await api('GET', `/projects/${project.id}/threads/${t.id}`)).body
  for (const t of runs) await until(async () => (await read(t)).busy)
  await api('POST', `/projects/${project.id}/threads/${runs[0].id}/stop`)
  await until(async () => (await read(runs[0])).messages.at(-1)?.text === 'Turn stopped.')
  await page.goto(`${base}/#/p/${project.id}/fan/${runs[0].fanout.id}`)
  await page.waitForSelector('.fan-col >> nth=1')
  assert.equal(await page.locator('.fan-col').nth(0).locator('.status').innerText(), 'Stopped')
  assert.equal(await page.locator('.fan-col .status.error').count(), 0)
  await api('POST', `/projects/${project.id}/threads/${runs[1].id}/stop`)
  await until(async () => (await read(runs[1])).messages.at(-1)?.text === 'Turn stopped.')
  for (const t of runs) await api('DELETE', `/projects/${project.id}/worktrees?path=${encodeURIComponent(t.worktree.path)}`)
})

test('Claude Code and Codex sessions of the project can be imported and continue', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const rec = (o) => JSON.stringify(o) + '\n'
  const claudeDir = path.join(TMP, 'claude', 'projects', PROJECT.replace(/[^a-zA-Z0-9]/g, '-'))
  fs.mkdirSync(claudeDir, { recursive: true })
  const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  fs.writeFileSync(
    path.join(claudeDir, `${sid}.jsonl`),
    [
      rec({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-29T10:00:00.000Z', sessionId: sid }),
      rec({ type: 'user', timestamp: '2026-09-29T10:00:01.000Z', sessionId: sid, cwd: PROJECT, isSidechain: false, message: { role: 'user', content: [{ type: 'text', text: 'Savor context:\n{"threadLabel":null}\n\nNew input:\nBuild the login page' }] } }),
      rec({ type: 'assistant', timestamp: '2026-09-29T10:00:02.000Z', sessionId: sid, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Starting.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } }),
      rec({ type: 'user', timestamp: '2026-09-29T10:00:03.000Z', sessionId: sid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
      rec({ type: 'assistant', timestamp: '2026-09-29T10:00:04.000Z', sessionId: sid, message: { role: 'assistant', content: [{ type: 'text', text: 'Done: the login page exists.' }] } }),
      rec({ type: 'user', timestamp: '2026-09-29T10:00:05.000Z', sessionId: sid, isMeta: true, message: { role: 'user', content: '[Image: a screenshot]' } }),
      rec({ type: 'user', timestamp: '2026-09-29T10:00:06.000Z', sessionId: sid, message: { role: 'user', content: '<local-command-stdout>x</local-command-stdout>' } }),
      rec({ type: 'user', timestamp: '2026-09-29T10:00:07.000Z', sessionId: sid, isSidechain: true, message: { role: 'user', content: [{ type: 'text', text: 'subagent prompt' }] } }),
    ].join(''),
  )
  fs.mkdirSync(path.join(TMP, 'claude', 'projects', '-elsewhere'), { recursive: true })
  fs.writeFileSync(path.join(TMP, 'claude', 'projects', '-elsewhere', 'ffffffff-0000-4000-8000-000000000000.jsonl'), rec({ type: 'user', timestamp: '2026-09-29T10:00:01.000Z', message: { role: 'user', content: 'other project' } }))
  const codexDir = path.join(TMP, 'codex', 'sessions', '2026', '10', '01')
  fs.mkdirSync(codexDir, { recursive: true })
  const cid = '01a0fe68-0000-7020-bf38-bb0817cf96ee'
  fs.writeFileSync(
    path.join(codexDir, `rollout-2026-10-01T10-00-00-${cid}.jsonl`),
    [
      rec({ timestamp: '2026-10-01T10:00:00.000Z', type: 'session_meta', payload: { id: cid, timestamp: '2026-10-01T10:00:00.000Z', cwd: PROJECT, originator: 'codex_exec', cli_version: '0.159.0' } }),
      rec({ timestamp: '2026-10-01T10:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<cwd>x</cwd>\n</environment_context>' }, { type: 'input_text', text: '# AGENTS.md instructions\n\nbe nice' }] } }),
      rec({ timestamp: '2026-10-01T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Review the diff' }] } }),
      rec({ timestamp: '2026-10-01T10:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Looks good.' }] } }),
      rec({ timestamp: '2026-10-01T10:00:04.000Z', type: 'event_msg', payload: { type: 'task_complete' } }),
    ].join(''),
  )
  fs.writeFileSync(
    path.join(codexDir, 'rollout-2026-10-01T11-00-00-01a0fe68-1111-7020-bf38-bb0817cf96ee.jsonl'),
    rec({ timestamp: '2026-10-01T11:00:00.000Z', type: 'session_meta', payload: { id: '01a0fe68-1111-7020-bf38-bb0817cf96ee', timestamp: '2026-10-01T11:00:00.000Z', cwd: '/elsewhere' } }),
  )

  const list = (await api('GET', `/projects/${project.id}/import`)).body
  assert.deepEqual(
    list.map((s) => [s.provider, s.title, s.messages, s.imported]),
    [
      ['codex', 'Review the diff', 2, false],
      ['claude', 'Build the login page', 2, false],
    ],
  )
  const device = await pairDevice('CI phone 2')
  assert.equal((await api('GET', `/projects/${project.id}/import`, undefined, device)).status, 403)
  const sessions = list.map(({ provider, id }) => ({ provider, id }))
  const threads = (await api('POST', `/projects/${project.id}/import`, { sessions })).body
  assert.equal(threads.length, 2)
  const imported = threads.find((t) => t.agent.provider === 'claude')
  assert.deepEqual(imported.agentSessions, [{ provider: 'claude', sessionId: sid }])
  assert.equal(imported.createdAt, '2026-09-29T10:00:01.000Z')
  const t = `/projects/${project.id}/threads/${imported.id}`
  assert.deepEqual(
    (await api('GET', t)).body.messages.map((m) => [m.kind, m.text]),
    [
      ['user', 'Build the login page'],
      ['conclusion', 'Starting.\n\nDone: the login page exists.'],
    ],
  )
  assert.deepEqual((await api('GET', `/projects/${project.id}/threads/${threads.find((x) => x.agent.provider === 'codex').id}`)).body.messages.map((m) => m.text), ['Review the diff', 'Looks good.'])
  assert.ok((await api('GET', `/projects/${project.id}/import`)).body.every((s) => s.imported))
  assert.equal((await api('POST', `/projects/${project.id}/import`, { sessions })).body.length, 0)
  // Continuing resumes the agent's own session instead of starting a new one.
  await api('POST', `${t}/messages`, { text: 'continue' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Echo: continue'))
  const run = agentRuns().filter((r) => r.agent === 'claude').at(-1)
  assert.equal(run.argv[run.argv.indexOf('--resume') + 1], sid)
  // Deleting a conversation deletes the agent's transcript with it.
  await api('DELETE', t)
  await api('DELETE', `/projects/${project.id}/threads/${threads.find((x) => x.agent.provider === 'codex').id}`)
  assert.ok(!fs.existsSync(path.join(claudeDir, `${sid}.jsonl`)))
  assert.ok(!fs.existsSync(path.join(codexDir, `rollout-2026-10-01T10-00-00-${cid}.jsonl`)))
  assert.ok(fs.existsSync(path.join(TMP, 'claude', 'projects', '-elsewhere', 'ffffffff-0000-4000-8000-000000000000.jsonl')))
  assert.equal(fs.statSync(path.join(PROJECT, '.savor')).mode & 0o777, 0o700)
})

test('the workflow gallery fills the editor with a recipe', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  await page.goto(`${base}/#/p/${project.id}/workflows/gallery`)
  await page.click('.recipe:has-text("Standup notes")')
  await page.waitForSelector('text=New workflow from “Standup notes”')
  assert.equal(await page.inputValue('.form input[required]'), 'Standup notes')
  assert.equal(await page.inputValue('.form select'), '0 9 * * 1-5')
  await page.click('.form button[type=submit]')
  await page.waitForSelector('.side-list .card:has-text("Standup notes")')
  const wf = (await api('GET', `/projects/${project.id}/workflows`)).body.find((w) => w.name === 'Standup notes')
  assert.equal(wf.cron, '0 9 * * 1-5')
  assert.ok(wf.prompt.includes('standup notes'))
})

test('files open in the code editor, markdown and documents in the rich editor', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  fs.writeFileSync(path.join(PROJECT, 'hello.js'), 'const a = 1\n')
  await page.goto(`${base}/#/p/${project.id}/files/f/hello.js`)
  await page.click('.cm-editor .cm-content')
  await page.keyboard.press('Control+End')
  await page.keyboard.type('const b = 2')
  await page.waitForSelector('text=Unsaved changes')
  await page.keyboard.press('Control+s')
  await until(() => fs.readFileSync(path.join(PROJECT, 'hello.js'), 'utf8') === 'const a = 1\nconst b = 2')

  fs.writeFileSync(path.join(PROJECT, 'NOTES.md'), '# Notes\n\nSome **bold** text.\n')
  await page.goto(`${base}/#/p/${project.id}/files/f/NOTES.md`)
  await page.waitForSelector('.rich-content h1:has-text("Notes")')
  await page.waitForSelector('.rich-content strong:has-text("bold")')
  await page.click('.segmented button:has-text("Markdown")')
  await page.waitForSelector('.cm-editor')
  await page.click('.segmented button:has-text("Rich")')
  await page.waitForSelector('.rich-content')

  await page.click('.tree-head .icon-btn[title="New document"]')
  // The new document focuses its text a moment later; the title is typed after that.
  await page.waitForSelector('.ProseMirror-focused')
  await page.fill('.title-input', 'Launch plan')
  await page.click('.rich-content')
  await page.keyboard.type('# Plan')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Ship it')
  let doc
  await until(async () => (doc = (await api('GET', `/projects/${project.id}/docs`)).body.find((d) => d.title === 'Launch plan' && d.content.includes('Ship it')))).catch(async (error) => {
    assert.fail(`${error.message}: ${JSON.stringify((await api('GET', `/projects/${project.id}/docs`)).body)}`)
  })
  assert.equal(doc.content, '# Plan\n\nShip it\n')
  await page.waitForSelector('.editor-page >> text=Saved')

  // Tables, task lists and a literal & survive an edit in the rich editor.
  const table = (await api('POST', `/projects/${project.id}/docs`, { title: 'Inventory', content: '### Amps & Effects\n\n| Name | Count |\n| --- | --- |\n| Fender & Co | 2 |\n\n- [x] counted\n\nEnd' })).body
  await page.goto(`${base}/#/p/${project.id}/files/doc/${table.id}`)
  await page.click('.rich-content p:text-is("End")')
  await page.keyboard.press('End')
  await page.keyboard.type(' of list')
  await until(async () => (await api('GET', `/projects/${project.id}/docs/${table.id}`)).body.content.includes('End of list'))
  const saved = (await api('GET', `/projects/${project.id}/docs/${table.id}`)).body.content
  assert.match(saved, /^### Amps & Effects$/m)
  assert.match(saved, /^\| Fender & Co +\| 2 +\|$/m)
  assert.match(saved, /^- \[x\] counted$/m)
  // Markdown it can't keep, like an image, stays read-only there.
  const image = (await api('POST', `/projects/${project.id}/docs`, { title: 'Pictures', content: '![Logo](https://example.com/logo.png)\n' })).body
  await page.goto(`${base}/#/p/${project.id}/files/doc/${image.id}`)
  await page.waitForSelector('.rich-content[contenteditable=false]')
  await page.waitForSelector('text=Switch to Markdown to edit it.')
})

// A zip archive with its files stored uncompressed, enough for a .docx or .xlsx.
function zip(files) {
  const local = []
  const central = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt32LE(crc32(data), 14)
    head.writeUInt32LE(data.length, 18)
    head.writeUInt32LE(data.length, 22)
    head.writeUInt16LE(name.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    head.copy(entry, 12, 10, 26)
    entry.writeUInt16LE(name.length, 28)
    entry.writeUInt32LE(offset, 42)
    local.push(head, Buffer.from(name), data)
    central.push(entry, Buffer.from(name))
    offset += 30 + name.length + data.length
  }
  const size = central.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(central.length / 2, 8)
  end.writeUInt16LE(central.length / 2, 10)
  end.writeUInt32LE(size, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...local, ...central, end])
}

const OOXML = {
  types: (part, type) => `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}.main+xml"/></Types>`,
  rels: (links) => `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${links}</Relationships>`,
  rel: (id, type, target, external) => `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"${external ? ' TargetMode="External"' : ''}/>`,
}
const sheetXml = (rows) => `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`

test('PDFs, Word and Excel files open read-only, CSV also as a table', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const open = (file) => page.goto(`${base}/#/p/${project.id}/files/f/${encodeURIComponent(file)}`)

  // A Word document with markup in its text and a javascript: link, both other people's data.
  fs.writeFileSync(
    path.join(PROJECT, 'thesis.docx'),
    zip({
      '[Content_Types].xml': OOXML.types('word/document.xml', 'wordprocessingml.document'),
      '_rels/.rels': OOXML.rels(OOXML.rel('rId1', 'officeDocument', 'word/document.xml')),
      'word/_rels/document.xml.rels': OOXML.rels(OOXML.rel('rId9', 'hyperlink', 'javascript:alert(1)', true)),
      'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Chapter one</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Text &lt;img src=x onerror=alert(1)&gt; and </w:t></w:r><w:hyperlink r:id="rId9"><w:r><w:t>a link</w:t></w:r></w:hyperlink></w:p></w:body></w:document>',
    }),
  )
  await open('thesis.docx')
  await page.waitForSelector('.docx-page strong:has-text("Chapter one")')
  await page.waitForSelector('.docx-page >> text=Text <img src=x onerror=alert(1)> and')
  assert.equal(await page.locator('.docx-page img').count(), 0)
  assert.equal(await page.getAttribute('.docx-page a:has-text("a link")', 'href'), null)
  assert.equal(await page.getAttribute('.doc-head a:has-text("Download")', 'download'), 'thesis.docx')
  assert.equal(await page.locator('.cm-editor').count(), 0)

  // A workbook with two sheets; numbers read in the UI's language, without thousands separators like Excel's General format.
  fs.writeFileSync(
    path.join(PROJECT, 'budget.xlsx'),
    zip({
      '[Content_Types].xml': OOXML.types('xl/workbook.xml', 'spreadsheetml.sheet'),
      '_rels/.rels': OOXML.rels(OOXML.rel('rId1', 'officeDocument', 'xl/workbook.xml')),
      'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': OOXML.rels(OOXML.rel('rId1', 'worksheet', 'worksheets/sheet1.xml') + OOXML.rel('rId2', 'worksheet', 'worksheets/sheet2.xml')),
      'xl/worksheets/sheet1.xml': sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Cost</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Rent</t></is></c><c r="B2"><v>1250.5</v></c></row>'),
      'xl/worksheets/sheet2.xml': sheetXml('<row r="1"><c r="A1" t="inlineStr"><is><t>Second sheet</t></is></c></row>'),
    }),
  )
  await open('budget.xlsx')
  await page.waitForSelector('.sheet td:text-is("Rent")')
  await page.waitForSelector('.sheet td.num:text-is("1250.5")')
  await page.click('.segmented button:has-text("Notes")')
  await page.waitForSelector('.sheet td:text-is("Second sheet")')

  // CSV shows as a table, also behind Excel's byte order mark and with a quoted delimiter, and stays editable as text.
  fs.writeFileSync(path.join(PROJECT, 'amps.csv'), '\uFEFF"Name";Count\n"Fender; Co";2\n')
  await open('amps.csv')
  await page.waitForSelector('.sheet td:text-is("Fender; Co")')
  await page.waitForSelector('.sheet td:text-is("Name")')
  await page.click('.segmented button:has-text("Text")')
  await page.waitForSelector('.cm-editor')
  await page.click('.segmented button:has-text("Table")')
  await page.waitForSelector('.sheet td:text-is("Count")')

  // A PDF opens in the browser's viewer where there is one, otherwise it offers the download.
  fs.writeFileSync(path.join(PROJECT, 'manual.pdf'), '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')
  await open('manual.pdf')
  await page.waitForSelector('.doc-head a:has-text("Download")')
  if (await page.evaluate(() => navigator.pdfViewerEnabled)) await until(() => page.frames().some((f) => f.url().startsWith('chrome-extension://')))
  else await page.waitForSelector("text=PDFs can't be shown here on this device.")

  // Only a PDF is served inline: an HTML file of the project downloads instead of running as Savor's origin.
  fs.writeFileSync(path.join(PROJECT, 'page.html'), '<script>alert(1)</script>')
  const raw = (file) => fetch(`${base}/api/projects/${project.id}/file/raw?path=${encodeURIComponent(file)}`, { headers: { cookie: `savor_token=${token}` } })
  const pdf = await raw('manual.pdf')
  assert.equal(pdf.headers.get('content-type'), 'application/pdf')
  const html = await raw('page.html')
  assert.equal(html.headers.get('content-type'), 'application/octet-stream')
  assert.match(html.headers.get('content-disposition'), /^attachment/)
})

test('unpinned projects leave the tab bar and stay in the Projects menu', async () => {
  const other = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const row = `.menu a[href^="#/p/${other.id}"]`
  await page.goto(`${base}/#/p/${other.id}`)
  await page.goto(`${base}/#/all`)
  await page.click('text=Projects')
  await page.click(`${row} .pin`)
  await page.waitForSelector(`.project-tab[href^="#/p/${other.id}"]`, { state: 'detached' })
  assert.equal((await api('GET', '/projects')).body.find((p) => p.id === other.id).pinned, false)
  // Opened from the menu, it has a tab for as long as it is the project on screen.
  await page.click(row)
  await page.waitForSelector(`.project-tab.active[href^="#/p/${other.id}"]`)
  await page.click('text=Projects')
  await page.click(`${row} .pin`)
  await until(async () => (await api('GET', '/projects')).body.find((p) => p.id === other.id).pinned)
  await page.keyboard.press('Escape')
  await page.click('.conv-head h2')
})

test('tabs follow by name behind the ones fixed in place', async () => {
  const names = () => page.$$eval('.project-tab:not(.all-tab) .name', (els) => els.map((e) => e.textContent))
  const tab = (name) => `.project-tab[href^="#/p/${projects.find((p) => p.name === name).id}"]`
  const fixed = async () => (await api('GET', '/projects')).body.filter((p) => p.fixed).map((p) => p.name)
  const added = [(await api('POST', '/projects', { path: path.join(TMP, 'zebra'), create: true })).body, (await api('POST', '/projects', { path: path.join(TMP, 'aardvark'), create: true })).body]
  const projects = (await api('GET', '/projects')).body
  await page.goto(`${base}/#/all`)
  await page.waitForSelector(tab('zebra'))
  const before = await names()
  assert.deepEqual(before, [...before].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })))
  // Fixing the last tab keeps it, and the tabs before it, where they are.
  await page.click(tab(before.at(-1)), { button: 'right' })
  await page.click('.menu >> text=Keep in place')
  await until(async () => (await fixed()).length === before.length)
  assert.deepEqual(await fixed(), before)
  // A released tab follows by name again, behind the fixed ones.
  await page.click(tab(before[0]), { button: 'right' })
  await page.click('.menu >> text=Sort by name')
  await until(async () => (await names()).at(-1) === before[0])
  // Closing a tab releases it too.
  await page.click(tab(before[1]), { button: 'right' })
  await page.click('.menu >> text=Close tab')
  await until(async () => !(await fixed()).includes(before[1]))
  await api('PATCH', `/projects/${projects.find((p) => p.name === before[1]).id}`, { pinned: true })
  for (const name of await fixed()) await api('PATCH', `/projects/${projects.find((p) => p.name === name).id}`, { fixed: false })
  for (const p of added) await api('DELETE', `/projects/${p.id}`)
})

test('a draft stays with its conversation', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const threads = `/projects/${project.id}/threads`
  const one = (await api('POST', threads, { text: 'First conversation' })).body
  const other = (await api('POST', threads, { text: 'Second conversation' })).body
  for (const thread of [one, other]) await until(async () => !(await api('GET', `${threads}/${thread.id}`)).body.busy)
  const draft = () => page.inputValue('.composer textarea')
  await page.goto(`${base}/#/p/${project.id}/t/${one.id}`)
  await page.waitForSelector('.thread-head')
  await page.fill('.composer textarea', 'half a thought')
  await page.goto(`${base}/#/p/${project.id}/t/${other.id}`)
  await page.waitForSelector(`.card.active[href="#/p/${project.id}/t/${other.id}"]`)
  assert.equal(await draft(), '')
  await page.goto(`${base}/#/p/${project.id}/t/${one.id}`)
  await page.waitForSelector(`.card.active[href="#/p/${project.id}/t/${one.id}"]`)
  assert.equal(await draft(), 'half a thought')
  // Sending it clears the draft.
  await page.press('.composer textarea', 'Enter')
  await page.waitForSelector('text=Echo: half a thought')
  await page.reload()
  await page.waitForSelector('.thread-head')
  assert.equal(await draft(), '')
})

test('typing / lists the skills of the agent and runs the one picked', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const skills = async (provider) => (await api('GET', `/projects/${project.id}/skills?provider=${provider}`)).body.map((s) => s.name)
  // Each agent reports its own skills and commands. Claude Code's commands for the terminal UI stay out,
  // as do the skills Codex has switched off; Codex's own commands come last.
  assert.deepEqual(await skills('claude'), ['greet', 'tools:lint', 'code-review', 'compact', 'btw'])
  assert.deepEqual(await skills('codex'), ['greet', 'review', 'compact', 'goal', 'mcp', 'btw'])
  assert.deepEqual(await skills('opencode'), ['review', 'btw'])

  await page.goto(`${base}/#/p/${project.id}/new`)
  await page.waitForSelector('text=What do you want to build?')
  await page.fill('.composer textarea', '/')
  await page.waitForSelector('.slash button.selected:has-text("/greet")')
  assert.equal(await page.locator('.slash button').count(), 4)
  // The list narrows while the name is typed, and Enter completes the name instead of sending.
  await page.keyboard.type('li')
  await page.waitForSelector('.slash button.selected:has-text("/tools:lint")')
  await page.keyboard.press('Enter')
  assert.equal(await page.inputValue('.composer textarea'), '/tools:lint ')
  assert.equal(await page.locator('.slash').count(), 0)
  await page.fill('.composer textarea', '/')
  await page.keyboard.press('ArrowDown')
  await page.waitForSelector('.slash button.selected:has-text("/tools:lint")')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Tab')
  await page.keyboard.type('Robin')
  await page.keyboard.press('Enter')
  // Claude Code got the command as a text block of its own, which is where it runs slash commands.
  await page.waitForSelector('text=Skill greet Robin')

  // Codex gets the skill itself next to the text.
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: '/greet Robin', agent: { provider: 'codex', permissionMode: 'default' } })).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.some((m) => m.text === 'Codex skill: greet from /fake/skills/greet/SKILL.md'))
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('a restart opens the conversation that was open last', async () => {
  const projects = (await api('GET', '/projects')).body
  const project = projects.find((p) => p.path === PROJECT)
  const thread = (await api('GET', `/projects/${project.id}/threads`)).body.find((t) => !t.completed)
  await page.goto(`${base}/#/all`)
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector(`.card.active[href="#/p/${project.id}/t/${thread.id}"]`)
  // The app starts on the bare URL, as the desktop app does after an update.
  await page.goto(`${base}/`)
  await page.waitForSelector(`.card.active[href="#/p/${project.id}/t/${thread.id}"]`)
})

test('a project tab returns to the page the project was left on, as its settings', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const other = (await api('POST', '/projects', { path: path.join(TMP, 'elsewhere'), name: 'Elsewhere', create: true })).body
  await page.goto(`${base}/#/p/${project.id}/settings`)
  await page.waitForSelector('text=Move folder')
  await page.goto(`${base}/#/p/${other.id}`)
  await page.click(`.project-tab[href^="#/p/${project.id}"]`)
  await page.waitForSelector('text=Move folder')
  assert.equal(new URL(page.url()).hash, `#/p/${project.id}/settings`)
  // Back on its conversations, the tab opens those again.
  await page.click('.subtab >> text=Conversations')
  await page.waitForSelector('.conv-head')
  await page.goto(`${base}/#/p/${other.id}`)
  await page.waitForSelector(`.project-tab.active[href^="#/p/${other.id}"]`)
  assert.ok(!(await page.getAttribute(`.project-tab[href^="#/p/${project.id}"]`, 'href')).includes('/settings'))
  await api('DELETE', `/projects/${other.id}`)
})

test('a project tab opens its topmost open conversation instead of a finished one, ready to type', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const finished = (await api('GET', `/projects/${project.id}/threads`)).body.find((t) => t.completed)
  const typing = () => page.waitForFunction(() => document.activeElement?.matches('.composer textarea'))
  await page.goto(`${base}/#/p/${project.id}/t/${finished.id}`)
  await page.waitForSelector('.thread-head')
  // Without an open conversation, the project starts a new one.
  const quiet = (await api('POST', '/projects', { path: path.join(TMP, 'quiet'), name: 'Quiet', create: true })).body
  await page.goto(`${base}/#/p/${quiet.id}`)
  await page.waitForSelector('text=What do you want to build?')
  await typing()
  await page.click(`.project-tab[href^="#/p/${project.id}"]`)
  const top = await page.locator('.cards .card').first().getAttribute('href')
  assert.notEqual(top, `#/p/${project.id}/t/${finished.id}`)
  await page.waitForSelector(`.card.active[href="${top}"]`)
  await typing()
})

test('a project with only working conversations opens a new chat unless a last chat is remembered', async () => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'working-only'), name: 'Working only', create: true })).body
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'slow: project opening', agent: { provider: 'claude' } })).body
  const url = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', url)).body.busy)
  await page.goto(`${base}/#/p/${project.id}`)
  await page.waitForURL(`${base}/#/p/${project.id}/new`)
  await page.waitForSelector('text=What do you want to build?')
  await page.fill('.composer textarea', 'Keep this draft')
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: project opening')
  await until(async () => !(await api('GET', url)).body.busy)
  await page.waitForSelector('.sec.for-you .card')
  assert.equal(await page.inputValue('.composer textarea'), 'Keep this draft')
  assert.equal(new URL(page.url()).hash, `#/p/${project.id}/new`)
  await page.goto(`${base}/#/p/${project.id}`)
  await page.waitForSelector(`.card.active[href="#/p/${project.id}/t/${thread.id}"]`)
  await api('POST', `${url}/messages`, { text: 'slow: remembered project opening' })
  await until(async () => (await api('GET', url)).body.busy)
  await page.goto(`${base}/#/all`)
  await page.click(`.project-tab[href^="#/p/${project.id}"]`)
  await page.waitForSelector(`.card.active[href="#/p/${project.id}/t/${thread.id}"]`)
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: remembered project opening')
  await until(async () => !(await api('GET', url)).body.busy)
})

test('the new conversation button opens a composer ready to type, in a project and in the inbox', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'hello', agent: { provider: 'claude' } })).body
  const typing = () => page.waitForFunction(() => document.activeElement?.matches('.composer textarea'))
  for (const from of [`/p/${project.id}/t/${thread.id}`, `/all/inbox/${project.id}/${thread.id}`]) {
    await page.goto(`${base}/#${from}`)
    await page.waitForSelector('.thread-head')
    await page.click('.conv-head .new-btn')
    await page.waitForSelector('text=What do you want to build?')
    await typing()
  }
})

test('/btw asks a copy of the agent session, also while it works, and stays out of the conversation', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'slow: long work', agent: { provider: 'claude' } })).body
  const url = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', url)).body.thread.agentSessions.length)
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.fill('.composer textarea', '/btw what are you doing?')
  await page.press('.composer textarea', 'Enter')
  const sid = (await api('GET', url)).body.thread.agentSessions[0].sessionId
  await page.waitForSelector(`.aside-answer >> text=Aside from ${sid} (fork): what are you doing?`)
  assert.equal(await page.inputValue('.composer textarea'), '')
  const messages = (await api('GET', url)).body.messages
  assert.ok(!messages.some((m) => m.text.includes('what are you doing')))
  assert.equal((await api('GET', url)).body.busy, true)
  await page.click('.aside button[aria-label="Close"]')
  assert.equal(await page.locator('.aside').count(), 0)
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: long work')
  await until(async () => (await api('GET', url)).body.messages.some((m) => m.text === 'Echo: long work'))

  // Codex answers in an ephemeral fork of its thread.
  const codex = (await api('POST', `/projects/${project.id}/threads`, { text: 'hello', agent: { provider: 'codex', permissionMode: 'default' } })).body
  await until(async () => !(await api('GET', `/projects/${project.id}/threads/${codex.id}`)).body.busy && (await api('GET', `/projects/${project.id}/threads/${codex.id}`)).body.messages.some((m) => m.text === 'Codex echo: hello'))
  const answer = await api('POST', `/projects/${project.id}/threads/${codex.id}/btw`, { text: 'which file?' })
  assert.equal(answer.body.text, 'Codex aside in fork-of-fake-codex-thread: which file?')
  assert.equal((await api('POST', `/projects/${project.id}/threads/${codex.id}/btw`, { text: ' ' })).status, 400)
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('a message streams into the conversation while Claude writes it, on screen and in the event stream', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const events = await fetch(`${base}/api/events`, { headers: { cookie: `savor_token=${token}` } })
  const reader = events.body.getReader()
  let seen = ''
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      seen += new TextDecoder().decode(value)
    }
  })().catch(() => {})
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'stream: hello world', agent: { provider: 'claude' } })).body
  const url = `/projects/${project.id}/threads/${thread.id}`
  // The escape cut off at the end waits for the rest.
  await until(async () => (await api('GET', url)).body.drafts[0]?.text === 'Streamed: hello world ')
  assert.equal((await api('GET', url)).body.drafts[0].kind, 'conclusion')
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('.msg.drafting.conclusion >> text=Streamed: hello world')
  fs.writeFileSync(AGENT_LOG + '.release', 'stream: hello world')
  await until(async () => (await api('GET', url)).body.messages.some((m) => m.kind === 'conclusion' && m.text === 'Streamed: hello world "done"'))
  assert.deepEqual((await api('GET', url)).body.drafts, [])
  await until(async () => (await page.locator('.msg.drafting').count()) === 0)
  await page.waitForSelector('.msg.conclusion >> text=Streamed: hello world "done"')
  await until(() => seen.includes('"draft":null'))
  assert.match(seen, /"type":"draft","projectId":"[^"]+","threadId":"[^"]+","draft":\{"kind":"conclusion","text":"Streamed: hello world "/)
  const run = fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.agent === 'claude').at(-1)
  assert.ok(run.argv.includes('--include-partial-messages'))

  // The label comes with the first message, without a call of its own.
  const labelled = (await api('POST', `/projects/${project.id}/threads`, { text: 'labelled: x', agent: { provider: 'claude' } })).body
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${labelled.id}`)).body.messages.some((m) => m.text === 'Labelled.'))
  assert.equal((await api('GET', `/projects/${project.id}/threads/${labelled.id}`)).body.thread.label.name, 'Labelled with the answer')

  // Codex streams only its own text: a direct answer as its final message, not the commentary before it.
  const codex = (await api('POST', `/projects/${project.id}/threads`, { text: 'answer: hello codex', agent: { provider: 'codex', permissionMode: 'default' } })).body
  const codexUrl = `/projects/${project.id}/threads/${codex.id}`
  await until(async () => (await api('GET', codexUrl)).body.drafts[0]?.text === 'Codex answer:')
  assert.equal((await api('GET', codexUrl)).body.drafts.length, 1)
  assert.equal((await api('GET', codexUrl)).body.drafts[0].kind, 'conclusion')
  fs.writeFileSync(AGENT_LOG + '.release', 'answer: hello codex')
  await until(async () => (await api('GET', codexUrl)).body.messages.some((m) => m.kind === 'conclusion' && m.text === 'Codex answer: hello codex'))
  assert.deepEqual((await api('GET', codexUrl)).body.drafts, [])
  // Its final text after a conclusion of its own stays hidden.
  const concluded = (await api('POST', `/projects/${project.id}/threads`, { text: 'hello', agent: { provider: 'codex', permissionMode: 'default' } })).body
  const concludedUrl = `/projects/${project.id}/threads/${concluded.id}`
  await until(async () => !(await api('GET', concludedUrl)).body.busy && (await api('GET', concludedUrl)).body.messages.some((m) => m.text === 'Codex echo: hello'))
  assert.equal((await api('GET', concludedUrl)).body.messages.filter((m) => m.kind === 'conclusion').length, 1)
  assert.ok(!seen.includes('"text":"Codex echo: hello"'))
  await reader.cancel()
  await reading
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('the fast lane answers right away without tools, beside the agent, and passes on what needs the project', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  // A new conversation's first question: no agent turn, the answer streams.
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'slow-quick: capital of France?', agent: { provider: 'claude' }, fast: true })).body
  const url = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', url)).body.drafts.some((d) => d.lane === 'fast'))
  let data = (await api('GET', url)).body
  assert.equal(data.answering, true)
  assert.equal(data.busy, false)
  assert.deepEqual(data.drafts.map((d) => [d.lane, d.kind, d.text]), [['fast', 'conclusion', 'Quick: slow-quick: ']])
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('.msg.fast-lane.drafting >> text=Quick: slow-quick:')
  fs.writeFileSync(AGENT_LOG + '.release', 'slow-quick')
  await until(async () => (await api('GET', url)).body.messages.some((m) => m.kind === 'conclusion' && m.lane === 'fast'))
  data = (await api('GET', url)).body
  assert.deepEqual(data.messages.map((m) => [m.kind, m.lane, m.text]), [['user', 'fast', 'slow-quick: capital of France?'], ['conclusion', 'fast', 'Quick: slow-quick: capital of France?']])
  assert.equal(data.messages[1].modelInfo.model, 'fake-sonnet')
  assert.deepEqual(data.thread.agentSessions, [])
  await page.waitForSelector('.msg.conclusion.fast-lane >> text=Fast lane')
  // No tools, MCP servers, hooks or project instructions.
  const fast = fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.agent === 'claude-fast').at(-1)
  for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence']) assert.ok(fast.argv.includes(flag), flag)
  assert.equal(fast.argv[fast.argv.indexOf('--tools') + 1], '')
  assert.ok(!fast.argv.includes('--mcp-config'))

  // A question that needs the project goes on to the agent, which also learns what the lane answered.
  await api('POST', `${url}/messages`, { text: 'recall, please handoff', fast: true })
  await until(async () => (await api('GET', url)).body.messages.some((m) => m.kind === 'conclusion' && !m.lane && m.text.startsWith('Handed over:')))
  data = (await api('GET', url)).body
  const handed = data.messages.find((m) => m.text === 'recall, please handoff')
  assert.equal(handed.handedOff, true)
  assert.equal(handed.lane, undefined)
  assert.match(data.messages.at(-1).text, /capital of France\?\n\n\[agent\] Quick: slow-quick: capital of France\?/)
  await page.waitForSelector('.lane-chip >> text=Passed to the agent')

  // While the agent works, the lane answers in between, and the agent's request stays its own.
  await api('POST', `${url}/messages`, { text: 'slow: long job' })
  await until(async () => (await api('GET', url)).body.busy)
  await api('POST', `${url}/messages`, { text: 'quick-recall two plus two', fast: true })
  await until(async () => (await api('GET', url)).body.messages.some((m) => m.lane === 'fast' && m.kind === 'conclusion' && m.text.includes('two plus two')))
  const recalled = (await api('GET', url)).body.messages.findLast((m) => m.lane === 'fast' && m.kind === 'conclusion').text
  assert.match(recalled, /\[agent\] Handed over:/)
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: long job')
  await until(async () => (await api('GET', url)).body.messages.some((m) => m.text === 'Echo: long job'))
  // The agent's next input names the quick exchange it didn't see.
  await api('POST', `${url}/messages`, { text: 'recall' })
  await until(async () => (await api('GET', url)).body.messages.filter((m) => m.text?.startsWith('Handed over:')).length === 2)
  assert.match((await api('GET', url)).body.messages.at(-1).text, /Quick questions the user asked Savor's fast lane since your last input[\s\S]*\[user\] quick-recall two plus two\n\n\[fast lane\] Quick:/)

  // The switch in the composer sends to the lane and stays on, on this device.
  await page.click('.quick-btn')
  assert.equal(await page.getAttribute('.quick-btn', 'aria-pressed'), 'true')
  await send('from the switch')
  await until(async () => (await api('GET', url)).body.messages.some((m) => m.lane === 'fast' && m.kind === 'conclusion' && m.text === 'Quick: from the switch'))
  await page.click('.quick-btn')
  assert.equal(await page.getAttribute('.quick-btn', 'aria-pressed'), 'false')
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('input added to the running turn reaches the agent at its next step and belongs to the same request', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  for (const agent of [{ provider: 'claude' }, { provider: 'codex', permissionMode: 'default' }]) {
    const thread = (await api('POST', `/projects/${project.id}/threads`, { text: `slow: steered ${agent.provider}`, agent })).body
    const url = `/projects/${project.id}/threads/${thread.id}`
    await until(async () => (await api('GET', url)).body.busy)
    await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
    await page.fill('.composer textarea', 'use tabs')
    await page.press('.composer textarea', 'Control+Enter')
    await until(async () => (await api('GET', url)).body.messages.some((m) => m.text === 'use tabs' && m.delivered))
    // A queued one can be added from the queue too.
    await page.fill('.composer textarea', 'and spaces')
    await page.press('.composer textarea', 'Enter')
    await page.click('.queued-row button:has-text("Add to this turn")')
    await until(async () => (await api('GET', url)).body.messages.every((m) => m.delivered !== false))
    assert.equal((await api('GET', url)).body.busy, true)
    fs.writeFileSync(AGENT_LOG + '.release', `slow: steered ${agent.provider}`)
    const echo = agent.provider === 'claude' ? 'Echo: steered claude (added: use tabs, and spaces)' : 'Codex echo: slow: steered codex (added: use tabs, and spaces)'
    await until(async () => (await api('GET', url)).body.messages.some((m) => m.text === echo))
    await until(async () => !(await api('GET', url)).body.busy)
    // One request: the added input started no turn of its own.
    assert.equal((await api('GET', url)).body.messages.filter((m) => m.kind === 'conclusion').length, 1)
    await api('PATCH', url, { completed: true })
  }
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test("Codex's own commands run through the app-server methods behind them", async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: '/review', agent: { provider: 'codex', permissionMode: 'default' } })).body
  const said = async (text) => {
    await until(async () => (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.some((m) => m.kind === 'conclusion' && m.text === text))
    await until(async () => !(await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.busy)
  }
  const send = (text) => api('POST', `/projects/${project.id}/threads/${thread.id}/messages`, { text })
  await said('Codex review of uncommittedChanges')
  await send('/review only the tests')
  await said('Codex review of custom: only the tests')
  await send('/compact')
  await said('Context compacted.')
  await send('!ls -a')
  await said("```\n$ /bin/bash -lc 'ls -a'\nfake output\n```")
  // A goal keeps Codex working turn after turn; the request ends once the goal is met.
  await send('/goal ship it')
  await said('Codex goal met: ship it')
  const conclusions = (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.filter((m) => m.kind === 'conclusion')
  assert.ok(!conclusions.some((m) => m.text === 'Codex goal: halfway'))
  await send('/goal')
  await said('Goal (complete): ship it')
  await send('/goal clear')
  await said('Goal cleared.')
  await send('/mcp')
  await said('- docs: connected, oAuth\n- tracker: authenticationRequired, notLoggedIn')
  // Signing in to an MCP server opens its page and ends once Codex reports the sign-in.
  await send('/mcp login tracker')
  let approval
  await until(async () => (approval = (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.find((m) => m.approval?.status === 'pending')))
  assert.equal(approval.approval.url, 'https://auth.example/tracker')
  await api('POST', `/projects/${project.id}/threads/${thread.id}/approvals/${approval.id}`, { choice: 'accept' })
  await said('Signed in to tracker.')
  await api('PATCH', `/projects/${project.id}/threads/${thread.id}`, { completed: true })
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})
