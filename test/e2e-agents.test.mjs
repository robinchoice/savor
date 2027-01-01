import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT, TMP, PROJECT, AGENT_LOG, page, base, api, until, redeem, newConversation, send, agentRuns, setupProject } from './e2e.mjs'

before(setupProject)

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
  await page.waitForSelector('.thread-sub .status:has-text("Ready")')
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
  assert.deepEqual(Object.keys(by), ['claude', 'codex', 'opencode', 'pi', 'fx', 'grok-build', 'agy'])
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
