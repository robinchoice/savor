// End-to-end tests: real daemon, real UI in headless Chromium, fake agents (test/fake-claude.mjs,
// test/fake-codex.mjs speaking the app-server protocol, test/fake-acp.mjs speaking ACP for OpenCode),
// a fake speech engine (test/fake-transcribe.mjs) behind Chromium's fake microphone and a fake GitHub CLI
// (test/fake-gh.mjs).
import { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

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
      SAVOR_GROK_BIN: path.join(TMP, 'grok'),
      SAVOR_AGY_BIN: path.join(TMP, 'agy'),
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

async function setup() {
  port = await freePort()
  base = `http://127.0.0.1:${port}`
  fs.mkdirSync(PROJECT)
  fs.symlinkSync(path.join(ROOT, 'test/fake-acp.mjs'), path.join(TMP, 'opencode'))
  for (const name of ['fx', 'agy', 'grok']) fs.symlinkSync(path.join(ROOT, 'test/fake-acp.mjs'), path.join(TMP, name))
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
}

after(async () => {
  await browser?.close()
  server?.kill()
  feedbackApi.close()
  // The daemon's preview browser and agents outlive it for a moment, and the browser keeps writing its profile.
  await until(() => !execFileSync('ps', ['-eo', 'args']).toString().includes(TMP))
  try {
    const { mcpToken } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
    const runs = agentRuns()
    assert.ok(runs.filter((r) => r.agent === 'codex').every((r) => r.argv[2] === 'app-server'))
    for (const r of runs.filter((r) => r.argv)) assert.ok(!r.argv.some((a) => a.includes(mcpToken)), `${r.agent} got the MCP token on its command line`)
    for (const r of runs.filter((r) => r.agent === 'claude')) assert.equal(r.configMode, 0o600)
    // The user's hooks run as in the terminal.
    for (const r of runs.filter((r) => r.agent === 'claude')) assert.ok(!JSON.parse(r.argv[r.argv.indexOf('--settings') + 1]).disableAllHooks)
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true })
  }
})

const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim()
const agentRuns = () => fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
async function pairDevice(name) {
  const pairing = (await api('POST', '/devices/pairing')).body
  return (await redeem(pairing.code, name)).headers.get('set-cookie').split(';')[0]
}

async function openProject() {
  await page.click('text=Projects')
  await page.click('text=Open any folder')
  await page.fill('.menu-form input', PROJECT)
  await page.click('.menu-form button')
  await page.waitForSelector('text=What do you want to build?')
}

async function setupProject() {
  await setup()
  await openProject()
  await send('hello savor')
  await page.waitForSelector('text=Echo: hello savor')
  await page.click('.mark-complete')
  await page.waitForSelector('.status:has-text("Finished")')
}

async function setupRepository() {
  await setupProject()
  gitIn(PROJECT, 'init', '-q', '-b', 'main')
  gitIn(PROJECT, 'commit', '-q', '--allow-empty', '-m', 'init')
}

export { ROOT, TMP, HOME, PROJECT, AGENT_LOG, server, browser, page, token, base, reports, SCHOLAR, freePort, api, until, redeem, newConversation, send, startDaemon, gitIn, agentRuns, pairDevice, setup, openProject, setupProject, setupRepository }
