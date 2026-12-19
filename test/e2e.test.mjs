// End-to-end tests: real daemon, real UI in headless Chromium, fake agents (test/fake-claude.mjs,
// test/fake-codex.mjs speaking the app-server protocol, test/fake-acp.mjs speaking ACP for OpenCode),
// a fake speech engine (test/fake-transcribe.mjs) behind Chromium's fake microphone and a fake GitHub CLI
// (test/fake-gh.mjs).
import { test, before, after } from 'node:test'
import { login } from './astra-login.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { crc32 } from 'node:zlib'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-e2e-'))
const HOME = path.join(TMP, 'home')
const PROJECT = path.join(TMP, 'project')
const AGENT_LOG = path.join(TMP, 'agents.jsonl') // the fake agents log their command lines here
let server, browser, page, port, token, base

// Stands in for the Pleasance API that files bug reports as issues, and for OpenAlex, Crossref, ORCID,
// doi.org and a publisher's PDF in the sources of academic writing. A search for "limited" finds OpenAlex
// out of budget, one for "offline" Crossref down as well.
const reports = []
// A PDF with one line of text per page, enough for pdf.js.
function pdfOf(pages) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  for (const [i, text] of pages.entries()) {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  }
  let out = '%PDF-1.4\n'
  const offsets = objs.map((o, i) => [out.length, (out += `${i + 1} 0 obj\n${o}\nendobj\n`)][0])
  const xref = out.length
  return `${out}xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
}
const SCHOLAR = {
  '/openalex/works/doi:10.1000/heat.1': { best_oa_location: null, locations: [{ pdf_url: 'http://127.0.0.1:0/gone.pdf' }, { pdf_url: '/pdf/heat.pdf' }] },
  '/doi/10.1000/heat.1': '@article{Miara_2022, title={Heat pumps in {old} buildings}, author={Miara, Ada and Ruhl, Ben}, journal={Energy Journal}, year={2022}, pages={10--12}, DOI={10.1000/heat.1}}',
  '/doi/10.1000/xmp.2': '@article{Ghost_2020, title={Ghosts in the machine}, author={Ghost, Anna}, year={2020}, DOI={10.1000/xmp.2}}',
  '/doi/10.1000/orcid.4': '@article{Ruhl_2021, title={District heating}, author={Ruhl, Ben}, year={2021}, DOI={10.1000/orcid.4}}',
  '/pdf/heat.pdf': pdfOf(['Heat pumps in old buildings.', 'Old buildings need lower flow temperatures.', 'Conclusions.']),
}
const feedbackApi = http.createServer(async (req, res) => {
  let body = ''
  for await (const c of req) body += c
  const url = decodeURIComponent(req.url)
  if (url.startsWith('/openalex/works?') && /limited|offline/.test(url)) return res.writeHead(429).end()
  if (url.startsWith('/crossref/works?')) {
    if (url.includes('offline')) return res.writeHead(503).end()
    const items = [{ DOI: '10.1000/Cross.3', title: ['Heat <i>networks</i>'], author: [{ given: 'Ada', family: 'Miara' }, { name: 'Heat Lab' }], issued: { 'date-parts': [[2019, 4]] }, 'container-title': ['Energy Journal'], 'is-referenced-by-count': 7, URL: 'https://doi.org/10.1000/cross.3' }]
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ message: { items } }))
  }
  if (url === '/orcid/v3.0/0000-0002-1825-0097/works') {
    const group = (doi, title, year, relationship = 'self') => ({ 'external-ids': { 'external-id': doi ? [{ 'external-id-type': 'doi', 'external-id-value': doi, 'external-id-relationship': relationship }] : [] }, 'work-summary': [{ 'put-code': title.length, title: { title: { value: title } }, 'publication-date': { year: { value: String(year) } }, 'journal-title': { value: 'Energy Journal' } }] })
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ group: [group(null, 'A talk without a DOI', 2023), group('https://doi.org/10.1000/orcid.4', 'District heating', 2021), group('10.1000/book.5', 'A chapter in a book', 2020, 'part-of')] }))
  }
  if (url.startsWith('/openalex/works?')) {
    const work = (id, doi, title, pdf) => ({ id: `https://openalex.org/${id}`, doi: doi && `https://doi.org/${doi}`, title, publication_year: 2022, authorships: [{ author: { display_name: 'Ada Miara' } }], primary_location: { source: { display_name: 'Energy Journal' } }, cited_by_count: 42, best_oa_location: pdf ? { pdf_url: pdf } : null })
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [work('W1', '10.1000/heat.1', 'Heat pumps in old buildings', '/pdf/heat.pdf'), work('W2', null, 'A work without a DOI')] }))
  }
  const known = Object.entries(SCHOLAR).find(([p]) => url.split('?')[0] === p)?.[1]
  if (known) {
    const local = (u) => (u?.startsWith('/') ? `http://127.0.0.1:${feedbackApi.address().port}${u}` : u)
    const value = typeof known === 'string' ? known : JSON.stringify({ ...known, locations: known.locations.map((l) => ({ pdf_url: local(l.pdf_url) })) })
    return res.writeHead(200).end(value)
  }
  if (req.method === 'GET') return res.writeHead(404).end()
  reports.push(JSON.parse(body))
  res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
})

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

const api = async (method, p, body, cookie = `savor_token=${token}`) => {
  const r = await fetch(`${base}/api${p}`, { method, headers: { connection: 'close', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).catch((e) => {
    throw new Error(`${method} ${p}: ${e.message} (${e.cause?.code ?? e.cause?.message ?? 'no cause'})`)
  })
  return { status: r.status, body: await r.json().catch(() => null) }
}

async function until(fn, ms = 10_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('timed out')
}

// Pairs over the LAN; this computer answers the request the device's code opened.
async function redeem(code, name, approve = true) {
  const reply = fetch(`${base}/api/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name, check: '042137' }) })
  let request
  await until(async () => (request = (await api('GET', '/devices/requests')).body.find((r) => r.name === name)))
  assert.deepEqual([request.via, request.check], ['lan', '042137'])
  await api('POST', `/devices/requests/${request.id}`, { approve })
  return reply
}

async function newConversation() {
  await page.click('.new-btn')
  await page.waitForSelector('text=What do you want to build?')
}

async function send(text) {
  await page.fill('.composer textarea', text)
  await page.keyboard.press('Enter')
}

async function startDaemon() {
  const entry = fs.existsSync(path.join(ROOT, 'dist/server/index.mjs')) ? 'dist/server/index.mjs' : 'bin/savor.js'
  server = spawn(process.execPath, ['--import', './test/fake-astra.mjs', path.join(ROOT, entry)], {
    env: {
      ...process.env,
      SAVOR_HOME: HOME,
      SAVOR_PORT: String(port),
      SAVOR_CLAUDE_BIN: path.join(ROOT, 'test/fake-claude.mjs'),
      SAVOR_CODEX_BIN: path.join(ROOT, 'test/fake-codex.mjs'),
      SAVOR_PI_BIN: path.join(ROOT, 'test/fake-pi.mjs'),
      SAVOR_FX_BIN: path.join(TMP, 'fx'),
      SAVOR_OPENCODE_BIN: path.join(TMP, 'opencode'),
      SAVOR_TRANSCRIBE_MODULE: path.join(ROOT, 'test/fake-transcribe.mjs'),
      SAVOR_GH_BIN: path.join(ROOT, 'test/fake-gh.mjs'),
      SAVOR_HEALTH_RELAY_MS: '1500',
      // Savor's own waits, cut short: between two looks at CI, and before a held answer reaches the agent.
      SAVOR_CI_POLL_MS: '500',
      SAVOR_CI_TICK_MS: '250',
      SAVOR_CI_LIVE_POLL_MS: '1000',
      SAVOR_HOLD_MS: '4000',
      SAVOR_PREVIEW_WAIT_MS: '500',
      SAVOR_PANDOC_BIN: path.join(ROOT, 'test/fake-pandoc.mjs'),
      SAVOR_FEEDBACK_URL: `http://127.0.0.1:${feedbackApi.address().port}/savor/feedback`,
      SAVOR_OPENALEX_URL: `http://127.0.0.1:${feedbackApi.address().port}/openalex`,
      SAVOR_DOI_URL: `http://127.0.0.1:${feedbackApi.address().port}/doi`,
      SAVOR_CROSSREF_URL: `http://127.0.0.1:${feedbackApi.address().port}/crossref`,
      SAVOR_ORCID_URL: `http://127.0.0.1:${feedbackApi.address().port}/orcid`,
      FAKE_AGENT_LOG: AGENT_LOG,
      CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'),
      CODEX_HOME: path.join(TMP, 'codex'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  await new Promise((resolve) => server.stdout.on('data', (d) => d.toString().includes('Savor running') && resolve()))
}

before(async () => {
  port = await freePort()
  base = `http://127.0.0.1:${port}`
  fs.mkdirSync(PROJECT)
  fs.symlinkSync(path.join(ROOT, 'test/fake-acp.mjs'), path.join(TMP, 'opencode'))
  fs.symlinkSync(path.join(ROOT, 'test/fake-acp.mjs'), path.join(TMP, 'fx'))
  // The default speech model counts as downloaded.
  fs.mkdirSync(path.join(HOME, 'models'), { recursive: true })
  fs.writeFileSync(path.join(HOME, 'models', 'parakeet-tdt-0.6b-v3-Q8_0.gguf'), '')
  await new Promise((resolve) => feedbackApi.listen(0, '127.0.0.1', resolve))
  await startDaemon()
  token = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8')).token
  browser = await chromium.launch({ executablePath: process.env.SAVOR_CHROMIUM, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
  page = await browser.newPage({ viewport: { width: 1400, height: 900 }, locale: 'en-US' })
  await page.goto(`${base}/?token=${token}`)
  // A fresh computer opens the setup; skipping it keeps the default agent.
  await page.click('text=Skip setup')
  await page.waitForSelector('.setup-dialog', { state: 'detached' })
})

after(async () => {
  await browser?.close()
  server?.kill()
  feedbackApi.close()
  // The daemon's preview browser and agents outlive it for a moment, and the browser keeps writing its profile.
  await until(() => !execFileSync('ps', ['-eo', 'args']).toString().includes(TMP))
  fs.rmSync(TMP, { recursive: true, force: true })
})

test('add a project and get a conclusion with next actions', async () => {
  await page.click('text=Projects')
  await page.click('text=Open any folder')
  await page.fill('.menu-form input', PROJECT)
  await page.click('.menu-form button')
  await page.waitForSelector('text=What do you want to build?')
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

test('input during a turn waits in the queue; "send now" interrupts', async () => {
  await newConversation()
  await send('slow: first')
  await page.waitForSelector('text=On it.')
  await send('second')
  await page.waitForSelector('.msg.queued >> text=second')
  assert.ok(await page.locator('.stop-work').isVisible())
  assert.match(await page.locator('.thread-sub .working').innerText(), /Working ·/)
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: first')
  await page.waitForSelector('text=Echo: first')
  await page.waitForSelector('text=Echo: second')
  assert.equal(await page.locator('.msg.queued').count(), 0)

  await send('slow: third')
  await page.waitForSelector('.working-row')
  await send('fourth')
  await page.click('.queued-row >> text=Stop work and send now')
  await page.waitForSelector('text=Echo: fourth')
  assert.equal(await page.locator('text=Echo: third').count(), 0, 'the interrupted turn did not conclude')
  assert.equal(await page.locator('text=error_during_execution').count(), 0, 'the interrupted turn shows no error')
})

test('stop ends a running turn, and the next input starts the agent again', async () => {
  await newConversation()
  await send('slow: stop me')
  await page.waitForSelector('.working-row')
  await send('queued behind it')
  await page.waitForSelector('.msg.queued >> text=queued behind it')
  await page.click('.composer .send.stop')
  await page.waitForSelector('.msg-card.error:has-text("Turn stopped.")')
  await page.waitForSelector('.composer .send.stop', { state: 'detached' })
  assert.equal(await page.locator('.stop-work').count(), 0)
  assert.equal(await page.locator('.msg.queued').count(), 1, 'what was queued stays queued after a stop')
  assert.equal(await page.locator('text=Echo: stop me').count(), 0, 'the stopped turn did not conclude')
  await page.waitForSelector('.thread-sub .status:has-text("Stopped")')
  assert.equal(await page.locator('.thread-sub .status.error').count() + (await page.locator('.card.active .error-badge').count()), 0, 'a stop is not an error')

  await page.click('.queued-row >> text=Remove')
  await send('after the stop')
  await page.waitForSelector('text=Echo: after the stop')
})

test('an agent that waits for background work between turns can be stopped', async () => {
  await newConversation()
  await send('background: long build')
  await page.waitForSelector('.thread-sub .working:has-text("Waiting for background work")')
  await page.waitForSelector('.working-row:has-text("Waiting for background work")')
  const [, projectId, threadId] = page.url().match(/#\/p\/([^/]+)\/t\/([^/]+)/)
  const t = `/projects/${projectId}/threads/${threadId}`
  assert.equal((await api('GET', `/projects/${projectId}/threads`)).body.find((x) => x.id === threadId).waiting, true)

  await page.click('.composer .send.stop')
  await page.waitForSelector('.msg-card.error:has-text("Turn stopped.")')
  await page.waitForSelector('.composer .send.stop', { state: 'detached' })
  assert.equal(await page.locator('.stop-work').count(), 0)
  const { waiting, processes } = (await api('GET', t)).body
  assert.equal(waiting, false)
  assert.equal(processes.length, 1, 'the process the agent started keeps running')

  await send('after the wait')
  await page.waitForSelector('text=Echo: after the wait')
  assert.equal((await api('POST', `/projects/${projectId}/processes/${processes[0].pid}/kill`)).status, 200)
})

test("background work inside the agent's own process counts as waiting and can be stopped", async () => {
  await newConversation()
  await send('own-background: first build')
  await page.waitForSelector('.thread-sub .working:has-text("Waiting for background work")')
  await page.click('.stop-work')
  await page.waitForSelector('.msg-card.error:has-text("Turn stopped.")')
  await page.waitForSelector('.stop-work', { state: 'detached' })

  // Left alone, the agent continues by itself when its background work is done.
  await send('own-background: second build')
  await page.waitForSelector('.thread-sub .working:has-text("Waiting for background work")')
  fs.writeFileSync(AGENT_LOG + '.release', 'own-background: second build')
  await page.waitForSelector('text=Echo: own-background: second build')
  await page.waitForSelector('.stop-work', { state: 'detached' })
})

test('plain text that ends a turn while the agent\'s own background work runs is no conclusion', async () => {
  await newConversation()
  await send('quiet-background: mockups')
  await page.waitForSelector('text=quiet-background: mockups')
  fs.writeFileSync(AGENT_LOG + '.release', 'quiet-background: mockups')
  await page.waitForSelector('text=Echo: quiet-background: mockups')
  const [, pid, tid] = (await page.evaluate(() => location.hash)).match(/#\/p\/([^/]+)\/t\/([^/?]+)/)
  const { messages } = (await api('GET', `/projects/${pid}/threads/${tid}`)).body
  assert.deepEqual(messages.filter((m) => m.kind === 'conclusion').map((m) => m.text), ['Echo: quiet-background: mockups'])
})

test('background work an agent leaves running after its conclusion can be stopped', async () => {
  await newConversation()
  await send('own-server: dev server')
  await page.waitForSelector('text=Echo: own-server: dev server')
  await page.waitForSelector('.thread-sub .status:has-text("Background work running")')
  await page.click('.composer .send.stop')
  await page.waitForSelector('.thread-sub .status:has-text("Background work running")', { state: 'detached' })
  assert.equal(await page.locator('.composer .send.stop').count(), 0)
  assert.equal(await page.locator('.msg-card.error').count(), 0, 'no request was cut off, so nothing is reported')
})

test("tasks Claude marks as ambient are no background work and can't be stopped", async () => {
  await newConversation()
  await send('ambient: watcher')
  await page.waitForSelector('text=Echo: ambient: watcher')
  assert.equal(await page.locator('.thread-sub .status:has-text("Background work running")').count(), 0)
  assert.equal(await page.locator('.composer .send.stop').count(), 0)
})

test("the agent's plan shows in the conversation, its subagents stop one by one, and it folds away when done", async () => {
  await newConversation()
  await send('plan: ship it')
  const card = page.locator('.plan-card')
  await card.locator('.plan-step.s-active:has-text("Writing the code…")').waitFor()
  assert.equal(await card.locator('.plan-head').innerText(), 'Plan\n1 of 3')
  // Done steps fold into one line.
  assert.equal(await card.locator('.plan-step').count(), 2)
  await card.locator('.plan-fold:has-text("1 done")').click()
  await card.locator('.plan-step.s-done:has-text("Read the code")').waitFor()

  const review = card.locator('.plan-agent:has-text("Review the change")')
  await review.locator('small:has-text("general-purpose · Reading the diff")').waitFor()
  await review.locator('.plan-stop').click()
  await review.locator('small:has-text("Stopped")').waitFor()
  assert.equal(await review.locator('.plan-stop').count(), 0)
  assert.equal(await card.locator('.plan-agent:has-text("npm test") .plan-stop').count(), 1, 'the background command still runs')

  fs.writeFileSync(AGENT_LOG + '.release', 'plan: ship it')
  await page.waitForSelector('text=Echo: plan: ship it')
  await card.waitFor({ state: 'detached' })
  const line = page.locator('.plan-done-line')
  assert.equal(await line.innerText(), 'Plan · 3 steps done · 1 agent · 1 background command')
  // The line stands in front of the conclusion and opens the plan again.
  assert.ok(await page.locator('.plan-done-line + .msg.conclusion').count())
  await line.locator('.plan-fold').click()
  assert.equal(await line.locator('.plan-step.s-done').count(), 3)
  await line.locator('.plan-agent:has-text("npm test") small:has-text("Background command · Done")').waitFor()
})

test('the activity log groups steps by request, filters them and shows one in full', async () => {
  await newConversation()
  await send('activity: tidy up')
  await page.waitForSelector('text=Tidied up.')
  await page.click('button.square[title="Activity"]')
  const log = page.locator('.activity')
  await log.locator('.activity-turn-head:has-text("activity: tidy up")').waitFor()
  assert.match(await log.locator('.activity-turn-meta').last().innerText(), /1 command · 1 edit/)
  await log.locator('.activity-filter button:has-text("Commands")').click()
  assert.deepEqual(await log.locator('.activity-row').allInnerTexts(), ['npm run lint -- --fix'])
  await log.locator('.activity-row').click()
  await log.locator('.activity-row.expanded .activity-detail').waitFor()
  await log.locator('.activity-filter button:has-text("Edits")').click()
  assert.deepEqual(await log.locator('.activity-row').allInnerTexts(), ['Edit · src/app.ts'])
  await page.click('button.square[title="Activity"]')
})

test("Codex's plan updates and subagents become the request's plan", async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'plan: codex', agent: { provider: 'codex' } })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Codex echo: plan: codex'))
  const input = (await api('GET', t)).body.messages.find((m) => m.kind === 'user')
  const plan = (await api('GET', `${t}/plans`)).body[input.id]
  assert.deepEqual(plan.steps, [{ text: 'Read the code', status: 'done' }, { text: 'Change it', status: 'active' }])
  assert.deepEqual(plan.agents.map((a) => [a.id, a.name, a.type, a.status]), [['sub-1', 'Check the tests', 'fake-mini', 'done']])
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('queued messages can be removed before they are sent', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'slow: busy' })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  const queued = (await api('POST', `${t}/messages`, { text: 'never mind' })).body
  assert.equal(queued.delivered, false)
  assert.equal((await api('DELETE', `${t}/messages/${queued.id}`)).status, 200)
  assert.equal((await api('DELETE', `${t}/messages/${thread.id}`)).status, 404)
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: busy')
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Echo: busy'))
  assert.ok(!(await api('GET', t)).body.messages.some((m) => m.text === 'never mind'))
})

test('Codex runs through the app-server protocol with approvals and questions', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'approve: run', agent: { provider: 'codex', permissionMode: 'default' } })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  let approval
  await until(async () => (approval = (await api('GET', t)).body.messages.find((m) => m.approval?.status === 'pending')))
  assert.deepEqual(approval.approval.options.map((o) => o.id), ['accept', 'acceptForSession', 'decline'])
  assert.equal((await api('POST', `${t}/approvals/${approval.id}`, { choice: 'nonsense' })).status, 400)
  await api('POST', `${t}/approvals/${approval.id}`, { choice: 'acceptForSession' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Codex permission: acceptForSession'))

  await api('POST', `${t}/messages`, { text: 'ask-native: Which one?' })
  let decision
  await until(async () => (decision = (await api('GET', t)).body.decisions.find((d) => !d.resolved)))
  assert.deepEqual(decision.options, ['Red', 'Blue'])
  await api('POST', `${t}/decisions`, { answers: [{ id: decision.id, selected: 1 }] })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Codex answered: Blue'))
  assert.equal((await api('GET', t)).body.decisions.find((d) => d.id === decision.id).origin, 'local')
  assert.ok((await api('GET', `${t}/activity`)).body.some((a) => a.type === 'command' && a.label === 'echo hi'))
  // A mode the provider does not have is refused, and the project's default agent goes back to Claude.
  assert.equal((await api('POST', `/projects/${project.id}/threads`, { text: 'x', agent: { provider: 'codex', permissionMode: 'bypassPermissions' } })).status, 400)
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('regression: Codex is asked for the conclusion it forgot, unless a subagent still runs or other input waits', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const threads = `/projects/${project.id}/threads`
  const start = async (text) => (await api('POST', threads, { text, agent: { provider: 'codex' } })).body.id
  const read = async (id) => (await api('GET', `${threads}/${id}`)).body
  const texts = async (id) => (await read(id)).messages.map((m) => m.text)
  const acknowledged = (id, idle) => until(async () => (({ busy, messages }) => messages.some((m) => m.kind === 'ack') && !(idle && busy))(await read(id)))

  // Acknowledged and stopped on plain text: Savor asks once and gets the conclusion.
  const forgot = await start('forget: the result')
  await until(async () => (await texts(forgot)).includes('Codex remembered: forget: the result'))
  assert.equal((await read(forgot)).messages.filter((m) => m.kind === 'ack').length, 1)

  // A subagent that still runs may report back by itself: Codex is left alone.
  const waits = await start('forget: subagent')
  await acknowledged(waits, true)
  await api('POST', `${threads}/${waits}/messages`, { text: 'after' })
  await until(async () => (await texts(waits)).includes('Codex echo: after'))
  assert.ok(!(await texts(waits)).some((t) => t?.startsWith('Codex remembered')))

  // "Send now" interrupts the turn for the input that waits, and that input goes first.
  const slow = await start('forget: slow')
  await acknowledged(slow)
  assert.equal((await api('POST', `${threads}/${slow}/messages`, { text: 'next' })).body.delivered, false)
  await api('POST', `${threads}/${slow}/send-now`)
  await until(async () => (await texts(slow)).includes('Codex echo: next'))
  assert.ok(!(await texts(slow)).some((t) => t?.startsWith('Codex remembered')))
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('OpenCode runs through the Agent Client Protocol', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'hello acp', agent: { provider: 'opencode', model: 'fake/model', reasoning: 'high', permissionMode: 'plan' } })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'ACP echo: hello acp'))
  assert.ok((await api('GET', `${t}/activity`)).body.some((a) => a.type === 'command' && a.label === 'ls -la'))
  // OpenCode takes the effort as a model variant and reports the context.
  assert.ok(agentRuns().some((r) => r.agent === 'opencode' && r['session/set_model'] === 'fake/model/high'))
  assert.ok(agentRuns().some((r) => r.agent === 'opencode' && r['session/set_mode'] === 'plan'))
  await until(async () => (await api('GET', t)).body.thread.context?.tokens === 4200)
  assert.equal((await api('GET', t)).body.thread.context.window, 100000)
  // A side question goes to a fork of the session.
  assert.equal((await api('POST', `${t}/btw`, { text: 'which file?' })).body.text, 'ACP aside: which file?')
  assert.ok(agentRuns().some((r) => r.agent === 'opencode' && r.fork === 'fake-acp-session'))
  await api('POST', `${t}/messages`, { text: 'approve: this' })
  let approval
  await until(async () => (approval = (await api('GET', t)).body.messages.find((m) => m.approval?.status === 'pending')))
  assert.deepEqual(approval.approval.options.map((o) => [o.id, o.kind]), [['allow_once', 'allow'], ['reject_once', 'deny']])
  await api('POST', `${t}/approvals/${approval.id}`, { choice: 'allow_once' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'ACP permission: allow_once'))
  // A slash command goes alone, so the agent runs it.
  await until(async () => !(await api('GET', t)).body.busy)
  await api('POST', `${t}/messages`, { text: '/review now' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'ACP command: /review now'))
  // OpenCode's todowrite tool calls become the request's plan; its ACP adapter never sends plan updates.
  const prompts = () => fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.agent === 'opencode' && r.prompt)
  // OpenCode gets the protocol as an instructions file for its system prompt; its prompts carry the reminder.
  assert.ok(prompts().some((r) => r.prompt.input === 'hello acp' && r.prompt.reminder && !r.prompt.protocol))
  assert.ok(prompts().some((r) => r.prompt.input === 'approve: this' && r.prompt.reminder && !r.prompt.protocol))
  await until(async () => !(await api('GET', t)).body.busy)
  await api('POST', `${t}/messages`, { text: 'todo: fix things' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'ACP todo: fix things'))
  const todoInput = (await api('GET', t)).body.messages.filter((m) => m.kind === 'user').at(-1)
  assert.deepEqual((await api('GET', `${t}/plans`)).body[todoInput.id].steps, [
    { text: 'Read the code', status: 'done' },
    { text: 'Change it', status: 'active' },
    { text: 'Test it', status: 'pending' },
  ])
  assert.ok(prompts().some((r) => r.prompt.input === 'todo: fix things' && r.prompt.reminder && !r.prompt.protocol))
  // OpenCode's subagents show up in the plan through their task tool calls.
  await until(async () => !(await api('GET', t)).body.busy)
  await api('POST', `${t}/messages`, { text: 'subagents: look around' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'ACP subagents: look around'))
  const subInput = (await api('GET', t)).body.messages.filter((m) => m.kind === 'user').at(-1)
  assert.deepEqual(
    (await api('GET', `${t}/plans`)).body[subInput.id].agents.map((a) => [a.id, a.name, a.type, a.status, a.kind]),
    [
      ['call7', 'Count files in folder', 'explore', 'failed', 'agent'],
      ['call8', 'Read a.txt content', 'explore', 'done', 'agent'],
    ],
  )
  // The protocol in the system prompt outlasts a compaction: the next prompt still carries only the reminder.
  await until(async () => !(await api('GET', t)).body.busy)
  await api('POST', `${t}/messages`, { text: 'hello again' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'ACP echo: hello again'))
  assert.ok(prompts().some((r) => r.prompt.input === 'hello again' && r.prompt.reminder && !r.prompt.protocol))
  // The MCP token travelled inside the protocol, not on the command line.
  const run = fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((r) => r.agent === 'opencode' && r.argv)
  assert.deepEqual(run.argv.slice(2), ['acp', '--print-logs', '--log-level', 'ERROR'])
  // The conversation's process got the protocol file; short processes that only ask the agent something don't.
  assert.ok(fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).some((r) => r.agent === 'opencode' && r.instructions?.[0] === true))
  // An agent that acknowledged and stopped without a conclusion is asked for it once.
  await until(async () => !(await api('GET', t)).body.busy)
  await api('POST', `${t}/messages`, { text: 'forget: the result' })
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.kind === 'conclusion' && m.text === 'ACP remembered: forget: the result'))
  const forgot = (await api('GET', t)).body.messages
  assert.equal(forgot.filter((m) => m.kind === 'ack' && m.text === 'Working on forget: the result').length, 1)
  let r
  // OpenCode 1.x only logs its free usage limit and never answers the prompt: the turn ends with that error and
  // tries again in an hour, since OpenCode doesn't tell when the limit resets.
  await until(async () => !(await api('GET', t)).body.busy)
  await api('POST', `${t}/messages`, { text: 'stuck: free' })
  await until(async () => (r = (await api('GET', t)).body).thread.resumeAt)
  assert.ok(r.messages.some((m) => m.kind === 'error' && m.text === 'Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go'))
  assert.ok(Math.abs(Date.parse(r.thread.resumeAt) - (Date.now() + 3600_000 + 60_000)) < 30_000)
  await api('POST', `${t}/stop`)
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('regression: an OpenCode shell call shows its command in the activity, not "bash"', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'shell: tail -f /dev/null', agent: { provider: 'opencode', model: 'fake/model', reasoning: '', permissionMode: 'build' } })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'ACP ran: tail -f /dev/null'))
  const shell = (await api('GET', `${t}/activity`)).body.filter((a) => a.type === 'command' && a.label !== 'ls -la')
  assert.deepEqual(shell.map((a) => [a.label, !!a.finishedAt]), [['tail -f /dev/null', true]])
  assert.equal(fs.readFileSync(path.join(PROJECT, '.savor', 'threads', thread.id, 'activity.jsonl'), 'utf8').split('"label":"tail -f /dev/null"').length, 2)
})

test("with the fallback on, OpenCode goes on with a model of another provider at its model's usage limit", async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const opencode = (model) => ({ provider: 'opencode', model, reasoning: '', fast: false, ultracode: false, permissionMode: 'build' })
  const before = (await api('GET', '/fallback')).body
  await api('PUT', '/fallback', { on: true, agents: [opencode('free/small'), opencode('paid/big')] })
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'stuck: switch', agent: opencode('free/small') })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  let r
  await until(async () => (r = (await api('GET', t)).body).messages.some((m) => m.text === 'ACP echo: stuck: switch (paid/big)'))
  assert.ok(r.messages.some((m) => m.kind === 'update' && m.text === 'OpenCode (free/small) reached its usage limit. OpenCode (paid/big) takes over.'))
  assert.deepEqual([r.thread.agent.model, r.thread.preferred.model], ['paid/big', 'free/small'])
  assert.ok((await api('GET', '/fallback')).body.limited.includes('opencode free'))
  assert.ok(!(await api('GET', '/fallback')).body.limited.includes('opencode'))
  await until(async () => !(await api('GET', t)).body.busy)
  await api('PUT', '/fallback', { on: before.on, agents: before.agents })
})

test("in OpenCode's Auto mode its review plugin answers permission asks, not the user", async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'reviewed: rm', agent: { provider: 'opencode', permissionMode: 'auto' } })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'ACP permission: cancelled'))
  assert.ok(!(await api('GET', t)).body.messages.some((m) => m.approval))
  await until(async () => !(await api('GET', t)).body.busy)
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('a project learns the model its agent answers on, also when only the model changed', async () => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'model-seen'), create: true })).body
  const pp = `/projects/${project.id}`
  const model = async () => (await api('GET', '/projects')).body.find((p) => p.id === project.id).model
  const turn = async (text) => {
    const t = (await api('POST', `${pp}/threads`, { text })).body
    await until(async () => (await api('GET', `${pp}/threads/${t.id}`)).body.messages.some((m) => m.kind === 'conclusion'))
  }
  await api('PATCH', pp, { agent: { provider: 'claude' } })
  await turn('hello')
  assert.equal(await model(), 'fake-fable')
  // Claude Code switched models without the context growing.
  await turn('model: fake-opus')
  assert.equal(await model(), 'fake-opus')
  await api('DELETE', pp)
})

test('the agent list reports what is installed, signed in and offered', async () => {
  const agents = (await api('GET', '/agents')).body
  const by = Object.fromEntries(agents.map((a) => [a.id, a]))
  assert.equal(by.claude.signedIn, true)
  assert.equal(by.claude.account, 'fake@claude.test')
  // Claude's models come from the CLI: "default" is Savor's empty model, and Ultracode needs a model that runs X-High.
  assert.deepEqual(by.claude.models.map((m) => m.id), ['', 'fake-fable[1m]', 'fake-haiku'])
  assert.deepEqual(by.claude.models.map((m) => [m.efforts, m.ultracode]), [[['low', 'high'], false], [['low', 'high', 'xhigh', 'max'], true], [[], false]])
  assert.ok(by.codex.models.some((m) => m.id === 'fake-model' && m.efforts.includes('high')))
  assert.equal(by.codex.account, 'fake@codex.test')
  assert.deepEqual(by.opencode.models.map((m) => [m.id, m.efforts]), [['fake/model', ['low', 'high']], ['fake/other', []]])
  assert.deepEqual(Object.keys(by), ['claude', 'codex', 'opencode', 'pi', 'fx'])
  for (const id of ['pi', 'fx']) {
    assert.equal(by[id].installed, true)
    assert.deepEqual(by[id].modes.map((m) => m.id), ['ask'])
  }
  assert.ok(by.claude.modes.find((m) => m.id === 'bypassPermissions').unsafe)
})

test('conversations from retired providers continue with their visible history intact', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  for (const provider of ['grok', 'antigravity']) {
    const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'earlier work' })).body
    const t = `/projects/${project.id}/threads/${thread.id}`
    await until(async () => {
      const r = (await api('GET', t)).body
      return !r.busy && r.messages.some((m) => m.kind === 'conclusion')
    })
    const before = (await api('GET', t)).body.messages.map(({ id, text }) => ({ id, text }))
    const file = path.join(project.path, '.savor', 'threads', thread.id, 'thread.json')
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    saved.agent = { ...saved.agent, provider, model: 'old-model', permissionMode: 'bypass' }
    const messagesFile = path.join(path.dirname(file), 'messages.jsonl')
    const history = fs.readFileSync(messagesFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const previous = history.find((m) => m.kind === 'conclusion')
    previous.modelInfo = saved.agent
    fs.writeFileSync(messagesFile, history.map((m) => JSON.stringify(m)).join('\n') + '\n')
    saved.preferred = saved.agent
    saved.agentSessions = [{ provider, sessionId: 'old-session' }]
    fs.writeFileSync(file, JSON.stringify(saved))
    assert.equal((await api('GET', t)).body.thread.agent.permissionMode, 'manual')
    await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
    await page.waitForSelector(`#msg-${previous.id} .msg-head b:text-is("${provider}")`)
    await api('POST', `${t}/messages`, { text: 'continue here' })
    await until(async () => (await api('GET', t)).body.messages.some((m) => m.text === 'Echo: continue here'))
    const result = (await api('GET', t)).body
    assert.deepEqual(result.messages.slice(0, before.length).map(({ id, text }) => ({ id, text })), before)
    assert.equal(result.thread.agent.provider, 'claude')
    assert.ok(result.thread.agentSessions.some((s) => s.provider === provider && s.sessionId === 'old-session'))
    assert.ok(result.thread.agentSessions.some((s) => s.provider === 'claude' && s.sessionId !== 'old-session'))
  }
})

test('OpenCode is probed again only when its binary changes', async () => {
  const probes = () => agentRuns().filter((r) => r.agent === 'opencode' && r.probe === 'models').length
  await api('GET', '/agents')
  const before = probes()
  assert.ok(before >= 1)
  await api('GET', '/agents?refresh=1')
  assert.equal(probes(), before)
  const bin = path.join(ROOT, 'test/fake-acp.mjs')
  const { atime, mtime } = fs.statSync(bin)
  fs.utimesSync(bin, atime, new Date(mtime.getTime() + 1000))
  try {
    await api('GET', '/agents?refresh=1')
  } finally {
    fs.utimesSync(bin, atime, mtime)
  }
  assert.equal(probes(), before + 1)
})

test('a missing agent is found again once its binary turns up', async (t) => {
  const bin = path.join(TMP, 'opencode'), off = bin + '.off'
  const installed = async () => (await api('GET', '/agents?refresh=1')).body.find((a) => a.id === 'opencode').installed
  fs.renameSync(bin, off)
  t.after(async () => { if (fs.existsSync(off)) fs.renameSync(off, bin); await installed() })
  assert.equal(await installed(), false)
  fs.renameSync(off, bin)
  assert.equal(await installed(), true)
})

test('Ultracode is a switch next to the effort, and the old Ultracode effort becomes X-High with it', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'hello ultracode', agent: { provider: 'claude', reasoning: 'ultracode' } })).body
  assert.deepEqual([thread.agent.reasoning, thread.agent.ultracode], ['xhigh', true])
  await until(async () => (await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.some((m) => m.text === 'Echo: hello ultracode'))
  const run = agentRuns().findLast((r) => r.agent === 'claude' && r.argv?.includes('--effort'))
  assert.equal(run.argv[run.argv.indexOf('--effort') + 1], 'xhigh')
  assert.equal(JSON.parse(run.argv[run.argv.indexOf('--settings') + 1]).ultracode, true)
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

test('regression: switching the project provider clears the old provider speed options', async (t) => {
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'provider-options'), create: true })).body
  const previous = page.url()
  t.after(async () => {
    await api('DELETE', `/projects/${project.id}`)
    await page.goto(previous)
  })
  const configured = await api('PATCH', `/projects/${project.id}`, { agent: { provider: 'claude', fast: true, ultracode: true } })
  assert.equal(configured.body.agent.fast, true)
  assert.equal(configured.body.agent.ultracode, true)
  await page.goto(`${base}/#/p/${project.id}/settings`)
  await page.reload()
  await page.getByLabel('Default agent').selectOption('codex')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByText('Saved.', { exact: true }).waitFor()
  const changed = (await api('GET', '/projects')).body.find((p) => p.id === project.id).agent
  assert.equal(changed.provider, 'codex')
  assert.equal(changed.fast, false)
  assert.equal(changed.ultracode, false)
})

test('presets are saved globally and only from this computer', async () => {
  for (const provider of ['grok', 'antigravity']) assert.equal((await api('POST', '/presets', { name: 'Retired', agent: { provider } })).status, 400)
  const agent = { provider: 'codex', model: 'fake-model', reasoning: 'high', fast: false, permissionMode: 'read-only' }
  const preset = (await api('POST', '/presets', { name: 'Careful Codex', agent })).body
  assert.deepEqual((await api('GET', '/presets')).body.map((p) => p.name), ['Careful Codex'])
  const pairing = (await api('POST', '/devices/pairing')).body
  const device = (await redeem(pairing.code, 'CI watch')).headers.get('set-cookie').split(';')[0]
  assert.equal((await api('POST', '/presets', { name: 'Sneaky', agent }, device)).status, 403)
  assert.equal((await api('GET', '/presets', undefined, device)).status, 200)
  await api('DELETE', `/presets/${preset.id}`)
  assert.deepEqual((await api('GET', '/presets')).body, [])
  const watch = (await api('GET', '/devices')).body.find((d) => d.name === 'CI watch')
  await api('DELETE', `/devices/${watch.id}`)
})

test('files can be attached to a message', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const dataUrl = `data:text/plain;base64,${Buffer.from('hello from a file').toString('base64')}`
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'read this', attachments: [{ name: 'notes.txt', dataUrl }] })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  const first = (await api('GET', t)).body.messages[0]
  assert.equal(first.files.length, 1)
  assert.match(first.files[0], /^[0-9a-f]{16}-notes\.txt$/)
  // The agent gets the path and can read the file.
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text?.includes('Echo: read this') && m.text.includes(first.files[0])))
  const r = await fetch(`${base}/api${t}/attachments/${first.files[0]}`, { headers: { cookie: `savor_token=${token}` } })
  assert.equal(r.headers.get('content-disposition'), 'attachment; filename="notes.txt"')
  assert.equal(await r.text(), 'hello from a file')
  const tooMany = (await api('POST', `${t}/messages`, { text: 'x', attachments: Array(21).fill({ name: 'a.txt', dataUrl }) })).status
  assert.equal(tooMany, 400)
})

test('voice input turns a recording into text in the composer', async () => {
  await newConversation()
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  // What was understood shows while the recording runs.
  await page.waitForSelector('.voice-heard >> text=Heard')
  await page.waitForTimeout(1500)
  await page.click('.voice button.recording')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  await page.waitForSelector('.voice-heard', { state: 'detached' })
  // The browser sent 16 kHz PCM, and the engine got it as float samples for the default model.
  const text = await page.inputValue('.composer textarea')
  const [, seconds] = text.match(/^Heard (\d+\.\d) seconds of Float32Array with parakeet-tdt-0\.6b-v3-Q8_0\.gguf\. $/) ?? []
  assert.ok(seconds >= 1.4 && seconds < 3, text)
  await page.fill('.composer textarea', '')
})

test('regression: send stays disabled while dictating into an empty composer', async () => {
  await newConversation()
  await page.fill('.composer textarea', '')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-heard >> text=Heard')
  const send = page.locator('.composer .send[title="Stop and send"]')
  assert.equal(await send.count(), 1)
  await send.click()
  await page.waitForSelector('.msg.conclusion >> text=Echo: Heard')
  assert.equal(await page.locator('.msg.user').count(), 1)
  assert.equal(await page.inputValue('.composer textarea'), '')
})

test('a long recording is transcribed in parts, settled at its quietest moment', async () => {
  await newConversation()
  await page.fill('.composer textarea', '')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForTimeout(15_000)
  await page.click('.voice button.recording')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  const text = await page.inputValue('.composer textarea')
  const parts = [...text.matchAll(/Heard (\d+\.\d) seconds/g)].map((m) => Number(m[1]))
  assert.equal(parts.length, 2, text)
  assert.ok(parts[0] >= 6 && parts[0] <= 12.5 && parts[0] + parts[1] > 12, text)
  await page.fill('.composer textarea', '')
})

test('a link with voice=1 opens a new conversation that records right away', async () => {
  const [, projectId] = page.url().match(/#\/p\/([^/]+)/)
  await page.goto(`${page.url().split('#')[0]}#/p/${projectId}/new?voice=1`)
  await page.waitForSelector('.voice.big .voice-time')
  // Back after sending must not record again.
  assert.equal(new URL(page.url()).hash, `#/p/${projectId}/new`)
  await page.waitForTimeout(1000)
  await page.click('.voice.big button.recording')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  await page.waitForSelector('.voice.big >> text=Tap to record')
  await page.fill('.composer textarea', '')
})

test('a failed transcription keeps the recording to try again', async () => {
  await newConversation()
  await page.fill('.composer textarea', 'Draft')
  await page.route('**/api/voice/transcribe', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The speech engine crashed (SIGSEGV)."}' }))
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForTimeout(2000)
  await page.click('.composer .send[title="Stop and send"]')
  await page.waitForSelector('.error-text >> text=The speech engine crashed (SIGSEGV).')
  assert.equal(await page.inputValue('.composer textarea'), 'Draft')
  await page.unroute('**/api/voice/transcribe')
  await page.click('.voice button[title="Transcribe the recording again"]')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  assert.equal(await page.locator('.error-text').count(), 0)
  const [, seconds] = (await page.inputValue('.composer textarea')).match(/^Draft Heard (\d+\.\d) seconds/) ?? []
  assert.ok(seconds >= 1.9, seconds)
  await page.fill('.composer textarea', '')
})

test('a recording without speech or sound says so instead of leaving the composer empty', async () => {
  await newConversation()
  await page.fill('.composer textarea', '')
  await page.route('**/api/voice/transcribe', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"text":""}' }))
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForTimeout(1500)
  await page.click('.voice button.recording')
  await page.waitForSelector('.error-text >> text=No speech was recognized in the recording.')
  // The recording stays, and trying again transcribes all of it.
  await page.unroute('**/api/voice/transcribe')
  await page.click('.voice button[title="Transcribe the recording again"]')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  const [, seconds] = (await page.inputValue('.composer textarea')).match(/^Heard (\d+\.\d) seconds/) ?? []
  assert.ok(seconds >= 1.4, seconds)
  await page.fill('.composer textarea', '')
  // A muted microphone delivers zeros.
  await page.evaluate(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await original(constraints)
      for (const track of stream.getAudioTracks()) track.enabled = false
      return stream
    }
  })
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForTimeout(1500)
  await page.click('.voice button.recording')
  await page.waitForSelector('.error-text >> text=The microphone delivered only silence.')
  assert.equal(await page.inputValue('.composer textarea'), '')
  await page.reload()
})

test('voice input offers to download a speech model that is missing', async () => {
  const { models } = (await api('PUT', '/voice/model', { id: 'whisper-small' })).body
  assert.deepEqual(models.map((m) => [m.id, m.installed]), [
    ['parakeet-v3', true],
    ['cohere-transcribe-2-nano', false],
    ['cohere-transcribe-2', false],
    ['whisper-small', false],
    ['whisper-turbo', false],
  ])
  assert.equal((await api('PUT', '/voice/model', { id: 'no-such-model' })).status, 404)
  await newConversation()
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-setup >> text=Download Whisper Small')
  assert.equal(await page.locator('.voice-time').count(), 0)
  // Back on a downloaded model, the microphone records again.
  await api('PUT', '/voice/model', { id: 'parakeet-v3' })
  await page.waitForSelector('.voice-setup >> text=Parakeet V3 is ready')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForSelector('.voice-setup', { state: 'detached' })
  await page.click('.voice button[title="Discard the recording"]')
})

test('voice input discards recordings and releases a microphone granted after navigation', async () => {
  await newConversation()
  await page.fill('.composer textarea', 'Keep this draft')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.click('.voice button[title="Discard the recording"]')
  await page.waitForSelector('.voice-time', { state: 'detached' })
  assert.equal(await page.inputValue('.composer textarea'), 'Keep this draft')
  await page.evaluate(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    window.voiceTracks = null
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await original(constraints)
      window.voiceTracks = stream.getTracks()
      await new Promise((resolve) => { window.allowVoice = resolve })
      return stream
    }
  })
  await page.click('.voice button[title="Voice input"]')
  await page.waitForFunction(() => window.allowVoice)
  await page.locator('a.card').first().click()
  await page.waitForSelector('text=What do you want to build?', { state: 'detached' })
  await page.evaluate(() => window.allowVoice())
  await page.waitForFunction(() => window.voiceTracks.every((track) => track.readyState === 'ended'))
  await page.reload()
})

test('voice input rejects missing or incomplete PCM', async () => {
  for (const audio of [undefined, '', 'AQ==']) {
    assert.equal((await api('POST', '/voice/transcribe', { audio })).status, 400)
  }
})

test('deleting a conversation whose agent session is still open leaves the daemon running', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const t = `/projects/${project.id}/threads`
  // One with an idle session after its turn, one deleted in the middle of a turn.
  const idle = (await api('POST', t, { text: 'delete me' })).body
  await until(async () => (await api('GET', `${t}/${idle.id}`)).body.messages.some((m) => m.text === 'Echo: delete me'))
  const working = (await api('POST', t, { text: 'slow: delete me too' })).body
  await until(async () => (await api('GET', `${t}/${working.id}`)).body.messages.some((m) => m.text === 'On it.'))
  // The acknowledgement brings the summary the list shows.
  assert.equal((await api('GET', `${t}/${working.id}`)).body.thread.summary, 'Work on the request.')
  assert.equal((await api('DELETE', `${t}/${idle.id}`)).status, 200)
  assert.equal((await api('DELETE', `${t}/${working.id}`)).status, 200)
  // The sessions end a moment later; the daemon has to survive that.
  await new Promise((r) => setTimeout(r, 1000))
  assert.equal((await api('GET', '/me')).status, 200)
  assert.equal((await api('GET', `${t}/${idle.id}`)).status, 404)
  assert.equal((await api('GET', '/projects')).body.find((p) => p.id === project.id).counts.working, 0)
})

test('workflows run in a new conversation', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const wf = (await api('POST', `/projects/${project.id}/workflows`, { name: 'Nightly', prompt: 'nightly check', cron: '0 3 * * *' })).body
  assert.match(wf.id, /^[0-9a-f]{16}$/)
  assert.equal((await api('POST', `/projects/${project.id}/workflows`, { name: 'Bad', prompt: 'x', cron: 'not a cron' })).status, 400)
  const w = `/projects/${project.id}/workflows/${wf.id}`
  const labelled = (await api('PUT', w, { collection: 'Night', scheduleLabel: 'Every night at three' })).body
  assert.deepEqual([labelled.collection, labelled.scheduleLabel], ['Night', 'Every night at three'])
  const thread = (await api('POST', `${w}/run`)).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: Run workflow')
  // A run is not an edit.
  const ran = (await api('GET', `/projects/${project.id}/workflows`)).body.find((x) => x.id === wf.id)
  assert.ok(ran.lastRunAt)
  assert.equal(ran.updatedAt, labelled.updatedAt)

  // The list groups workflows by collection and shows the schedule in the words it was given.
  await page.goto(`${base}/#/p/${project.id}/workflows`)
  await page.waitForSelector('.side-list .menu-label:has-text("Night")')
  await page.waitForSelector('.side-list .card:has-text("Nightly") >> text=Every night at three')

  // An agent updates the workflow it read: an edit made in between is not overwritten.
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${thread.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
  const read = async () => JSON.parse((await client.callTool({ name: 'read_workflow', arguments: { id: wf.id } })).content[0].text)
  const { revision } = await read()
  // The label described the old schedule and goes with it.
  assert.equal((await api('PUT', w, { cron: '0 4 * * *' })).body.scheduleLabel, null)
  assert.equal((await client.callTool({ name: 'update_workflow', arguments: { id: wf.id, revision, prompt: 'stale' } })).isError, true)
  assert.ok(!(await client.callTool({ name: 'update_workflow', arguments: { id: wf.id, revision: (await read()).revision, prompt: 'nightly check, thoroughly' } })).isError)
  const saved = await read()
  assert.deepEqual([saved.prompt, saved.cron], ['nightly check, thoroughly', '0 4 * * *'])
  // Deleting asks for the revision the same way.
  assert.equal((await client.callTool({ name: 'delete_workflow', arguments: { id: wf.id, revision } })).isError, true)
  assert.ok(!(await client.callTool({ name: 'delete_workflow', arguments: { id: wf.id, revision: saved.revision } })).isError)
  await client.close()
  assert.equal((await api('GET', w + '/runs')).status, 404)

  // Deleting from the workflow's page also takes it out of the chains that continued with it.
  const last = (await api('POST', `/projects/${project.id}/workflows`, { name: 'Last step', prompt: 'last' })).body
  const first = (await api('POST', `/projects/${project.id}/workflows`, { name: 'First step', prompt: 'first', next: [last.id] })).body
  await page.goto(`${base}/#/p/${project.id}/workflows/${last.id}`)
  page.once('dialog', (d) => d.accept())
  await page.click('.wf-actions button:has-text("Delete")')
  await page.waitForURL(`${base}/#/p/${project.id}/workflows`)
  assert.equal((await api('GET', `/projects/${project.id}/workflows/${last.id}/runs`)).status, 404)
  assert.deepEqual((await api('GET', `/projects/${project.id}/workflows`)).body.find((x) => x.id === first.id).next, [])
  await api('DELETE', `/projects/${project.id}/workflows/${first.id}`)
})

test('a conversation shows the workflows its agent saved', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'schedule: Weekly check' })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Scheduled:')
  const wf = (await api('GET', `/projects/${project.id}/workflows`)).body.find((w) => w.name === 'Weekly check')
  assert.equal(wf.threadId, thread.id)
  const card = '.thread-wf:has-text("Weekly check")'
  await page.waitForSelector(`${card} >> text=Mondays at 9:00`)
  await page.waitForSelector(`${card} >> text=Next run`)
  await page.click(`${card} button:has-text("Pause")`)
  await page.waitForSelector(`${card} >> text=Paused`)
  assert.equal((await api('GET', `/projects/${project.id}/workflows`)).body.find((w) => w.id === wf.id).enabled, false)

  // The workflow's page links back to the conversation.
  await page.click(`${card} a`)
  await page.click(`.wf-sub a[href="#/p/${project.id}/t/${thread.id}"]`)
  await page.waitForSelector(card)
  page.once('dialog', (d) => d.accept())
  await page.click(`${card} button[title="Delete workflow"]`)
  await page.waitForSelector(card, { state: 'detached' })
  assert.equal((await api('GET', `/projects/${project.id}/workflows/${wf.id}/runs`)).status, 404)
})

test('a workflow runs at the first scheduled time after it was saved', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const wf = (await api('POST', `/projects/${project.id}/workflows`, { name: 'Every five', prompt: 'every five', cron: '*/5 * * * * *' })).body
  const first = Math.floor(Date.parse(wf.settledAt) / 5000) * 5000 + 5000
  let run
  await until(async () => (run = (await api('GET', `/projects/${project.id}/threads`)).body.find((t) => t.title === 'Every five')), 15_000)
  await api('PUT', `/projects/${project.id}/workflows/${wf.id}`, { enabled: false })
  assert.ok(Date.parse(run.createdAt) < first + 1000, `ran at ${run.createdAt}, due at ${new Date(first).toISOString()}`)
})

test('a workflow lists its runs, catches up a missed time and skips one while a run is open', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const list = `/projects/${project.id}/workflows`
  // Due once a year, so the test decides when a scheduled time counts as missed.
  const wf = (await api('POST', list, { name: 'Yearly', prompt: 'yearly check', cron: '0 0 1 1 *' })).body
  const w = `${list}/${wf.id}`
  const file = path.join(PROJECT, '.savor/workflows', `${wf.id}.json`)
  const runs = async () => (await api('GET', `${w}/runs`)).body
  const threadFile = (id) => path.join(PROJECT, '.savor/threads', id, 'thread.json')
  const patchFile = (f, patch) => fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...patch }))
  // Savor was not running at the last scheduled time: what it had settled lies before it. Any save looks at the schedules again.
  const miss = async (name) => {
    patchFile(file, { settledAt: '2000-01-01T00:00:00.000Z' })
    await api('PUT', w, { name })
  }
  assert.deepEqual(await runs(), [])

  const manual = (await api('POST', `${w}/run`)).body
  await until(async () => (await runs())[0].status === 'finished')
  let all = await runs()
  assert.deepEqual([all[0].trigger, all[0].threadId, all[0].summary], ['manual', manual.id, 'Echo: Run workflow “Yearly”: yearly check'])
  assert.ok(all[0].workedMs >= 0)

  // The missed time is caught up once, as a run of its own kind that knows when it was due.
  await miss('Yearly check')
  await until(async () => (await runs()).length === 2 && (await runs())[0].status === 'finished')
  all = await runs()
  assert.equal(all[0].trigger, 'caught')
  assert.ok(Date.parse(all[0].due) < Date.now() - 60_000)
  const caught = all[0].threadId
  const { steps, activeStep, attempts, attemptCounts, modelStarted, origin, ...source } = (await api('GET', `/projects/${project.id}/threads/${caught}`)).body.thread.workflow
  assert.deepEqual(source, { id: wf.id, name: 'Yearly check', trigger: 'caught', due: all[0].due })
  assert.equal(steps[0].id, wf.id)
  assert.equal(all[0].outcome, 'unknown')

  // While a run waits for an answer, the next scheduled time is skipped and points at that run.
  patchFile(threadFile(caught), { needsYou: true })
  await miss('Yearly')
  all = await runs()
  assert.deepEqual([all.length, all[0].status, all.find((r) => r.status === 'skipped').threadId], [3, 'needs', caught])
  // The list shows the run that is open, not the time skipped after it.
  assert.deepEqual((await api('GET', list)).body.find((x) => x.id === wf.id).lastRun.status, 'needs')
  patchFile(threadFile(caught), { needsYou: false })

  // A workflow that does not catch up lets the missed time pass.
  await api('PUT', w, { catchUp: false })
  await miss('Yearly')
  assert.equal((await runs()).length, 3)
  assert.notEqual(JSON.parse(fs.readFileSync(file, 'utf8')).settledAt, '2000-01-01T00:00:00.000Z')

  // The workflow opens on its runs; a run opens its conversation, which starts with the workflow instead of a typed message.
  await page.goto(`${base}/#/p/${project.id}/workflows/${wf.id}`)
  await page.waitForSelector('.wf-over h1:has-text("Yearly")')
  await page.waitForSelector('.side-list .card:has-text("Yearly") .last-run:has-text("Finished")')
  await page.waitForSelector('.run.skipped >> text=was still open')
  await page.click('.run.finished:has-text("Caught up")')
  await page.waitForSelector('.wf-chip:has-text("Yearly check") >> text=Caught up')
  assert.equal(await page.locator('.msg.user').count(), 0)
  await page.click('.wf-chip')
  await page.waitForSelector('.wf-chip-body >> text=yearly check')
  await page.click('.wf-chip-body a')
  await page.waitForSelector('.wf-over')
  // Editing is one step away, and leads back.
  await page.click('.wf-actions a')
  await page.waitForSelector('.form')
  assert.equal(await page.isChecked('.form label.with-hint input'), false)
  await page.click('.back-link')
  await page.waitForSelector('.wf-over')
})

test('a workflow run stops at its budget, and the month’s runs pause the workflow at its monthly budget', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const list = `/projects/${project.id}/workflows`
  assert.equal((await api('POST', list, { name: 'Bad budget', prompt: 'x', budgetUsd: -1 })).status, 400)
  const runsOf = async (wf) => (await api('GET', `${list}/${wf.id}/runs`)).body
  const ran = async (wf, n) => {
    const thread = (await api('POST', `${list}/${wf.id}/run`)).body
    await until(async () => (await runsOf(wf)).length === n && (await runsOf(wf))[0].status !== 'working')
    return thread
  }

  // Claude Code gets the run's budget and ends the run there; the run says so.
  const capped = (await api('POST', list, { name: 'Capped', prompt: 'capped check', budgetUsd: 0.2 })).body
  const thread = await ran(capped, 1)
  const run = fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).findLast((r) => r.agent === 'claude' && r.argv.includes('--max-budget-usd'))
  assert.equal(run.argv[run.argv.indexOf('--max-budget-usd') + 1], '0.2')
  const [r] = await runsOf(capped)
  assert.deepEqual([r.status, r.usd, r.summary], ['budget', 0.3, 'Budget reached: this run stopped at its limit of $0.2.'])
  assert.equal((await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages.at(-1).kind, 'error')

  // Each run costs $0.30: the third passes 80 % of $1 and warns, the fourth uses it up and pauses the workflow.
  const monthly = (await api('POST', list, { name: 'Monthly', prompt: 'monthly check', monthlyBudgetUsd: 1 })).body
  for (const n of [1, 2]) await ran(monthly, n)
  const warned = await ran(monthly, 3)
  const updates = async (t) => (await api('GET', `/projects/${project.id}/threads/${t.id}`)).body.messages.filter((m) => m.kind === 'update').map((m) => m.text)
  assert.deepEqual(await updates(warned), ['“Monthly” used 80 % of its monthly budget ($0.90 of $1).'])
  assert.equal((await api('GET', list)).body.find((x) => x.id === monthly.id).enabled, true)
  const paused = await ran(monthly, 4)
  assert.deepEqual(await updates(paused), ['“Monthly” used its monthly budget ($1.20 of $1) and is paused. Enable it again on its page to let it run this month.'])
  const listed = (await api('GET', list)).body.find((x) => x.id === monthly.id)
  assert.equal(listed.enabled, false)
  assert.equal(listed.lastRun.usd, 0.3)
  assert.equal(listed.month.usd.toFixed(2), '1.20')

  // The workflow's page shows what the last run and the month cost.
  await page.goto(`${base}/#/p/${project.id}/workflows/${monthly.id}`)
  await page.waitForSelector('.wf-sub >> text=Last run $0.30')
  await page.waitForSelector('.wf-sub .danger >> text=This month $1.20 of $1')
  await page.goto(`${base}/#/p/${project.id}/workflows/${capped.id}/edit`)
  assert.equal(await page.inputValue('label:has-text("Budget per run") input'), '0.2')
  for (const wf of [capped, monthly]) await api('DELETE', `${list}/${wf.id}`)
})

test('a workflow button runs it early, in place of its next scheduled time', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const list = `/projects/${project.id}/workflows`
  // Start just after a scheduled time, so the next one cannot come before the click.
  await new Promise((r) => setTimeout(r, 10_200 - (Date.now() % 10_000)))
  const wf = (await api('POST', list, { name: 'Wrap-up', prompt: 'wrap up', cron: '*/10 * * * * *', button: true })).body
  const w = `${list}/${wf.id}`
  await page.goto(`${base}/#/p/${project.id}/workflows`)
  // The buttons sit behind one menu in the top bar.
  const due = (await api('GET', '/workflows/buttons')).body.find((b) => b.id === wf.id).nextRunAt
  await page.click('.wf-menu-btn')
  await page.click('.wf-button:has-text("Wrap-up")')
  await page.waitForSelector('.wf-chip:has-text("Wrap-up") >> text=Early, in place of')
  let runs = (await api('GET', `${w}/runs`)).body
  assert.deepEqual([runs.length, runs[0].trigger, runs[0].due], [1, 'early', due])
  // The time it took the place of passes without a run of its own, the next one counts again.
  assert.equal((await api('GET', list)).body.find((x) => x.id === wf.id).nextRunAt, new Date(Date.parse(due) + 10_000).toISOString())
  await new Promise((r) => setTimeout(r, Date.parse(due) + 1500 - Date.now()))
  runs = (await api('GET', `${w}/runs`)).body
  await api('DELETE', w)
  assert.equal(runs.length, 1)
})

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

  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const runs = fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(runs.some((r) => r.agent === 'claude') && runs.some((r) => r.agent === 'codex'))
  assert.ok(runs.filter((r) => r.agent === 'codex').every((r) => r.argv[2] === 'app-server'))
  for (const r of runs.filter((r) => r.argv)) assert.ok(!r.argv.some((a) => a.includes(mcpToken)), `${r.agent} got the MCP token on its command line`)
  for (const r of runs.filter((r) => r.agent === 'claude')) assert.equal(r.configMode, 0o600)
  // The user's hooks run as in the terminal.
  for (const r of runs.filter((r) => r.agent === 'claude')) assert.ok(!JSON.parse(r.argv[r.argv.indexOf('--settings') + 1]).disableAllHooks)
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

const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
const agentRuns = () => fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
async function pairDevice(name) {
  const pairing = (await api('POST', '/devices/pairing')).body
  return (await redeem(pairing.code, name)).headers.get('set-cookie').split(';')[0]
}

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
  for (const file of ['.git/config', '.GIT/config', 'git-link/config', '.claude/settings.json', '.pi/extensions/test.js', '.fx/settings.json', '.mcp.json', 'outside/escaped']) {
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
  const [one, other] = (await api('GET', `/projects/${project.id}/threads`)).body.filter((t) => !t.completed)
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

test('a new project gets its own folder with a git repository', async () => {
  const dir = path.join(TMP, 'new projects')
  await page.click('text=Projects')
  await page.click('text=Start new project')
  await page.click('text=Change folder')
  await page.fill('input[placeholder="Folder for new projects"]', dir)
  await page.fill('input[placeholder="Name of the new project"]', 'Bakery Site')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.project-tab.active:has-text("Bakery Site")')
  // Its maintenance workflows start paused, and the first conversation asks whether they should run.
  await page.waitForURL(/#\/p\/[^/]+\/t\//)
  const project = (await api('GET', '/projects')).body.find((p) => p.name === 'Bakery Site')
  const workflows = (await api('GET', `/projects/${project.id}/workflows`)).body.sort((a, b) => a.name.localeCompare(b.name))
  assert.deepEqual(workflows.map((w) => [w.name, w.enabled, w.onModelChange, w.cron]), [['Leftovers', false, false, '0 18 * * 1-5'], ['Uplift check', false, true, null]])
  const [thread] = (await api('GET', `/projects/${project.id}/threads`)).body
  assert.match((await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages[0].text, /^This is a new code project\./)
  await api('PATCH', `/projects/${project.id}/threads/${thread.id}`, { completed: true })
  const folder = path.join(dir, 'bakery-site')
  assert.ok(fs.existsSync(path.join(folder, '.git')), 'git repository')
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: folder }).toString(), '', '.savor/ stays out of git')
  // The next new project is offered the same folder, and a folder that exists is not taken over.
  assert.ok((await api('GET', '/me')).body.projectsDir.endsWith('new projects'))
  assert.equal((await api('POST', '/projects', { path: folder, name: 'Bakery Site', create: true })).status, 400)
})

test('a project type brings its role and workflows, and its folders from the answers in the form', async () => {
  await page.click('text=Projects')
  await page.click('text=Start new project')
  await page.click('.project-type:has-text("Kontor")')
  await page.fill('input[placeholder="Name of the new project"]', 'Household')
  await page.keyboard.press('Enter')
  await page.click('.type-form .ws-chip:has-text("Car")')
  await page.click('.type-form .ws-chip:has-text("Insurance")')
  await page.click('.type-form label.check input')
  await page.click('.type-form button:has-text("Create project")')
  await page.waitForURL(/#\/p\/[^/]+\/today$/)
  await page.waitForSelector('text=The Kontor briefing is off. Turn it on under Workflows.')
  const project = (await api('GET', '/projects')).body.find((p) => p.name === 'Household')
  assert.match((await api('GET', `/projects/${project.id}/role`)).body.role, /This project is a Kontor/)
  const workflows = (await api('GET', `/projects/${project.id}/workflows`)).body.sort((a, b) => a.name.localeCompare(b.name))
  assert.deepEqual(workflows.map((w) => [w.name, w.enabled]), [['Inbox triage', true], ['Kontor briefing', false], ['Kontor weekly review', true]])
  assert.ok(workflows.every((w) => w.collection === 'Kontor' && w.cron))
  assert.deepEqual((await api('GET', `/projects/${project.id}/threads`)).body, [], 'no conversation sets it up')
  const kontor = project.path
  assert.ok(['inbox', 'notes', 'finance', 'contracts', 'car'].every((d) => fs.existsSync(path.join(kontor, d))))
  assert.ok(!fs.existsSync(path.join(kontor, 'insurance')))
  assert.equal(fs.readFileSync(path.join(kontor, 'tasks.md'), 'utf8'), '# Tasks\n\n')
  assert.match(fs.readFileSync(path.join(kontor, 'README.md'), 'utf8'), /^# Household\n\nKontor for a private household\.\n\n- inbox\/: new things to file\n- notes\/: notes\n- finance\/\n- contracts\/\n- car\/\n/)

  // Academic writing: the chapters follow the kind of work and its language, and the work opens.
  await page.click('text=Projects')
  await page.click('text=Start new project')
  await page.click('.project-type:has-text("Academic writing")')
  await page.fill('input[placeholder="Name of the new project"]', 'Heat Pumps')
  await page.keyboard.press('Enter')
  await page.selectOption('.type-form label:has-text("Kind of work") select', 'master')
  await page.fill('.type-form label:has-text("Your name") input', 'Ada Example')
  await page.selectOption('.type-form label:has-text("Language of the work") select', 'de')
  await page.selectOption('.type-form label:has-text("Hand in as") select', 'typst')
  await page.fill('.type-form label:has-text("Target length") input', '20.000–25.000')
  // Enter in a field doesn't create the project before the rest is answered.
  await page.press('.type-form label:has-text("Target length") input', 'Enter')
  assert.ok(await page.isVisible('.type-form'))
  await page.click('.type-form button:has-text("Create project")')
  await page.waitForURL(/#\/p\/[^/]+$/)
  await page.waitForSelector('.study-work:has-text("0 of 20,000 words") >> text=PDF (Typst)')
  assert.equal(await page.locator('.study-work .ws-check.lvl-warn').count(), 0, 'empty chapters of a new manuscript are no warning')
  const thesis = (await api('GET', '/projects')).body.find((p) => p.name === 'Heat Pumps')
  assert.equal(thesis.type, 'academic-writing')
  assert.deepEqual((await api('GET', `/projects/${thesis.id}/threads`)).body, [])
  assert.deepEqual(fs.readdirSync(path.join(thesis.path, 'manuscript')), ['01-einleitung.md', '02-grundlagen.md', '03-methode.md', '04-ergebnisse.md', '05-diskussion.md', '06-fazit.md'])
  assert.equal(fs.readFileSync(path.join(thesis.path, 'manuscript/01-einleitung.md'), 'utf8'), '# Einleitung\n')
  assert.ok(['sources', 'notes/ai-use.md', 'references.bib'].every((f) => fs.existsSync(path.join(thesis.path, f))))
  assert.equal(fs.readFileSync(path.join(thesis.path, '.gitignore'), 'utf8'), 'export/\n')
  assert.equal(fs.readFileSync(path.join(thesis.path, 'PROJECT.md'), 'utf8'), '# Heat Pumps\n\n- Art der Arbeit: Masterarbeit\n- Verfasst von: Ada Example\n- Sprache: Deutsch\n- Zitierstil: APA 7\n- Abgabe als: PDF (typst)\n- Umfang: 20000 Wörter\n- Quellen: PDFs in sources/, Einträge in references.bib\n')
  // The style comes from the CSL repository, so offline it is missing until the Export tab fetches it.
  const yaml = fs.readFileSync(path.join(thesis.path, 'pandoc.yaml'), 'utf8').replace('csl: styles/apa.csl\n', '')
  assert.equal(yaml, 'bibliography: references.bib\nciteproc: true\nto: typst\npdf-engine: typst\nmetadata:\n  title: "Heat Pumps"\n  author: "Ada Example"\n  lang: "de-DE"\n  reference-section-title: "Literaturverzeichnis"\n')
  await api('DELETE', `/projects/${project.id}`)
  await api('DELETE', `/projects/${thesis.id}`)
})

test('paired devices create projects only in new folders under the configured projects folder', async () => {
  const root = path.join(TMP, 'remote projects')
  const baseline = (await api('POST', '/projects', { path: path.join(root, 'baseline'), create: true })).body
  const paired = await redeem((await api('POST', '/devices/pairing')).body.code, 'Project creator')
  const cookie = paired.headers.get('set-cookie').split(';')[0]
  const create = (body) => api('POST', '/projects', { create: true, ...body }, cookie)
  for (const folder of ['../escape', 'nested/project', '/absolute', '.', '..', '', 'a\\b']) {
    assert.equal((await create({ folder })).status, 403, folder)
  }
  assert.equal((await create({ path: path.join(root, 'arbitrary'), folder: 'arbitrary' })).status, 403)
  assert.equal((await create({ folder: 'existing', create: false })).status, 403)
  const existing = path.join(root, 'existing')
  fs.mkdirSync(existing)
  fs.writeFileSync(path.join(existing, 'keep.txt'), 'unchanged')
  assert.equal((await create({ folder: 'existing' })).status, 400)
  assert.equal(fs.readFileSync(path.join(existing, 'keep.txt'), 'utf8'), 'unchanged')
  const link = path.join(root, 'linked')
  fs.symlinkSync(path.join(TMP, 'missing-target'), link)
  assert.equal((await create({ folder: 'linked' })).status, 400, 'dangling symlinks cannot be taken over')
  fs.unlinkSync(link)
  assert.equal((await create({ folder: 'unknown-type', type: 'toString' })).status, 400)
  assert.equal(fs.existsSync(path.join(root, 'unknown-type')), false)

  const remote = await browser.newContext({ locale: 'en-US' })
  const [cookieName, cookieValue] = cookie.split('=')
  await remote.addCookies([{ name: cookieName, value: cookieValue, url: base }])
  const devicePage = await remote.newPage()
  try {
    for (const [width, height, name] of [[1400, 900, 'Remote Desktop Thesis'], [390, 844, 'Remote Mobile Thesis']]) {
      await devicePage.setViewportSize({ width, height })
      await devicePage.goto(base)
      await devicePage.getByRole('button', { name: 'Projects', exact: true }).click()
      assert.equal(await devicePage.getByText('Open any folder', { exact: true }).count(), 0)
      await devicePage.click('text=Start new project')
      assert.equal(await devicePage.getByText('Change folder', { exact: true }).count(), 0)
      await devicePage.click('.project-type:has-text("Academic writing")')
      await devicePage.fill('input[placeholder="Name of the new project"]', name)
      await devicePage.click('button:has-text("Next")')
      await devicePage.fill('.type-form label:has-text("Your name") input', 'Remote Author')
      await devicePage.click('.type-form button:has-text("Create project")')
      // The page may show another project first; the new one opens once its setup is done.
      await until(async () => (await api('GET', '/projects')).body.some((p) => p.name === name))
      const thesis = (await api('GET', '/projects')).body.find((p) => p.name === name)
      await devicePage.waitForURL(new RegExp(`#/p/${thesis.id}$`))
      assert.equal(path.dirname(thesis.path), root)
      assert.equal(thesis.type, 'academic-writing')
      assert.match((await api('GET', `/projects/${thesis.id}/role`)).body.role, /This project is a piece of academic writing/)
      assert.ok(fs.existsSync(path.join(thesis.path, 'manuscript')))
      const workflows = (await api('GET', `/projects/${thesis.id}/workflows`)).body
      assert.equal(workflows.length, 4)
      assert.ok(workflows.every((w) => w.origin === 'remote'))
      assert.equal((await api('PATCH', `/projects/${thesis.id}`, { role: 'Arbitrary instructions' }, cookie)).status, 403)
      assert.equal((await create({ folder: path.basename(thesis.path) })).status, 400)
      assert.equal((await api('GET', '/me')).body.projectsDir, root)
      await api('DELETE', `/projects/${thesis.id}`)
    }
  } finally {
    await remote.close()
    const device = (await api('GET', '/devices')).body.find((d) => d.name === 'Project creator')
    await api('DELETE', `/devices/${device.id}`)
    await api('DELETE', `/projects/${baseline.id}`)
  }
})

test('an academic project checks its citations and exports with pandoc', async () => {
  const dir = path.join(TMP, 'thesis')
  fs.mkdirSync(path.join(dir, 'manuscript'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manuscript/01-intro.md'), '# Intro\n\nHeat pumps work [@miara2023, p. 4]. Mail a@b.de.\n\nSee @fig:map and [@ghost2021].\n')
  fs.writeFileSync(path.join(dir, 'manuscript/02-empty.md'), '# Empty\n')
  fs.writeFileSync(path.join(dir, 'references.bib'), '@article{miara2023,\n  title = {Heat pumps}\n}\n')
  fs.writeFileSync(path.join(dir, 'PROJECT.md'), 'Target length: 1.000 words\n')
  fs.writeFileSync(path.join(dir, 'pandoc.yaml'), 'to: docx\nbibliography: references.bib\ncsl: styles/apa.csl\nciteproc: true\n')
  const project = (await api('POST', '/projects', { path: dir })).body
  await api('PATCH', `/projects/${project.id}`, { type: 'academic-writing' })
  await page.goto(`${base}/#/p/${project.id}/export`)
  await page.waitForSelector('.ws-check.lvl-info:has-text("1 of 2 cited sources are in references.bib")')
  await page.waitForSelector('.ws-check.lvl-error:has-text("[@ghost2021] has no entry") >> text=manuscript/01-intro.md:5')
  await page.waitForSelector('.ws-check.lvl-warn:has-text("02-empty.md is empty")')
  await page.waitForSelector('.ws-check.lvl-info:has-text("of 1,000 words")')
  await page.waitForSelector('.ws-chip.on:has-text("APA 7")')
  // The format goes into pandoc.yaml, and the rest of the file stays.
  await page.click('.ws-chip:has-text("PDF (LaTeX)")')
  await until(() => fs.readFileSync(path.join(dir, 'pandoc.yaml'), 'utf8').includes('to: latex\n'))
  assert.match(fs.readFileSync(path.join(dir, 'pandoc.yaml'), 'utf8'), /pdf-engine: xelatex\n/)
  await page.click('.ws-chip:has-text("DOCX")')
  await until(() => fs.readFileSync(path.join(dir, 'pandoc.yaml'), 'utf8') === 'to: docx\nbibliography: references.bib\ncsl: styles/apa.csl\nciteproc: true\n')
  await page.click('button:has-text("Export DOCX")')
  await page.waitForSelector('.ws-card.done:has-text("Exported") >> text=citation ghost2021 not found')
  const out = `export/thesis-${new Date().toISOString().slice(0, 10)}.docx`
  assert.deepEqual(fs.readFileSync(path.join(dir, out), 'utf8').split('\n'), ['--defaults', 'pandoc.yaml', 'manuscript/01-intro.md', 'manuscript/02-empty.md', '-o', out])
  const download = await fetch(`${base}/api/projects/${project.id}/export/${path.basename(out)}`, { headers: { cookie: `savor_token=${token}` } })
  assert.equal(download.status, 200)
  await page.waitForSelector(`.ws-file:has-text("${out}")`)
  // A RIS export (Citavi, EndNote) gets the keys pandoc gives it: the ID, else authors and year.
  fs.writeFileSync(path.join(dir, 'references.ris'), 'TY  - JOUR\r\nAU  - Ghost, Anna\r\nPY  - 2021\r\nER  - \r\n\r\nTY  - BOOK\r\nID  - miara2023\r\nER  -\r\nTY  - JOUR\r\nAU  - Ghost, Ben\r\nPY  - 2021\r\nER  - \r\n')
  fs.writeFileSync(path.join(dir, 'manuscript/01-intro.md'), '# Intro\n\nHeat pumps work [@miara2023; @Ghost_2021; @Ghost_2021a; @Ghost_2021b].\n')
  fs.writeFileSync(path.join(dir, 'pandoc.yaml'), 'to: docx\nbibliography: references.ris\nciteproc: true\n')
  const ris = (await api('GET', `/projects/${project.id}/export`)).body.checks.map((c) => c.text)
  assert.ok(ris.includes('3 of 4 cited sources are in references.ris'), ris.join('\n'))
  assert.ok(ris.includes('[@Ghost_2021b] has no entry in references.ris'))
  await api('DELETE', `/projects/${project.id}`)
})

test('academic writing shows its sources, one chat and the work, and adds sources by search and upload', async () => {
  const dir = path.join(TMP, 'study')
  fs.mkdirSync(path.join(dir, 'manuscript'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manuscript/01-intro.md'), '# Intro\n\nHeat pumps work [@miara2022].\n')
  fs.writeFileSync(path.join(dir, 'references.bib'), '')
  fs.writeFileSync(path.join(dir, 'pandoc.yaml'), 'to: docx\nbibliography: references.bib\nciteproc: true\n')
  fs.writeFileSync(path.join(dir, 'PROJECT.md'), '# Heat\n\n- Kind of work: Term paper\n- Target length: 1000 words\n')
  const project = (await api('POST', '/projects', { path: dir })).body
  await api('PATCH', `/projects/${project.id}`, { type: 'academic-writing' })
  await page.goto(`${base}/#/p/${project.id}`)
  await page.waitForSelector('.subtab.active:has-text("Work")')
  await page.waitForSelector('.study-work:has-text("Term paper") >> text=3 of 1,000 words')
  assert.equal(await page.locator('.subtab:has-text("Conversations")').count(), 0)
  assert.equal(await page.locator('.subbar [title="Background processes"]').count(), 0, 'no terminal or processes')
  await page.waitForSelector('.study-source.missing:has-text("[@miara2022]")')
  await page.waitForSelector('.study-work .ws-check.lvl-error:has-text("[@miara2022] has no entry")')

  // A search hit comes in with its BibTeX from the DOI under Savor's key, and the next open PDF
  // when the first link fails.
  await page.click('.study-actions button:has-text("Search")')
  await page.fill('.study-search input', 'heat pumps')
  await page.press('.study-search input', 'Enter')
  await page.waitForSelector('.study-hit:has-text("Heat pumps in old buildings")')
  assert.ok(await page.locator('.study-hit:has-text("A work without a DOI") button').isDisabled())
  await page.click('.study-hit:has-text("Heat pumps in old buildings") button')
  await page.waitForSelector('.study-note:has-text("Added miara2022 with its PDF.")')
  assert.match(fs.readFileSync(path.join(dir, 'references.bib'), 'utf8'), /^@article\{miara2022, title=\{Heat pumps in \{old\} buildings\}, .*DOI=\{10\.1000\/heat\.1\}\n\}\n$/)
  assert.equal(fs.readFileSync(path.join(dir, 'sources/miara2022.pdf'), 'utf8'), SCHOLAR['/pdf/heat.pdf'])
  // Every agent gets the PDF's text, page by page.
  await until(() => fs.existsSync(path.join(dir, 'sources/text/miara2022.txt')))
  assert.equal(fs.readFileSync(path.join(dir, 'sources/text/miara2022.txt'), 'utf8'), '--- page 1 ---\nHeat pumps in old buildings.\n\n--- page 2 ---\nOld buildings need lower flow temperatures.\n\n--- page 3 ---\nConclusions.\n')
  await page.waitForSelector('.study-source:has-text("Heat pumps in old buildings") >> text=cited 1×')
  await page.waitForSelector('.study-source:has-text("Heat pumps in old buildings") >> text=Miara & Ruhl · 2022')
  assert.equal(await page.locator('.study-source.missing').count(), 0)
  await page.waitForSelector('.study-work .ws-check.lvl-ok:has-text("Ready to export")')
  assert.equal((await api('POST', `/projects/${project.id}/sources`, { doi: '10.1000/heat.1' })).status, 400, 'already in the bibliography')
  assert.equal((await api('POST', `/projects/${project.id}/sources`, { doi: 'not a doi' })).status, 400)

  // An uploaded PDF with a DOI in its metadata gets its entry; one without lands as it is.
  await page.setInputFiles('.study-actions input[type=file]', [
    { name: 'paper.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n<x:xmpmeta><prism:doi>10.1000/xmp.2</prism:doi></x:xmpmeta>') },
    { name: 'my scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\nscan, cites doi 10.1000/heat.1') },
  ])
  await page.waitForSelector('.study-note:has-text("Savor found no DOI in some of them")')
  assert.ok(fs.existsSync(path.join(dir, 'sources/ghost2020.pdf')))
  assert.ok(fs.existsSync(path.join(dir, 'sources/my scan.pdf')))
  await page.waitForSelector('.study-source:has-text("my scan.pdf") >> text=no entry yet')
  assert.equal((await api('POST', `/projects/${project.id}/sources/upload`, { name: 'x.pdf', dataUrl: `data:application/pdf;base64,${Buffer.from('hello').toString('base64')}` })).status, 400)
  await page.click('.study-source:has-text("Ghosts in the machine")')
  await page.waitForSelector('.study-detail >> text=doi.org/10.1000/xmp.2')
  await page.click('.study-detail button:has-text("All sources")')

  // Without OpenAlex, Crossref searches, and the page says so; when neither answers, the error does.
  await page.fill('.study-search input', 'heat limited')
  await page.press('.study-search input', 'Enter')
  await page.waitForSelector('.study-search >> text=these results come from Crossref')
  await page.waitForSelector('.study-search >> text=in Crossref')
  await page.waitForSelector('.study-hit:has-text("Heat networks") >> text=Ada Miara, Heat Lab · 2019 · Energy Journal')
  assert.equal(await page.locator('.study-hit:has-text("Heat networks") .tag:has-text("PDF")').count(), 0, 'Crossref does not know open PDFs')
  await page.waitForSelector('.study-hit:has-text("Heat networks") >> text=7 citations')
  const hits = (await api('GET', `/projects/${project.id}/sources/search?q=heat%20limited&sort=cited`)).body
  assert.deepEqual([hits.via, hits.hits[0].doi, hits.hits[0].pdf, hits.hits[0].added], ['crossref', '10.1000/cross.3', null, false])
  const down = await api('GET', `/projects/${project.id}/sources/search?q=offline`)
  assert.deepEqual([down.status, down.body.error], [400, 'Neither OpenAlex nor Crossref is answering right now. Try again later.'])

  // An ORCID iD lists its works; one with a DOI comes in the usual way, one without only shows.
  await page.fill('.study-search input', 'https://orcid.org/0000-0002-1825-0097')
  await page.press('.study-search input', 'Enter')
  await page.waitForSelector('.study-search >> text=The works in this ORCID record')
  assert.deepEqual(await page.locator('.study-hit .title').allTextContents(), ['A talk without a DOI', 'District heating', 'A chapter in a book'])
  assert.ok(await page.locator('.study-hit:has-text("A chapter in a book") button').isDisabled(), "the book's DOI is not the chapter's")
  assert.equal(await page.locator('.study-search .ws-chip').count(), 0, 'ORCID has nothing to sort by')
  assert.ok(await page.locator('.study-hit:has-text("A talk without a DOI") button').isDisabled())
  await page.waitForSelector('.study-hit:has-text("A talk without a DOI") .tag:has-text("no DOI")')
  await page.click('.study-hit:has-text("District heating") button')
  await page.waitForSelector('.study-note:has-text("Added ruhl2021 to the bibliography")')
  assert.match(fs.readFileSync(path.join(dir, 'references.bib'), 'utf8'), /@article\{ruhl2021, title=\{District heating\}/)
  assert.equal((await api('GET', `/projects/${project.id}/sources/search?q=0000-0002-1825-0097`)).body.hits[1].added, true)
  assert.deepEqual((await api('GET', `/projects/${project.id}/sources/search?q=0000-0001-0000-000X`)).body.error, 'ORCID has no record 0000-0001-0000-000X.')

  // A chapter opens on the right, and in the middle for those who rather write.
  await page.click('.work-chapter:has-text("Intro")')
  await page.waitForSelector('.study-side .study-doc .rich-content:has-text("Heat pumps work")')
  await page.click('.study-doc-bar button:has-text("Text in the middle")')
  await page.waitForSelector('.study.swapped .study-doc .rich-content')
  assert.ok((await page.locator('.study-doc').boundingBox()).x < (await page.locator('.study-chat').boundingBox()).x)
  await page.locator('.study-doc .rich-content').fill('Resize manuscript draft')
  await page.evaluate(() => { window.resizeManuscript = document.querySelector('.study-doc .rich-content') })
  for (const [width, height] of [[1024, 768], [390, 844], [844, 390], [1400, 900]]) {
    await page.setViewportSize({ width, height })
    // The tabs come and go with the layout once the page has seen the new width (narrow up to 860 px).
    if (width <= 860) await page.click('.study-tabs button:has-text("Manuscript")')
    else await page.waitForSelector('.study-tabs', { state: 'detached' })
    await page.waitForTimeout(100)
    assert.equal(await page.evaluate(() => window.resizeManuscript === document.querySelector('.study-doc .rich-content')), true)
    assert.equal((await page.locator('.study-doc .rich-content').innerText()).trim(), 'Resize manuscript draft')
  }
  await page.click('.study-doc-bar button:has-text("Chat in the middle")')
  await page.click('.study-doc-bar button:has-text("Overview")')
  await page.waitForSelector('.study-side .study-work')

  // One chat for the work: the first message starts it, later ones go into the same conversation.
  await page.fill('.study-chat .composer textarea', 'Summarize my sources')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.study-chat >> text=Echo: Summarize my sources')
  await page.goto(`${base}/#/p/${project.id}`)
  await page.fill('.study-chat .composer textarea', 'And now the intro')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.study-chat >> text=Echo: And now the intro')
  assert.equal((await api('GET', `/projects/${project.id}/threads`)).body.length, 1)
  assert.equal(await page.locator('.study-chat .modes').count(), 0, 'no browser or changes in the chat')

  // A citation in an answer opens its PDF at the cited page, counted from the article's first page.
  await page.fill('.study-chat .composer textarea', 'Flow [see @miara2022, p. 11; @nobody2000]')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.study-chat .md:has-text("Echo: Flow see Miara & Ruhl 2022, p. 11; @nobody2000")')
  assert.ok(await page.locator('.study-chat .cite-chip.missing:has-text("@nobody2000")').isDisabled(), 'a key without an entry leads nowhere')
  await page.click('.study-chat .cite-chip:has-text("Miara & Ruhl 2022, p. 11")')
  await page.waitForSelector('.study-doc h1:has-text("sources/miara2022.pdf")')
  if (await page.evaluate(() => navigator.pdfViewerEnabled)) await page.waitForSelector('.study-doc iframe.pdf-frame[src$="#page=2"]')
  await page.click('.study-doc-bar button:has-text("Overview")')

  // Picked sources narrow the next questions to them, by their text copy.
  await page.check('.study-source-row:has-text("Heat pumps in old buildings") .study-pick')
  await page.waitForSelector('.study-focus:has-text("Answers only from 1 source")')
  await page.waitForSelector('.study-chat .composer .chip-ctx:has-text("Miara & Ruhl 2022")')
  await page.fill('.study-chat .composer textarea', 'What about flow?')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.study-chat .md:has-text("sources/text/miara2022.txt")')
  await page.waitForSelector('.study-chat .plain:has-text("What about flow?") .focus-note:has-text("Answered only from 1 source")')
  const sent = (await api('GET', `/projects/${project.id}/threads/${(await api('GET', `/projects/${project.id}/threads`)).body[0].id}`)).body.messages.filter((m) => m.kind === 'user').pop()
  assert.equal(sent.text, 'What about flow?\n\n[Answer only from these sources]\n- [@miara2022] sources/text/miara2022.txt')
  await page.click('.study-chat .composer .chip-ctx button')
  await page.waitForSelector('.study-focus', { state: 'detached' })
  assert.ok(!(await page.isChecked('.study-source-row:has-text("Heat pumps in old buildings") .study-pick')))

  // On a phone the three columns are tabs.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.click('.study-tabs button:has-text("Sources")')
  await page.waitForSelector('.study-sources:visible')
  assert.ok(!(await page.isVisible('.study-chat')))
  await page.setViewportSize({ width: 1400, height: 900 })
  await api('DELETE', `/projects/${project.id}`)
})

test('Today shows the Kontor’s deadlines and inbox, and ticks tasks in tasks.md', async () => {
  const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
  const dir = path.join(TMP, 'kontor')
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'inbox/scan.pdf'), 'scan')
  const tasks = `# Tasks\n\n- [ ] ${day(-1)} Pay the car tax\n- [ ] ${day(5)} Send papers to the accountant\n- [ ] ${day(60)} Renew the passport\n- [ ] Check the heating bill\n- [x] ${day(-3)} Report the meter\n`
  fs.writeFileSync(path.join(dir, 'tasks.md'), tasks)
  const project = (await api('POST', '/projects', { path: dir })).body
  await api('PATCH', `/projects/${project.id}`, { type: 'kontor' })
  await page.goto(`${base}/#/p/${project.id}/today`)
  await page.waitForSelector('.subtab.active:has-text("Today")')
  assert.equal(await page.locator('.subtab:has-text("Export")').count(), 0)
  await page.waitForSelector('.ws-task:has-text("Pay the car tax") .ws-date.late')
  await page.waitForSelector('.ws-task:has-text("Send papers") .ws-date.soon')
  assert.deepEqual(await page.locator('.ws-card:has-text("Open tasks") .ws-task-text').allTextContents(), ['Renew the passport', 'Check the heating bill'])
  assert.equal(await page.locator('.ws-task:has-text("Report the meter")').count(), 0)
  await page.waitForSelector('.ws-file:has-text("scan.pdf") .chip.new')
  // Ticking writes the line, unticking writes it back.
  await page.click('.ws-task:has-text("Send papers") input')
  await until(() => fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8').includes(`- [x] ${day(5)} Send papers`))
  await page.waitForSelector('.ws-task.done:has-text("Send papers")')
  await page.click('.ws-task:has-text("Send papers") input')
  await until(() => fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8') === tasks)
  await page.fill('.ws-add input', 'Call the landlord')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.ws-task:has-text("Call the landlord")')
  assert.ok(fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8').endsWith('- [ ] Call the landlord\n'))
  await api('DELETE', `/projects/${project.id}`)
})

test('appearance: theme, density and what a conversation shows stay on the device', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  await page.goto(`${base}/#/p/${project.id}`)
  await page.waitForSelector('.card .label-pill')
  await page.click('button[title="Appearance"]')
  await page.click('.appearance >> text=Light')
  await page.waitForSelector('html[data-theme="light"]')
  await page.click('.appearance >> text=Choose what to show')
  await page.uncheck('.appearance label:has-text("Label") input')
  await page.waitForSelector('.card .label-pill', { state: 'detached' })
  await page.click('.appearance .density >> nth=0 >> text=Compact')
  await page.waitForSelector('.card.compact')
  await page.reload()
  await page.waitForSelector('.card.compact')
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light')
  // Back to the defaults.
  await page.evaluate(() => ['savor-prefs', 'savor-theme'].forEach((k) => localStorage.removeItem(k)))
  await page.reload()
  await page.waitForSelector('.card .label-pill')
})

test('feedback opens the issue form on GitHub with the text and the version', async () => {
  await page.context().route('https://github.com/**', (route) => route.fulfill({ body: 'ok' }))
  await page.click('button[title="Send feedback"]')
  await page.fill('.feedback-dialog textarea', 'Pins should be sortable')
  const [issue] = await Promise.all([page.context().waitForEvent('page'), page.click('text=Continue on GitHub')])
  await issue.waitForURL(/github\.com/)
  const url = new URL(issue.url())
  assert.equal(url.origin + url.pathname, 'https://github.com/robinchoice/savor/issues/new')
  assert.equal(url.searchParams.get('title'), 'Pins should be sortable')
  assert.match(url.searchParams.get('body'), /^Pins should be sortable\n\n---\nSavor \d+\.\d+\.\d+ · \w+ \w+$/)
  await issue.close()
  await page.click('.feedback-dialog >> text=Done')
  await page.waitForSelector('.feedback-dialog', { state: 'detached' })
})

test('the bug button sends a bug report with a marked screenshot, once it is switched on', async () => {
  assert.equal(await page.locator('.bug-button').count(), 0)
  await page.click('.account')
  await page.click('.account-dialog summary:has-text("App settings")')
  await page.click('.account-dialog .setting:has-text("Bug button") .switch')
  await page.click('.account-dialog >> text=Done')
  await page.click('.bug-button')
  // The screenshot leaves out the bug button itself.
  const shot = await page.waitForSelector('.feedback-dialog .bug-shot')
  assert.match(await shot.getAttribute('src'), /^data:image\/jpeg;base64,/)
  await page.click('text=Mark the spot')
  const box = await page.locator('.bug-mark-canvas img').boundingBox()
  await page.mouse.move(box.x + 20, box.y + 20)
  await page.mouse.down()
  await page.mouse.move(box.x + 120, box.y + 80)
  await page.mouse.up()
  await page.click('.bug-mark-bar >> text=Done')
  await page.waitForSelector('.bug-mark', { state: 'detached' })
  const marked = await shot.getAttribute('src')
  await page.fill('.feedback-dialog textarea', 'The pin icon overlaps the name')
  await page.click('text=Send report')
  await page.waitForSelector('.feedback-dialog >> text=Thanks, your report was sent.')
  const [report] = reports
  assert.equal(report.text, 'The pin icon overlaps the name')
  assert.equal(report.screenshot, marked)
  const context = Object.fromEntries(report.context)
  assert.deepEqual(Object.keys(context), ['Page', 'Version', 'Device', 'Window', 'Language', 'Failed calls', 'Agents', 'Default agent', 'Relay', 'Changed settings', 'Report ID'])
  assert.match(context.Version, /^Savor \d+\.\d+\.\d+ · \w+ \w+$/)
  assert.match(context.Agents, /Claude Code/)
  assert.equal(context.Relay, 'off')
  // The ID shown after sending is the one in the report and in the daemon's log.
  assert.match(context['Report ID'], /^BUG-\d{8}T\d{6}Z-[0-9a-f]{6}$/)
  assert.equal(await page.textContent('.feedback-dialog .bug-id'), context['Report ID'])
  await page.click('.feedback-dialog >> text=Done')
  await page.click('.account')
  await page.click('.account-dialog summary:has-text("App settings")')
  await page.click('.account-dialog .setting:has-text("Bug button") .switch')
  await page.click('.account-dialog >> text=Done')
  await page.waitForSelector('.bug-button', { state: 'detached' })
})

test('the account dialog shows this computer, its devices and agents', async () => {
  const me = (await api('GET', '/me')).body
  assert.equal(me.host, os.hostname())
  await page.click('.account')
  await page.waitForSelector(`.account-dialog >> text=Savor ${me.version}`)
  await page.click('text=Connect a personal device')
  await page.waitForSelector('.account-dialog .qr svg')
  await page.click('.account-dialog summary:has-text("Agents")')
  await page.waitForSelector('.account-dialog .setting:has-text("Claude Code") >> text=Signed in')
  // The feedback button can leave the toolbar.
  await page.uncheck('.account-dialog label:has-text("Show feedback in toolbar") input')
  await page.waitForSelector('button[title="Send feedback"]', { state: 'detached' })
  await page.check('.account-dialog label:has-text("Show feedback in toolbar") input')
  await page.click('.account-dialog >> text=Done')
  await page.waitForSelector('button[title="Send feedback"]')
})

test('browser mode gives the page the stage and draws it in the size of that space', async (t) => {
  const site = http.createServer((_, res) => res.setHeader('content-type', 'text/html').end('<h1>Brotzeit</h1>')).listen(0)
  t.after(() => site.close())
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'build a page' })).body
  const threadBase = `/projects/${project.id}/threads/${thread.id}`
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: build a page')
  // Without a preview the conversation is a chat with the list beside it.
  assert.deepEqual([await page.isVisible('.conv-list'), await page.isVisible('.stage')], [true, false])

  // The first preview opens the browser: the list makes room, and the page is as large as the stage.
  assert.equal((await api('POST', `${threadBase}/browser/open`, { url: `http://127.0.0.1:${site.address().port}/` })).status, 200)
  await page.waitForSelector('.stage .screen')
  assert.equal(await page.isVisible('.conv-list'), false)
  const sizes = () => page.evaluate(() => {
    const img = document.querySelector('.screen'), wrap = document.querySelector('.screen-wrap')
    return { frame: [img.naturalWidth, img.naturalHeight], space: [wrap.clientWidth, wrap.clientHeight], shown: [img.width, img.height] }
  })
  const told = async () => assert.fail('timed out: ' + JSON.stringify([await sizes(), await page.locator('.preview .error-text').allTextContents()]))
  await until(async () => {
    const { frame, space } = await sizes()
    return frame[0] === space[0] && frame[1] === space[1]
  }).catch(told)
  // The phone layout is drawn one to one, the desktop layout scaled down to the space.
  await page.click('.devices >> text=390')
  await until(async () => (await sizes()).frame[0] === 390).catch(told)
  await page.click('.devices >> text=1280')
  await until(async () => (await sizes()).frame[0] === 1280).catch(told)
  const desktop = await sizes()
  assert.equal(desktop.shown[0], desktop.space[0])
  await page.click('.devices >> text=Fit')

  // With the chat hidden, a small composer stays over the page and shows what the agent answers.
  await page.click('[title="Hide chat"]')
  await page.waitForSelector('.float .composer')
  assert.equal(await page.isVisible('.thread-head'), false)
  await send('make it warmer')
  await page.click('.bubble:has-text("Echo: make it warmer")')
  await page.waitForSelector('.messages >> text=Echo: make it warmer')

  // Back in the chat, a card under the answer leads to the preview. The choice stays with the conversation.
  await page.click('.modes [title="Chat"]')
  await page.waitForSelector('.conv-list')
  await page.waitForSelector('.preview-card')
  await page.reload()
  await page.waitForSelector('.thread-head')
  assert.equal(await page.isVisible('.stage'), false)
  await page.click('.preview-card')
  await page.waitForSelector('.stage .screen')

  // On a phone the page takes the whole view, and finding in the conversation leads back to the chat.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForSelector('.float .composer')
  assert.equal(await page.isVisible('.messages'), false)
  await page.keyboard.press('Control+f')
  await page.waitForSelector('.find-bar input')
  await page.setViewportSize({ width: 1400, height: 900 })
})

test('panels resize and dock elsewhere, free windows move, and the settings reset the layout', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'arrange the panels' })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: arrange the panels')
  await page.click('.subbar [title="Terminal"]')
  await page.waitForSelector('.dock-leaf[data-panel="terminal"] .terminal-panel')
  const box = (id) => page.locator(`.dock-leaf[data-panel="${id}"]`).boundingBox()
  const dragTo = async (from, x, y) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(x, y, { steps: 4 })
    await page.mouse.up()
  }

  // The border between list and chat moves, and the width stays after a reload.
  const list = await box('list')
  await dragTo({ x: list.x + list.width, y: list.y + 200 }, list.x + list.width + 100, list.y + 200)
  assert.equal(Math.round((await box('list')).width), Math.round(list.width + 100))
  await page.evaluate(() => localStorage.setItem('savor-prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('savor-prefs')), shortcuts: { arrange: 'L' } })))
  await page.reload()
  await page.waitForSelector('.dock-leaf[data-panel="terminal"] .terminal-panel')
  assert.equal(Math.round((await box('list')).width), Math.round(list.width + 100))

  // Arranging, here by its key: the terminal dropped on the right edge of the chat docks beside it.
  await page.keyboard.press('Alt+l')
  await page.waitForSelector('.arrange-bar')
  const terminal = await box('terminal')
  const chat = await box('main')
  await dragTo({ x: terminal.x + terminal.width / 2, y: terminal.y + terminal.height / 2 }, chat.x + chat.width - 20, chat.y + chat.height / 2)
  await page.click('.arrange-bar >> text=Done')
  const [docked, beside] = [await box('terminal'), await box('main')]
  assert.ok(docked.x > beside.x && docked.y === beside.y && docked.height === beside.height, JSON.stringify([docked, beside]))
  await page.waitForSelector('.dock-leaf[data-panel="terminal"] .terminal-screen')

  // Free windows move by their head.
  await page.click('.account')
  await page.click('.account-dialog summary:has-text("App settings")')
  await page.click('.account-dialog .setting:has-text("Free windows") .switch')
  await page.click('.account-dialog >> text=Done')
  await page.waitForSelector('.dock-leaf.window .window-head')
  assert.equal(await page.isVisible('[title="Arrange panels"]'), false)
  const window = await box('terminal')
  await dragTo({ x: window.x + 40, y: window.y + 10 }, window.x - 160, window.y + 10)
  assert.ok((await box('terminal')).x < window.x - 100)

  // One click in the settings puts everything back.
  await page.click('.account')
  await page.click('.account-dialog summary:has-text("App settings")')
  await page.click('.account-dialog .setting:has-text("Free windows") .switch')
  await page.click('.account-dialog .setting:has-text("Layout") >> text=Reset')
  await page.click('.account-dialog >> text=Done')
  assert.equal(Math.round((await box('list')).width), Math.round(list.width))
  const [below, main] = [await box('terminal'), await box('main')]
  assert.ok(below.y > main.y + main.height && below.width > main.width, JSON.stringify([below, main]))
  await page.click('.subbar [title="Terminal"]')
})

test('the preview takes the mouse, shortcuts and the clipboard', async (t) => {
  let typed = null
  const site = http.createServer((req, res) => {
    if (req.url.startsWith('/v?')) typed = decodeURIComponent(req.url.slice(3))
    res.setHeader('content-type', 'text/html').end(`<input style="position:fixed;left:0;top:0;width:300px;height:40px" oninput="fetch('/v?' + encodeURIComponent(this.value))">
      <p style="position:fixed;left:0;top:100px;margin:0;font:40px monospace">Brotzeit Weißwurst</p>`)
  }).listen(0)
  t.after(() => site.close())
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'build a form' })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: build a form')
  await api('POST', `/projects/${project.id}/threads/${thread.id}/browser/open`, { url: `http://127.0.0.1:${site.address().port}/` })
  await page.waitForSelector('.stage .screen')
  // Points in the page, where they are drawn in the UI.
  const at = (x, y) => page.evaluate(([x, y]) => {
    const img = document.querySelector('.screen'), r = img.getBoundingClientRect()
    return { x: r.left + (x * r.width) / img.naturalWidth, y: r.top + (y * r.height) / img.naturalHeight }
  }, [x, y])
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText())

  let p = await at(100, 20)
  await page.mouse.click(p.x, p.y)
  await page.evaluate(() => navigator.clipboard.writeText('Leberkäs'))
  await page.keyboard.press('Control+v')
  await until(() => typed === 'Leberkäs')
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+x')
  await until(() => typed === '')
  assert.equal(await clipboard(), 'Leberkäs')

  // A double click selects a word, a drag selects across words (from behind, a press in the selection would drag it).
  p = await at(60, 120)
  await page.mouse.dblclick(p.x, p.y)
  await page.keyboard.press('Control+c')
  await until(async () => (await clipboard()) === 'Brotzeit')
  const end = await at(400, 120)
  await page.mouse.move(end.x, end.y)
  await page.mouse.down()
  await page.mouse.move(p.x - 55, p.y, { steps: 5 })
  await page.mouse.up()
  await page.keyboard.press('Control+c')
  await until(async () => (await clipboard()).startsWith('Brotzeit Wei'))
})

test('the preview bounds frame requests and forwards touch taps and swipes', async (t) => {
  let clicked = false, scrolled = 0, active = 0, maximum = 0, frames = 0, fail = false
  const site = http.createServer((req, res) => {
    if (req.url === '/clicked') clicked = true
    if (req.url.startsWith('/scrolled?')) scrolled = Number(req.url.split('?')[1])
    res.setHeader('content-type', 'text/html').end(`<body style="height:4000px"><button style="position:fixed;left:0;top:0;width:200px;height:100px" onclick="fetch('/clicked')">Tap</button><script>onscroll = () => fetch('/scrolled?' + scrollY)</script>`)
  }).listen(0)
  t.after(() => site.close())
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'touch preview' })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: touch preview')
  const pattern = '**/browser/snapshot?*'
  await page.route(pattern, async (route) => {
    active++
    frames++
    maximum = Math.max(maximum, active)
    await new Promise((resolve) => setTimeout(resolve, 250))
    if (fail) await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Preview offline"}' })
    else await route.continue()
    active--
  })
  t.after(() => page.unrouteAll({ behavior: 'wait' }))
  await api('POST', `/projects/${project.id}/threads/${thread.id}/browser/open`, { url: `http://127.0.0.1:${site.address().port}/` })
  await page.waitForSelector('.stage .screen')
  await page.waitForFunction(() => document.querySelector('.screen')?.naturalWidth > 0)
  const gesture = (moves) => page.locator('.screen').evaluate((img, moves) => {
    const r = img.getBoundingClientRect()
    const touch = (x, y) => new Touch({ identifier: 1, target: img, clientX: r.left + x, clientY: r.top + y })
    const event = (type, p) => img.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [p], changedTouches: [p] }))
    event('touchstart', touch(...moves[0]))
    for (const p of moves.slice(1)) event('touchmove', touch(...p))
    event('touchend', touch(...moves.at(-1)))
  }, moves)
  await gesture([[50, 30]])
  await until(() => clicked)
  await gesture([[100, 300], [100, 250], [100, 150]])
  await until(() => scrolled > 100)
  await until(() => frames >= 4)
  assert.equal(maximum, 1, 'a slow connection has at most one frame request in flight')
  let revision = ''
  await until(async () => {
    const shot = (await api('GET', `/projects/${project.id}/threads/${thread.id}/browser/snapshot?after=${revision}`)).body
    revision = shot.revision
    return shot.frame === null
  })
  fail = true
  await page.waitForSelector('.preview .error-text:has-text("Preview offline")')
  const attempts = frames
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(frames, attempts, 'failed requests wait instead of flooding the relay')
})

test('a turn cut off by a restart continues in the same agent session', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const t = `/projects/${project.id}/threads`
  const thread = (await api('POST', t, { text: 'slow: survive' })).body
  const read = async () => (await api('GET', `${t}/${thread.id}`)).body
  await until(async () => (await read()).messages.some((m) => m.text === 'On it.'))
  assert.equal((await api('POST', `${t}/${thread.id}/messages`, { text: 'after the restart' })).body.delivered, false)
  // An update the agent sends again after the restart, because it cannot know whether it arrived.
  const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const update = async () => {
    const client = new Client({ name: 'e2e', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?project=${project.id}&thread=${thread.id}`), { requestInit: { headers: { authorization: `Bearer ${mcpToken}` } } }))
    const r = await client.callTool({ name: 'send_user_requested_message', arguments: { idempotencyKey: 'halfway', text: 'Halfway there.' } })
    await client.close()
    return JSON.parse(r.content[0].text).id
  }
  const sent = await update()

  server.kill()
  await new Promise((resolve) => server.on('exit', resolve))
  await startDaemon()
  assert.equal(await update(), sent)

  // The conversation is working again without anyone sending something, in the session the agent had.
  await until(async () => (await read()).busy)
  const sessionId = (await read()).thread.agentSessions[0].sessionId
  await until(() => agentRuns().some((r) => r.agent === 'claude' && r.argv[r.argv.indexOf('--resume') + 1] === sessionId))
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: survive')
  await until(async () => (await read()).messages.some((m) => m.text === 'Echo: survive (after a restart)'))
  // What was queued follows, and the request kept its one acknowledgement.
  await until(async () => (await read()).messages.some((m) => m.text === 'Echo: after the restart'))
  const { messages, thread: saved } = await read()
  assert.equal(messages.filter((m) => m.kind === 'ack' && m.ts < messages.find((m) => m.text === 'after the restart').ts).length, 1)
  assert.equal(messages.filter((m) => m.text === 'Halfway there.').length, 1)
  assert.equal(saved.workingSince, null)
})

test('a turn that stops at a usage limit continues once it resets, also after a restart, and what is queued waits', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const t = `/projects/${project.id}/threads`
  const read = async (id) => (await api('GET', `${t}/${id}`)).body
  const thread = (await api('POST', t, { text: 'limit: soon' })).body
  await until(async () => (await read(thread.id)).messages.some((m) => m.text === 'On it.'))
  assert.equal((await api('POST', `${t}/${thread.id}/messages`, { text: 'queued behind the limit' })).body.delivered, false)
  fs.writeFileSync(AGENT_LOG + '.release', 'limit: soon')
  await until(async () => (await read(thread.id)).thread.resumeAt)
  let r = await read(thread.id)
  assert.equal(r.waiting, true)
  assert.ok(r.messages.some((m) => m.kind === 'error' && m.text === "You've hit your limit · resets 3pm"))
  assert.ok(r.messages.some((m) => m.text === 'queued behind the limit' && m.delivered === false), 'the queue waits for the limit')
  // The turn continues on the same request, and the queue follows.
  await until(async () => (await read(thread.id)).messages.some((m) => m.text === 'Echo: limit: soon (after the limit)'))
  await until(async () => (await read(thread.id)).messages.some((m) => m.text === 'Echo: queued behind the limit'))
  r = await read(thread.id)
  assert.equal(r.messages.filter((m) => m.kind === 'ack').length, 2)
  assert.deepEqual([r.thread.resumeAt, r.thread.error, r.waiting], [null, null, false])

  // A limit that resets later: the conversation shows when it continues, a stop cancels that.
  const stopped = (await api('POST', t, { text: 'limit-later: stop me' })).body
  await until(async () => (await read(stopped.id)).thread.resumeAt)
  await page.goto(`${base}/#/p/${project.id}/t/${stopped.id}`)
  await page.waitForSelector('.working-row:has-text("Usage limit · continues")')
  await api('POST', `${t}/${stopped.id}/stop`)
  r = await read(stopped.id)
  assert.deepEqual([r.thread.resumeAt, r.waiting, r.messages.at(-1).text], [null, false, 'Turn stopped.'])

  // The time to continue is kept on disk; one that passed while Savor was down continues at the start.
  const later = (await api('POST', t, { text: 'limit-later: survive' })).body
  await until(async () => (await read(later.id)).thread.resumeAt)
  server.kill()
  await new Promise((resolve) => server.on('exit', resolve))
  const file = path.join(project.path, '.savor', 'threads', later.id, 'thread.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), resumeAt: new Date(Date.now() - 1000).toISOString() }))
  await startDaemon()
  await until(async () => (await read(later.id)).messages.some((m) => m.text === 'Echo: limit-later: survive (after the limit)'))
  assert.equal((await read(later.id)).thread.resumeAt, null)
})

test('agents wait for CI without holding their turn, and Savor continues the request with the result', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const t = `/projects/${project.id}/threads`
  const read = async (id) => (await api('GET', `${t}/${id}`)).body
  const conclusion = async (id) => {
    await until(async () => (await read(id)).messages.some((m) => m.kind === 'conclusion'), 40_000)
    return (await read(id)).messages.find((m) => m.kind === 'conclusion').text
  }
  const head = gitIn(PROJECT, 'rev-parse', 'HEAD')
  const run = (status, conclusion, name = 'CI') => ({ databaseId: 7, name, workflowName: name, status, conclusion, url: `https://github.com/acme/app/actions/runs/7` })
  const runs = (list) => fs.writeFileSync(AGENT_LOG + '.gh.json', JSON.stringify({ [head]: list }))

  // Runs that already finished come back right away; gh failing reaches the agent as an error.
  runs([run('completed', 'success')])
  assert.equal(await conclusion((await api('POST', t, { text: 'ci: done already' })).body.id), `Watch: CI for ${head.slice(0, 7)}: all 1 runs passed.\n- CI: success https://github.com/acme/app/actions/runs/7`)
  runs('logged-out')
  assert.match(await conclusion((await api('POST', t, { text: 'ci: no login' })).body.id), /^Watch: gh run list failed: To get started with GitHub CLI/)

  // Runs still going: the turn ends without a conclusion, the conversation waits, and the request continues with the result.
  runs([run('in_progress', '')])
  const waiting = (await api('POST', t, { text: 'ci: wait for it' })).body
  await until(async () => (await read(waiting.id)).waiting)
  assert.equal((await read(waiting.id)).thread.ciWatch.sha, head)
  await page.goto(`${base}/#/p/${project.id}/t/${waiting.id}`)
  await page.waitForSelector(`.working-row:has-text("Waiting for CI · ${head.slice(0, 7)}")`)
  runs([run('completed', 'failure')])
  assert.equal(
    await conclusion(waiting.id),
    `After CI: CI for ${head.slice(0, 7)}: 1 of 1 runs failed.\n- CI: failure https://github.com/acme/app/actions/runs/7\nThe log of a failed run: gh run view 7 --log-failed`,
  )
  assert.deepEqual([(await read(waiting.id)).thread.ciWatch, (await read(waiting.id)).waiting], [null, false])

  // A stop ends the wait.
  runs([run('in_progress', '')])
  const stopped = (await api('POST', t, { text: 'ci: stop me' })).body
  await until(async () => (await read(stopped.id)).waiting)
  await api('POST', `${t}/${stopped.id}/stop`)
  assert.deepEqual([(await read(stopped.id)).thread.ciWatch, (await read(stopped.id)).waiting], [null, false])

  // An agent that concluded without waiting: the watch survives a restart, and only a failure reaches the user.
  const concluded = (await api('POST', t, { text: 'ci-done: fire and forget' })).body
  assert.equal(await conclusion(concluded.id), 'Done without waiting.')
  assert.equal((await read(concluded.id)).waiting, false)
  server.kill()
  await new Promise((resolve) => server.on('exit', resolve))
  runs([run('completed', 'cancelled', 'Deploy')])
  await startDaemon()
  // The list leaves the conversation unread, opening it would not.
  await until(async () => (await api('GET', t)).body.find((x) => x.id === concluded.id).unread)
  const after = await read(concluded.id)
  assert.ok(after.messages.at(-1).kind === 'error' && after.messages.at(-1).text.startsWith(`CI for ${head.slice(0, 7)}: 1 of 1 runs failed.\n- Deploy: cancelled`))
  assert.deepEqual([after.thread.ciWatch, after.messages.filter((m) => m.kind === 'conclusion').length], [null, 1])

  // A conversation in a folder without git watches a commit of another project's repo there, also after a restart.
  fs.mkdirSync(path.join(TMP, 'admin-folder'))
  const admin = (await api('POST', '/projects', { path: path.join(TMP, 'admin-folder') })).body
  const at = `/projects/${admin.id}/threads`
  const readAdmin = async (id) => (await api('GET', `${at}/${id}`)).body
  const adminConclusion = async (id) => {
    await until(async () => (await readAdmin(id)).messages.some((m) => m.kind === 'conclusion'), 40_000)
    return (await readAdmin(id)).messages.find((m) => m.kind === 'conclusion').text
  }
  assert.match(await adminConclusion((await api('POST', at, { text: 'ci-in: /nowhere' })).body.id), /^Watch: Unknown project \/nowhere/)
  runs([run('in_progress', '')])
  const elsewhere = (await api('POST', at, { text: `ci-in: ${project.id}` })).body
  await until(async () => (await readAdmin(elsewhere.id)).waiting)
  assert.deepEqual((({ sha, projectId }) => ({ sha, projectId }))((await readAdmin(elsewhere.id)).thread.ciWatch), { sha: head, projectId: project.id })
  server.kill()
  await new Promise((resolve) => server.on('exit', resolve))
  runs([run('completed', 'success')])
  fs.rmSync(AGENT_LOG + '.gh.cwd', { force: true })
  await startDaemon()
  assert.equal(await adminConclusion(elsewhere.id), `After CI: CI for ${head.slice(0, 7)}: all 1 runs passed.\n- CI: success https://github.com/acme/app/actions/runs/7`)
  assert.deepEqual([...new Set(fs.readFileSync(AGENT_LOG + '.gh.cwd', 'utf8').trim().split('\n'))], [fs.realpathSync(PROJECT)])
})

test('the status bar shows the running CI runs after a push, and a failed run until it is dismissed', { timeout: 90_000 }, async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  // One clock reading, so the durations come out exact.
  const now = Date.now()
  const ago = (s) => new Date(now - s * 1000).toISOString()
  const listed = (id, number, status, conclusion, startedAt, updatedAt = startedAt) => ({ databaseId: id, number, workflowName: 'CI', workflowDatabaseId: 1, status, conclusion, url: `https://github.com/acme/app/actions/runs/${id}`, createdAt: startedAt, startedAt, updatedAt })
  const earlier = [listed(1, 10, 'completed', 'success', ago(4000), ago(3700)), listed(2, 11, 'completed', 'success', ago(3000), ago(2500)), listed(3, 9, 'completed', 'failure', ago(5000), ago(4900))]
  const gh = (live) => fs.writeFileSync(AGENT_LOG + '.gh.json', JSON.stringify({ live, jobs: { 4: [{ status: 'completed', steps: [{ status: 'completed' }, { status: 'completed' }] }, { status: 'in_progress', steps: [{ status: 'completed' }, { status: 'in_progress' }, { status: 'queued' }] }] } }))
  gh([listed(4, 12, 'in_progress', '', ago(40)), ...earlier])
  await page.goto(`${base}/#/p/${project.id}`)

  // A push renames the new remote-tracking ref into .git/refs/remotes/origin; nothing is asked before.
  const refs = path.join(PROJECT, '.git', 'refs', 'remotes', 'origin')
  fs.mkdirSync(refs, { recursive: true })
  let n = 0
  await until(async () => {
    fs.writeFileSync(path.join(refs, `push-${n++}`), gitIn(PROJECT, 'rev-parse', 'HEAD'))
    await new Promise((r) => setTimeout(r, 300))
    return (await api('GET', '/ci')).body.length > 0
  }, 40_000)
  const [run] = (await api('GET', '/ci')).body
  assert.deepEqual({ ...run, startedAt: undefined }, { id: 4, projectId: project.id, project: project.name, workflow: 'CI', number: 12, url: 'https://github.com/acme/app/actions/runs/4', status: 'in_progress', failed: false, startedAt: undefined, done: 3, total: 5, typicalMs: 400_000 })
  await page.waitForSelector('.statusbar .ci-run:has-text("#12 CI 3/5")')
  assert.match(await page.locator('.statusbar .ci-run').innerText(), /\+\d:\d\d ~\d:\d\d/)
  assert.equal(await page.locator('.statusbar .ci-track.moving').count(), 0)

  // Runs that don't fit scroll through like a news ticker, two copies in a row.
  const narrow = await page.addStyleTag({ content: '.ci-ticker { max-width: 60px }' })
  await page.waitForSelector('.statusbar .ci-track.moving')
  assert.equal(await page.locator('.statusbar .ci-runs').count(), 2)
  await narrow.evaluate((el) => el.remove())
  await page.waitForSelector('.statusbar .ci-track.moving', { state: 'detached' })

  // The run fails: it stays red until it is dismissed. The failure before the push is not shown.
  // Two more fail after the push: one is dismissed on its own, the other two all at once.
  const fresh = new Date().toISOString()
  gh([listed(4, 12, 'completed', 'failure', ago(60), ago(1)), listed(5, 13, 'completed', 'failure', fresh), listed(6, 14, 'completed', 'failure', fresh), ...earlier])
  await page.waitForSelector('.statusbar .ci-run.failed:has-text("#14 CI failed")', { timeout: 30_000 })
  await page.click('.statusbar .ci-run:has-text("#12") .ci-dismiss')
  await page.waitForSelector('.statusbar .ci-run:has-text("#12")', { state: 'detached' })
  await page.click('.statusbar .ci-dismiss.all')
  await page.waitForSelector('.statusbar .ci-run', { state: 'detached' })
  assert.deepEqual((await api('GET', '/ci')).body, [])
  for (let i = 0; i < n; i++) fs.rmSync(path.join(refs, `push-${i}`))
})

test("the header shows how full the agent's context window is", async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  await page.goto(`${base}/#/p/${project.id}`)
  await page.reload()
  await newConversation()
  await send('how full')
  await page.waitForSelector('text=Echo: how full')
  await page.waitForSelector('.thread-sub .context:has-text("Context 19%")')
  assert.match(await page.locator('.thread-sub .context').getAttribute('title'), /^38,000 of 200,000 tokens/)

  // Codex names the window with every update. Another agent starts with an empty context.
  const threads = `/projects/${project.id}/threads`
  const thread = (await api('POST', threads, { text: 'codex context', agent: { provider: 'codex' } })).body
  await until(async () => (await api('GET', `${threads}/${thread.id}`)).body.messages.some((m) => m.kind === 'conclusion'))
  assert.deepEqual((await api('GET', `${threads}/${thread.id}`)).body.thread.context, { tokens: 51200, window: 256000 })
  assert.equal((await api('PATCH', `${threads}/${thread.id}`, { agent: project.agent })).body.context, null)
})

test('a fork continues in a conversation of its own, as a copy of the agent session where there is one', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const threads = `/projects/${project.id}/threads`
  const read = async (id) => (await api('GET', `${threads}/${id}`)).body
  const idle = (id) => until(async () => !(await read(id)).busy && (await read(id)).messages.some((m) => m.kind === 'conclusion'))
  const flag = (run, name) => run.argv[run.argv.indexOf(name) + 1]
  const sessionOf = (thread, provider) => thread.agentSessions.find((s) => s.provider === provider)?.sessionId

  // The page learns from a reload that Claude Code is the project's agent again.
  await page.goto(`${base}/#/p/${project.id}`)
  await page.reload()
  await newConversation()
  await send('first approach')
  await page.waitForSelector('text="Echo: first approach"')
  const parentId = page.url().match(/\/t\/(\w+)/)[1]
  assert.equal((await read(parentId)).thread.agent.provider, 'claude')
  await idle(parentId)
  await page.click('.head-actions [title="More"]')
  await page.click('.menu >> text=Fork conversation')
  await page.waitForSelector('h1:has-text("Fork of first approach")')
  const forkId = page.url().match(/\/t\/(\w+)/)[1]
  assert.notEqual(forkId, parentId)
  await send('another approach')
  await page.waitForSelector('text="Echo: another approach"')
  // Claude Code resumed the session of the first conversation as a fork under an ID of its own.
  const parentSession = sessionOf((await read(parentId)).thread, 'claude')
  const run = agentRuns().find((r) => r.agent === 'claude' && r.argv.includes('--fork-session') && flag(r, '--resume') === parentSession)
  assert.ok(run, 'a Claude Code process forked the session of the first conversation')
  assert.equal(sessionOf((await read(forkId)).thread, 'claude'), flag(run, '--session-id'))
  assert.notEqual(flag(run, '--session-id'), parentSession)
  assert.equal((await read(parentId)).messages.length, 3, 'the first conversation stays as it was')
  // The fork leads back to where it came from.
  await page.click('.thread-sub .fork')
  await page.waitForSelector('text="Echo: first approach"')
  assert.ok(page.url().endsWith(`/t/${parentId}`))

  // Codex and OpenCode fork their sessions.
  for (const provider of ['codex', 'opencode']) {
    const parent = (await api('POST', threads, { text: `${provider} original`, agent: { provider } })).body
    await idle(parent.id)
    const session = sessionOf((await read(parent.id)).thread, provider)
    const fork = (await api('POST', `${threads}/${parent.id}/fork`)).body
    assert.deepEqual(fork.fork, { provider, sessionId: session, messages: (await read(parent.id)).messages.length })
    assert.equal(fork.parentId, parent.id)
    await api('POST', `${threads}/${fork.id}/messages`, { text: 'branch' })
    await idle(fork.id)
    const own = sessionOf((await read(fork.id)).thread, provider)
    assert.equal(own, `fork-of-${session}`)
  }

  // A conversation that moved on after the fork is not copied any more: the fork gets its history up to the fork.
  const late = (await api('POST', `${threads}/${parentId}/fork`)).body
  await api('POST', `${threads}/${parentId}/messages`, { text: 'later in the original' })
  await until(async () => (await read(parentId)).messages.some((m) => m.text === 'Echo: later in the original'))
  await api('POST', `${threads}/${late.id}/messages`, { text: 'recall' })
  await idle(late.id)
  const upTo = (await read(late.id)).messages.find((m) => m.kind === 'conclusion').text
  assert.match(upTo, /\[agent\] Echo: first approach/)
  assert.ok(!upTo.includes('later in the original'))
  const lateSession = sessionOf((await read(late.id)).thread, 'claude')
  assert.ok(!agentRuns().find((r) => r.agent === 'claude' && flag(r, '--session-id') === lateSession).argv.includes('--fork-session'))

  // An agent without a session to branch off gets the history of the first conversation, and where to read all of it.
  const codexParent = (await api('GET', threads)).body.find((t) => t.title === 'codex original')
  const other = (await api('POST', `${threads}/${codexParent.id}/fork`)).body
  await api('PATCH', `${threads}/${other.id}`, { agent: project.agent })
  await api('POST', `${threads}/${other.id}/messages`, { text: 'recall' })
  await idle(other.id)
  const handed = (await read(other.id)).messages.find((m) => m.kind === 'conclusion').text
  assert.match(handed, /\[user\] codex original/)
  assert.match(handed, /\[agent\] Codex echo: codex original/)
  assert.ok(handed.includes(`read_conversation with the id ${codexParent.id} returns all of it`))

  // While the agent works there is nothing settled to fork.
  const working = (await api('POST', threads, { text: 'slow: fork me' })).body
  await until(async () => (await read(working.id)).messages.some((m) => m.text === 'On it.'))
  assert.equal((await api('POST', `${threads}/${working.id}/fork`)).status, 400)
  fs.writeFileSync(AGENT_LOG + '.release', 'slow: fork me')
  await idle(working.id)
  await api('PATCH', `/projects/${project.id}`, { agent: project.agent })
})

test('the All tab answers questions in place and starts what waits in the backlog', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const threads = `/projects/${project.id}/threads`
  const read = async (id) => (await api('GET', `${threads}/${id}`)).body
  const asked = (await api('POST', threads, { text: 'ask: Ship the footer?', agent: { provider: 'claude' } })).body
  const done = (await api('POST', threads, { text: 'plan the footer', agent: { provider: 'claude' } })).body
  const third = (await api('POST', threads, { text: 'plan the sidebar', agent: { provider: 'claude' } })).body
  await until(async () => (await read(asked.id)).decisions.some((d) => !d.resolved) && (await read(done.id)).messages.some((m) => m.kind === 'conclusion') && !(await read(done.id)).busy && (await read(third.id)).messages.some((m) => m.kind === 'conclusion') && !(await read(third.id)).busy)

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
  const count = await page.locator(`.menu button:has-text("${tab.name}") .board-menu-count`).textContent()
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

test('Pi and fx stream, use Savor MCP, require one-time approval and resume the selected model', async () => {
  const device = await pairDevice('CI harness phone')
  const project = (await api('POST', '/projects', { path: path.join(TMP, 'harnesses') })).body
  const base = `/projects/${project.id}/threads`
  for (const provider of ['pi', 'fx']) {
    const agent = { provider, model: 'fake/model', reasoning: 'low' }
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
    await api('PATCH', t, { agent: { reasoning: 'high' } }, device)
    await api('POST', `${t}/messages`, { text: 'wait' }, device)
    await until(async () => (await read()).drafts.some((d) => d.text === (provider === 'pi' ? 'Pi draft' : 'fx draft')))
    assert.ok(agentRuns().some((r) => r.agent === provider && r.resumed === (provider === 'pi' ? 'fake-pi' : 'fake-acp-session')))
    await api('POST', `${t}/stop`)
    await until(async () => !(await read()).busy)
    assert.deepEqual((await read()).drafts, [])
    await api('PATCH', t, { agent: { model: 'unsupported' } }, device)
    await api('POST', `${t}/messages`, { text: 'fail' }, device)
    await until(async () => !(await read()).busy)
    assert.match((await read()).thread.error, /model/i)
    await api('PATCH', t, { agent: { model: 'fake/unsafe' } }, device)
    await api('POST', `${t}/messages`, { text: 'reject unsafe session' }, device)
    await until(async () => !(await read()).busy)
    assert.match((await read()).thread.error, /approvals|permissions/)
  }
  await api('DELETE', `/projects/${project.id}`)
})
