#!/usr/bin/env node
// Stand-in for `codex app-server` used by the end-to-end tests: JSON-RPC over stdio with the v2
// methods Savor uses. It reaches Savor's MCP server through the -c mcp_servers.savor.* options (the
// bearer token comes from the environment variable they name).
// - "approve: <anything>" → item/commandExecution/requestApproval, then "Codex permission: <decision>"
// - "ask-native: <question>" → item/tool/requestUserInput with the options Red/Blue, then "Codex answered: <label>"
// - "answer: <text>" → a commentary, then "Codex answer: <text>" as its final message without a conclusion, streamed; its
//   second half waits for the test's release file
// - "slow: <text>" → waits for the test's release file, then "Codex echo: <text>" plus what turn/steer added meanwhile
// - With FAKE_CODEX_EPHEMERAL each process starts empty. "publish: blind" and "publish: check" retry
//   a local push (unconditionally or after reading the destination) and the same Savor update.
// - "open-page: <url>" → an MCP server asks through a URL elicitation to open that page, then "Codex page: <action>"
// - "fill-form: <message>" → an MCP server asks through a form elicitation for a name and a color, then "Codex form: <action> <content>"
// - a skill item in the input → "Codex skill: <name> from <path>"
// - review/start, thread/compact/start and thread/shellCommand → a turn with the item Codex reports for each
// - thread/goal/set → two turns, the second one meets the goal; goal edits without the origin "user" fail
// - mcpServerStatus/list → the servers docs (signed in) and tracker (not signed in)
// - mcpServer/oauth/login → a sign-in page on auth.example, then a successful mcpServer/oauthLogin/completed
// - account/rateLimits/read → a five-hour window 20 % used, 100 % while the test's full file exists
// - "plan: <text>" → a plan update with one step done and one in progress and a subagent that finished, then "Codex echo: <input>"
// - "forget: <text>" → acknowledges and ends the turn on plain text without a conclusion; asked for it, "Codex remembered: <input>".
//   "forget: subagent …" leaves a subagent running first; "forget: slow …" waits after the acknowledgement until it is interrupted
// - an input with "everywhere" in it → exits with "Invalid credential", like a Codex whose sign-in has expired
// - anything else → "Codex echo: <input>", with " (took over)" when Savor said it takes over from an agent at its limit
// While the test's hang file exists it never answers initialize, like an app-server that hangs at its start, and while
// its hang-resume file exists it never answers thread/resume.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import readline from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('codex-cli 9.9.9')
  process.exit(0)
}
if (process.env.FAKE_AGENT_LOG) fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ agent: 'codex', argv: process.argv }) + '\n')
const config = Object.fromEntries(args.filter((_, i) => args[i - 1] === '-c').map((a) => [a.slice(0, a.indexOf('=')), JSON.parse(a.slice(a.indexOf('=') + 1))]))
const mcpUrl = config['mcp_servers.savor.url']
const token = process.env[config['mcp_servers.savor.bearer_token_env_var']]

const out = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const notify = (method, params) => out({ jsonrpc: '2.0', method, params })
let nextId = 1000
const waiting = new Map()
const serverRequest = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    out({ jsonrpc: '2.0', id, method, params })
  })

let client = null
async function call(name, args) {
  if (!mcpUrl) return
  client ??= await (async () => {
    const c = new Client({ name: 'fake-codex', version: '1' })
    await c.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
    return c
  })()
  return client.callTool({ name, arguments: args })
}

const conclude = (text, tool = 'send_conclusion_message') => call(tool, { text, ...(tool === 'send_acknowledgement_message' && { summary: 'Work on the request.' }) })

let threadId = 'fake-codex-thread'
let cwd
let turnId = null
let added = []
const released = async (input) => {
  const release = process.env.FAKE_AGENT_LOG + '.release'
  while (!fs.existsSync(release) || fs.readFileSync(release, 'utf8') !== input) await new Promise((r) => setTimeout(r, 20))
}

async function runTurn(params) {
  const text = params.input.find((i) => i.type === 'text')?.text ?? ''
  const input = text.includes('New input:\n') ? text.slice(text.indexOf('New input:\n') + 'New input:\n'.length).trim() : text
  if (input.includes('everywhere')) {
    process.stderr.write('Invalid credential\n')
    process.exit(1)
  }
  const turn = { id: `turn-${nextId++}`, items: [], status: 'inProgress', error: null }
  turnId = turn.id
  notify('turn/started', { threadId, turn })
  const last = { totalTokens: 51200, inputTokens: 50000, cachedInputTokens: 40000, cacheWriteInputTokens: 0, outputTokens: 1200, reasoningOutputTokens: 0 }
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: last, last, modelContextWindow: 256000 } })
  notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'cmd1', command: 'echo hi', cwd: '.', status: 'inProgress' } })
  notify('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: 'cmd1', command: 'echo hi', cwd: '.', status: 'completed' } })
  if (input.startsWith('answer:')) return answerTurn(turn, input)
  if (input.startsWith('forget:') && !text.includes('without send_conclusion_message')) return forgetTurn(turn, input)
  const skill = params.input.find((i) => i.type === 'skill')
  let reply
  if (process.env.FAKE_CODEX_EPHEMERAL && input.startsWith('publish: ')) {
    const restarted = text.includes('Savor was restarted')
    const file = path.join(cwd, 'publication.json')
    const target = path.join(cwd, 'target.git')
    const git = (...args) => execFileSync('git', args, {
      cwd, encoding: 'utf8', env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_TRACE2_EVENT: path.join(cwd, 'git.jsonl') },
    }).trim()
    if (!restarted) {
      await conclude('Publishing.', 'send_acknowledgement_message')
      fs.writeFileSync(file, JSON.stringify({ sha: git('rev-parse', 'HEAD'), key: crypto.randomUUID() }))
    }
    const { sha, key } = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (input === 'publish: blind' || git('ls-remote', target, 'refs/heads/main').split('\t')[0] !== sha)
      git('push', target, `${sha}:refs/heads/main`)
    const result = await call('send_user_requested_message', { idempotencyKey: key, text: `Published ${sha}` })
    if (!restarted) return // Wait for the daemon to be killed before concluding.
    reply = `Confirmed ${key}: ${JSON.parse(result.content[0].text).id}`
  } else if (skill) {
    reply = `Codex skill: ${skill.name} from ${skill.path}`
  } else if (input.startsWith('approve:')) {
    const { decision } = await serverRequest('item/commandExecution/requestApproval', { threadId, turnId, itemId: 'cmd2', command: 'rm -rf build', cwd: '.', startedAtMs: Date.now() })
    reply = `Codex permission: ${decision}`
  } else if (input.startsWith('ask-native:')) {
    const question = input.slice('ask-native:'.length).trim()
    const { answers } = await serverRequest('item/tool/requestUserInput', {
      threadId,
      turnId,
      itemId: 'q1',
      isBlocking: true,
      questions: [{ id: 'color', header: 'Color', question, isOther: false, isSecret: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }],
    })
    reply = `Codex answered: ${answers.color.answers[0]}`
  } else if (input.startsWith('open-page:')) {
    const { action } = await serverRequest('mcpServer/elicitation/request', { threadId, turnId, serverName: 'docs', mode: 'url', message: 'Sign in to Docs.', url: input.slice('open-page:'.length).trim(), elicitationId: 'e1' })
    reply = `Codex page: ${action}`
  } else if (input.startsWith('fill-form:')) {
    const requestedSchema = { type: 'object', properties: { name: { type: 'string', title: 'Name' }, color: { type: 'string', enum: ['r', 'b'], enumNames: ['Red', 'Blue'] } }, required: ['name'] }
    const { action, content } = await serverRequest('mcpServer/elicitation/request', { threadId, turnId, serverName: 'docs', mode: 'form', _meta: null, message: input.slice('fill-form:'.length).trim(), requestedSchema })
    reply = `Codex form: ${action} ${JSON.stringify(content)}`
  } else {
    if (input.startsWith('plan:')) {
      notify('turn/plan/updated', { threadId, turnId, explanation: null, plan: [{ step: 'Read the code', status: 'completed' }, { step: 'Change it', status: 'inProgress' }] })
      const spawn = { type: 'collabAgentToolCall', id: 'spawn1', tool: 'spawnAgent', status: 'completed', senderThreadId: threadId, receiverThreadIds: ['sub-1'], prompt: 'Check the tests\nin detail', model: 'fake-mini', reasoningEffort: null, agentsStates: { 'sub-1': { status: 'running', message: null } } }
      notify('item/completed', { threadId, turnId, item: spawn })
      notify('item/completed', { threadId, turnId, item: { ...spawn, id: 'wait1', tool: 'wait', prompt: null, agentsStates: { 'sub-1': { status: 'completed', message: 'All green.' } } } })
    }
    if (input.startsWith('slow:')) await released(input)
    reply = input.startsWith('forget:') ? `Codex remembered: ${input}` : input.includes('Question: ') ? `Codex aside in ${threadId}: ${input.slice(input.indexOf('Question: ') + 10)}` : `Codex echo: ${input}${text.includes('and you take over') ? ' (took over)' : ''}`
  }
  if (turnId !== turn.id) return
  // Like the real app-server, calling an MCP tool first asks the client to approve it.
  const ok = !mcpUrl ? { action: 'accept' } : await serverRequest('mcpServer/elicitation/request', {
    threadId,
    turnId,
    serverName: 'savor',
    mode: 'form',
    _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_params: { text: reply } },
    message: 'Allow the savor MCP server to run tool "send_conclusion_message"?',
    requestedSchema: { type: 'object', properties: {} },
  })
  if (ok?.action !== 'accept') reply = `Codex MCP rejected: ${JSON.stringify(ok)}`
  if (added.length) reply += ` (added: ${added.join(', ')})`
  added = []
  await conclude(reply)
  // Its final text after a conclusion stays in the activity log.
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'msg1', text: '', phase: 'final_answer' } })
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg1', delta: reply })
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'msg1', text: reply, phase: 'final_answer' } })
  notify('turn/completed', { threadId, turn: { ...turn, status: 'completed' } })
  turnId = null
}

// A direct answer as Codex's final message, without send_conclusion_message: a commentary first, then the answer, whose
// second half waits for the test's release file.
async function answerTurn(turn, input) {
  const message = (id, phase, text) => notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id, text, phase } })
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'c1', text: '', phase: 'commentary' } })
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'c1', delta: 'Looking around.' })
  message('c1', 'commentary', 'Looking around.')
  const reply = `Codex answer: ${input.slice('answer:'.length).trim()}`
  const half = Math.ceil(reply.length / 2)
  notify('item/started', { threadId, turnId, item: { type: 'agentMessage', id: 'a1', text: '', phase: 'final_answer' } })
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'a1', delta: reply.slice(0, half) })
  await released(input)
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'a1', delta: reply.slice(half) })
  message('a1', 'final_answer', reply)
  notify('turn/completed', { threadId, turn: { ...turn, status: 'completed' } })
  turnId = null
}

// An acknowledgement, then the end of the turn on plain text, without send_conclusion_message.
async function forgetTurn(turn, input) {
  await conclude(`Working on ${input}`, 'send_acknowledgement_message')
  if (input.includes('subagent')) notify('item/completed', { threadId, turnId, item: { type: 'collabAgentToolCall', id: 'spawn2', tool: 'spawnAgent', status: 'completed', senderThreadId: threadId, receiverThreadIds: ['sub-2'], prompt: 'Look into it', model: 'fake-mini', agentsStates: { 'sub-2': { status: 'running', message: null } } } })
  if (input.includes('slow')) await released(input)
  if (turnId !== turn.id) return
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'f1', text: 'Done, I think.', phase: 'final_answer' } })
  notify('turn/completed', { threadId, turn: { ...turn, status: 'completed' } })
  turnId = null
}

// A turn Codex starts by itself, as for its commands and goals, made of the given items.
function itemsTurn(items, after = () => {}) {
  const turn = { id: `turn-${nextId++}`, items: [], status: 'inProgress', error: null }
  setTimeout(() => {
    notify('turn/started', { threadId, turn })
    for (const item of items) notify('item/completed', { threadId, turnId: turn.id, item })
    after()
    notify('turn/completed', { threadId, turn: { ...turn, status: 'completed' } })
  }, 10)
  return turn
}

let goal = null
const setGoal = (status) => {
  goal = { ...goal, status }
  notify('thread/goal/updated', { threadId, turnId: null, goal })
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && waiting.has(msg.id)) return waiting.get(msg.id)(msg.result)
  const reply = (result) => out({ jsonrpc: '2.0', id: msg.id, result })
  if (/^thread\/goal\/(set|clear)$/.test(msg.method) && msg.params.origin !== 'user') return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'goal edit without user origin' } })
  switch (msg.method) {
    case 'initialize':
      if (fs.existsSync(process.env.FAKE_AGENT_LOG + '.hang')) return
      return reply({ userAgent: 'fake-codex', codexHome: '/tmp', platformFamily: 'unix', platformOs: 'linux' })
    case 'initialized':
      return
    case 'account/read':
      return reply({ account: { type: 'chatgpt', email: 'fake@codex.test', planType: 'plus' }, requiresOpenaiAuth: true })
    case 'account/rateLimits/read': {
      const limitsFile = process.env.FAKE_AGENT_LOG + '.codex-limits'
      if (fs.existsSync(limitsFile)) {
        const limits = JSON.parse(fs.readFileSync(limitsFile, 'utf8'))
        return limits.error ? out({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: limits.error } }) : reply(limits)
      }
      const usedPercent = fs.existsSync(process.env.FAKE_AGENT_LOG + '.full') ? 100 : 20
      return reply({ rateLimits: { primary: { usedPercent, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: null } })
    }
    case 'model/list':
      return reply({ data: [{ id: 'fake-model', model: 'fake-model', displayName: 'Fake model', description: 'For tests', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], isDefault: true }], nextCursor: null })
    case 'skills/list': {
      const skill = (name, enabled) => ({ name, description: `The ${name} skill`, path: `/fake/skills/${name}/SKILL.md`, scope: 'user', enabled })
      return reply({ data: [{ cwd: msg.params.cwds[0], errors: [], skills: [skill('greet', true), skill('retired', false)] }] })
    }
    case 'thread/start':
      cwd = msg.params.cwd
      if (process.env.FAKE_CODEX_EPHEMERAL) threadId = crypto.randomUUID()
      return reply({ thread: { id: threadId }, model: msg.params.model ?? 'fake-model' })
    case 'thread/resume':
      if (process.env.FAKE_CODEX_EPHEMERAL) return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Thread not found' } })
      if (fs.existsSync(process.env.FAKE_AGENT_LOG + '.hang-resume')) return
      threadId = msg.params.threadId
      return reply({ thread: { id: threadId }, model: 'fake-model' })
    case 'thread/fork':
      threadId = `fork-of-${msg.params.threadId}`
      return reply({ thread: { id: threadId }, model: 'fake-model' })
    case 'turn/start':
      runTurn(msg.params).then(() => {}, (e) => notify('error', { error: { message: e.message }, willRetry: false, threadId, turnId }))
      return reply({ turn: { id: turnId, items: [], status: 'inProgress', error: null } })
    case 'review/start': {
      const t = msg.params.target
      return reply({ reviewThreadId: threadId, turn: itemsTurn([{ type: 'exitedReviewMode', id: 'r1', review: `Codex review of ${t.type}${t.instructions ? `: ${t.instructions}` : ''}` }]) })
    }
    case 'thread/compact/start':
      itemsTurn([{ type: 'contextCompaction', id: 'c1' }])
      return reply({})
    case 'thread/shellCommand':
      itemsTurn([{ type: 'commandExecution', id: 's1', source: 'userShell', command: `/bin/bash -lc '${msg.params.command}'`, aggregatedOutput: 'fake output\n', status: 'completed' }])
      return reply({})
    case 'thread/goal/set':
      goal = { threadId, objective: msg.params.objective, status: 'active' }
      reply({ goal })
      notify('thread/goal/updated', { threadId, turnId: null, goal })
      return itemsTurn([{ type: 'agentMessage', id: 'g1', text: 'Codex goal: halfway' }], () =>
        setTimeout(() => itemsTurn([{ type: 'agentMessage', id: 'g2', text: `Codex goal met: ${goal.objective}` }], () => setGoal('complete')), 50),
      )
    case 'thread/goal/get':
      return reply({ goal })
    case 'thread/goal/clear':
      goal = null
      reply({})
      return notify('thread/goal/cleared', { threadId })
    case 'mcpServerStatus/list':
      return reply({
        data: [
          { name: 'docs', authStatus: 'oAuth', runtimeStatus: 'connected', tools: {}, resources: [], resourceTemplates: [] },
          { name: 'tracker', authStatus: 'notLoggedIn', runtimeStatus: 'authenticationRequired', tools: {}, resources: [], resourceTemplates: [] },
        ],
        nextCursor: null,
      })
    case 'mcpServer/oauth/login':
      reply({ authorizationUrl: `https://auth.example/${msg.params.name}`, loginId: 'login-1' })
      return setTimeout(() => notify('mcpServer/oauthLogin/completed', { name: msg.params.name, threadId: msg.params.threadId, loginId: 'login-1', success: true }), 20)
    case 'turn/steer':
      if (msg.params.expectedTurnId !== turnId) return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'no active turn' } })
      added.push(msg.params.input[0].text.split('\n')[1])
      return reply({ turnId })
    case 'turn/interrupt': {
      const id = turnId
      turnId = null
      reply({})
      return notify('turn/completed', { threadId, turn: { id, items: [], status: 'interrupted', error: null } })
    }
    default:
      return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } })
  }
})
rl.on('close', () => (client ? client.close() : Promise.resolve()).then(() => process.exit(0)))
