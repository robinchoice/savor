import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { TMP, HOME, PROJECT, AGENT_LOG, server, page, base, api, until, newConversation, send, startDaemon, gitIn, agentRuns, setupRepository } from './e2e.mjs'

before(setupRepository)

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
