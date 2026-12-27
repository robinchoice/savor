import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { HOME, PROJECT, AGENT_LOG, page, base, api, until, setupProject } from './e2e.mjs'

before(setupProject)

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
