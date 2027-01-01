#!/usr/bin/env node
// Stand-in for an Agent Client Protocol agent (`opencode acp`) used by the end-to-end tests. It
// finds Savor's MCP server in OPENCODE_CONFIG_CONTENT and in the session's mcpServers.
// - "approve: <anything>" → session/request_permission with Allow once / Reject, then "ACP permission: <optionId>"
// - "reviewed: <anything>" → the same ask, but the tool call fails right after it, as when OpenCode's review plugin rejects it
// - "todo: <anything>" → a todowrite tool call with the todo list as its raw JSON input and a compaction, then "ACP todo: <input>"
// - "subagents: <anything>" → two subagents' task tool calls, one completed and one failed, then "ACP subagents: <input>"
// - "invalid: <anything>" → the model's API refuses its credential before any tool runs, like OpenCode 1.x with
//   an expired key: the error goes to the log on stderr and the process exits with 1
// - "stuck: <anything>" → on a model of the providers "fake" or "free", like OpenCode 1.x at its free limit: the error goes to the
//   log on stderr and the prompt gets no answer; on other models "ACP echo: <input> (<model>)"
// - "forget: <anything>" → acknowledges and ends the turn without a conclusion; asked for it, "ACP remembered: <input>"
// - a prompt that starts with a slash command → "ACP command: <prompt>"
// - anything else → "ACP echo: <input>"
// `--version` and `models` answer like the real CLI, so Savor lists the fake as installed.
import fs from 'node:fs'
import readline from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const args = process.argv.slice(2)
const grok = process.argv[1].endsWith('/grok')
const agy = process.argv[1].endsWith('/agy')
const fx = process.argv[1].endsWith('/fx')
if (fx && args[0] === '--help') {
  console.log('fx acp')
  process.exit(0)
}
const log = (entry) => process.env.FAKE_AGENT_LOG && fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ agent: grok ? 'grok-build' : agy ? 'agy' : fx ? 'fx' : 'opencode', ...entry }) + '\n')
if (args[0] === '--version' || args[0] === 'models') log({ probe: args[0] })
if (args[0] === '--version') {
  console.log('9.9.9')
  process.exit(0)
}
if (args[0] === 'models') {
  console.log(`fake/model\n${JSON.stringify({ name: 'Fake model', variants: { low: {}, high: {} } }, null, 2)}\nfake/other\n${JSON.stringify({ name: 'Other' }, null, 2)}`)
  process.exit(0)
}
if (args[0] === 'session') process.exit(0)
// Whether Savor's protocol came as an instructions file for OpenCode's system prompt.
const instructions = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}').instructions ?? []
log({ argv: process.argv, instructions: instructions.map((f) => fs.readFileSync(f, 'utf8').startsWith('You are running inside Savor')) })

const out = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const notify = (method, params) => out({ jsonrpc: '2.0', method, params })
let nextId = 5000
const waiting = new Map()
const agentRequest = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++
    waiting.set(id, resolve)
    out({ jsonrpc: '2.0', id, method, params })
  })

let mcp = null
let client = null
async function conclude(text, tool = 'send_conclusion_message') {
  client ??= await (async () => {
    const c = new Client({ name: 'fake-acp', version: '1' })
    await c.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: Object.fromEntries(mcp.headers.map((h) => [h.name, h.value])) } }))
    return c
  })()
  await client.callTool({ name: tool, arguments: { text, ...(tool === 'send_acknowledgement_message' && { summary: text }) } })
}

const sessionId = 'fake-acp-session'
let cancelled = false
let model = ''
const configOptions = [{ id: 'mode', currentValue: args.includes('--ask') ? 'ask' : 'full-access' }, { id: 'model', currentValue: 'default' }, { id: 'effort', currentValue: 'medium' }]

if (agy) {
  configOptions[0].currentValue = 'auto'
  configOptions[1].options = [{ value: 'gemini-4-neon', name: 'Gemini Neon' }, { group: 'other', options: [
    { value: 'fake/model', name: 'Fake model' }, { value: 'fake/unsafe', name: 'Unsafe' }, { value: 'unsupported', name: 'Unsupported' }
  ] }]
}

async function prompt(params, reply) {
  cancelled = false
  const text = params.prompt.find((p) => p.type === 'text')?.text ?? ''
  const at = text.indexOf('New input:\n')
  const input = at < 0 ? '' : text.slice(at + 'New input:\n'.length).trim()
  // What the prompt carried of Savor's protocol: the full text on a session's first prompt and after a
  // compaction, the one-line reminder on every other one.
  if (input) log({ prompt: { input, protocol: text.startsWith('You are running inside Savor'), reminder: text.includes('Savor reminder') } })
  if (agy || grok) {
    if ((agy ? configOptions[0].currentValue !== 'default' : !model) || !text.startsWith('You are running inside Savor')) process.exit(2)
    if (input === 'model drift') {
      notify('session/update', { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'unexpected' }] } })
      return
    }
    const other = new URL(mcp.url)
    other.searchParams.set('thread', 'another-thread')
    const response = await fetch(other, { headers: Object.fromEntries(mcp.headers.map(h => [h.name, h.value])) })
    if (response.status !== 401) process.exit(3)
  }
  if (input.startsWith('invalid:')) {
    process.stderr.write(`timestamp=${new Date().toISOString()} level=ERROR run=1 message="stream error" providerID=fake modelID=${model || 'fake/model'} session.id=${params.sessionId} error.error="AI_APICallError: Invalid credential"\n`)
    return process.exit(1)
  }
  notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call1', title: 'Reading files', kind: 'read', status: 'in_progress' } })
  notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call1', status: 'completed' } })
  notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call3', title: 'ls -la', kind: 'execute', rawInput: { command: 'ls -la' } } })
  notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call3', status: 'completed' } })
  if ((fx || agy || grok) && input === 'wait') {
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: grok ? 'grok-build draft' : agy ? 'agy draft' : 'fx draft' } } })
    return
  }
  let answer
  if (input.startsWith('stuck:') && /^(fake|free)\//.test(model)) {
    return void process.stderr.write(`timestamp=${new Date().toISOString()} level=ERROR run=1 message="stream error" providerID=fake modelID=${model} session.id=${params.sessionId} small=false agent=build mode=primary error.error="AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go"\n`)
  } else if (input.startsWith('stuck:')) {
    answer = `ACP echo: ${input} (${model})`
  } else if (input.startsWith('forget:') && text.includes('without send_conclusion_message')) {
    answer = `ACP remembered: ${input}`
  } else if (input.startsWith('forget:')) {
    await conclude(`Working on ${input}`, 'send_acknowledgement_message')
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done, I think.' } } })
    return reply({ stopReason: 'end_turn' })
  } else if (text.startsWith('/')) {
    answer = `ACP command: ${text}`
  } else if (!input) {
    // A side question carries no Savor envelope.
    answer = `ACP aside: ${text.slice(text.lastIndexOf('Question: ') + 'Question: '.length)}`
    notify('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } })
    return reply({ stopReason: 'end_turn' })
  } else if (input.startsWith('approve:') || input.startsWith('reviewed:')) {
    if (input.startsWith('reviewed:')) setTimeout(() => notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call2', status: 'failed' } }), 200)
    const r = await agentRequest('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'call2', title: 'Run rm -rf build', kind: 'execute', status: 'pending', rawInput: { command: 'rm -rf build' } },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        ...(fx || agy || grok ? [{ optionId: 'always', name: 'Always', kind: 'allow_always' }] : []),
        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    answer = `ACP permission: ${r.outcome.outcome === 'selected' ? r.outcome.optionId : 'cancelled'}`
  } else if (input.startsWith('shell:')) {
    // OpenCode 1.19: a shell call starts as "bash" without input, its command comes with the update that runs it,
    // and the last update carries the description as its title.
    const cmd = input.slice(6).trim()
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call6', title: 'bash', kind: 'execute', status: 'pending', rawInput: {} } })
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call6', title: cmd, kind: 'execute', status: 'in_progress', rawInput: { command: cmd } } })
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call6', title: cmd, kind: 'execute', status: 'in_progress', rawInput: { command: cmd }, content: [{ type: 'content', content: { type: 'text', text: 'output' } }] } })
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call6', title: 'Runs the command', status: 'completed' } })
    answer = `ACP ran: ${cmd}`
  } else if (input.startsWith('subagents:')) {
    // OpenCode 1.19: a subagent's task tool call starts empty, names it once it runs and ends with it; its child
    // session sends nothing over ACP.
    for (const [id, description] of [['call7', 'Count files in folder'], ['call8', 'Read a.txt content']]) {
      notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: id, title: 'task', kind: 'think', status: 'pending', locations: [], rawInput: {} } })
      notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'in_progress', kind: 'think', title: description, locations: [], rawInput: { description, prompt: description, subagent_type: 'explore' } } })
    }
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call8', status: 'completed', title: 'Read a.txt content', rawOutput: { output: '<task id="ses_child8" state="completed">hello</task>', metadata: { parentSessionId: sessionId, sessionId: 'ses_child8' } } } })
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call7', status: 'failed', title: 'Count files in folder' } })
    answer = `ACP subagents: ${input.slice(10).trim()}`
  } else if (input.startsWith('todo:')) {
    // OpenCode 1.x: the whole todo list as the raw input of a todowrite tool call, as a JSON string, and a
    // compaction that drops the protocol from the history before the turn ends.
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call5', title: 'Updating todos', kind: 'other', rawInput: JSON.stringify({ todos: [{ content: 'Read the code', status: 'completed' }, { content: 'Change it', status: 'in_progress' }, { content: 'Test it', status: 'pending' }] }) } })
    notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call5', status: 'completed' } })
    notify('session/update', { sessionId, update: { sessionUpdate: 'compaction_summary_chunk', content: { type: 'text', text: 'Earlier conversation summarized.' } } })
    answer = `ACP todo: ${input.slice(5).trim()}`
  } else {
    answer = `ACP echo: ${input}`
  }
  if (cancelled) return reply({ stopReason: 'cancelled' })
  notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } })
  notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', used: 4200, size: 100000 } })
  await conclude(answer)
  reply({ stopReason: 'end_turn' })
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && waiting.has(msg.id)) return waiting.get(msg.id)(msg.result)
  const reply = (result) => out({ jsonrpc: '2.0', id: msg.id, result })
  if (grok && msg.method === 'initialize') {
    if (args.join(' ') !== '--no-auto-update agent --no-leader stdio') process.exit(2)
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
      _meta: { grokShell: true, modelState: { availableModels: [{ modelId: 'fake-grok', name: 'Fake Grok' }, { modelId: 'fake/model' }, { modelId: 'unsupported' }] } } })
  }
  if (grok && ['session/new', 'session/load'].includes(msg.method)) {
    if (msg.params._meta.yoloMode !== false || msg.params._meta.autoMode !== false) process.exit(2)
    if (msg.method === 'session/load') log({ resumed: msg.params.sessionId })
    mcp = msg.params.mcpServers.find(s => s.type === 'http' && s.name === 'savor')
    return reply({ sessionId })
  }
  if (agy && ['session/new', 'session/load'].includes(msg.method)) {
    if (args.join(' ') !== 'acp --disable-telemetry' || msg.params.cwd !== process.cwd()) process.exit(2)
    if (fs.existsSync('signed-out')) return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } })
    if (msg.method === 'session/load') log({ resumed: msg.params.sessionId })
    mcp = msg.params.mcpServers.find(s => s.type === 'http' && s.name === 'savor')
    return reply({ sessionId, configOptions })
  }
  if (fx && ['session/new', 'session/load'].includes(msg.method)) {
    if (msg.method === 'session/new' && (msg.params.systemPrompt.mode !== 'append' || !msg.params.systemPrompt.content[0].text.includes('inside Savor'))) process.exit(2)
    if (msg.method === 'session/load') log({ resumed: msg.params.sessionId })
    mcp = msg.params.mcpServers.find((s) => s.name === 'savor')
    return reply({ sessionId, configOptions })
  }
  switch (msg.method) {
    case 'session/set_config_option': {
      const { configId, value } = msg.params
      if (value === 'fake/unsafe') configOptions[0].currentValue = 'full-access'
      if (value !== 'unsupported') configOptions.find((o) => o.id === configId).currentValue = value
      log({ configId, value })
      return reply({ configOptions })
    }
    case 'initialize':
      return reply({ protocolVersion: 1, agentInfo: { name: agy ? 'Antigravity ACP Server' : fx ? 'fx' : 'opencode' }, agentCapabilities: { loadSession: true, mcpCapabilities: { http: !agy || !fs.existsSync('no-http') }, promptCapabilities: { image: true }, sessionCapabilities: { fork: {}, systemPrompt: {} } }, authMethods: [] })
    case 'session/new':
      mcp = msg.params.mcpServers.find((s) => s.name === 'savor')
      reply({ sessionId, modes: { currentModeId: 'build', availableModes: [{ id: 'build', name: 'Build' }, { id: 'plan', name: 'Plan' }] } })
      return notify('session/update', { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'review changes' }] } })
    case 'session/fork':
      log({ fork: msg.params.sessionId })
      mcp = msg.params.mcpServers.find((s) => s.name === 'savor')
      return reply({ sessionId: `fork-of-${msg.params.sessionId}`, modes: { currentModeId: 'build', availableModes: [{ id: 'build', name: 'Build' }, { id: 'plan', name: 'Plan' }] } })
    case 'session/load':
      mcp = msg.params.mcpServers.find((s) => s.name === 'savor')
      return reply({ modes: { currentModeId: 'build', availableModes: [{ id: 'build', name: 'Build' }, { id: 'plan', name: 'Plan' }] } })
    case 'session/set_mode':
    case 'session/set_model':
      if (grok && msg.params.modelId === 'unsupported') return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error', data: 'Model unavailable' } })
      if (msg.method === 'session/set_model') model = msg.params.modelId
      log({ [msg.method]: msg.params.modeId ?? msg.params.modelId })
      return reply({})
    case 'session/prompt':
      return void prompt({ ...msg.params, id: msg.id }, reply)
    case 'session/cancel':
      cancelled = true
      return
    default:
      return out({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } })
  }
})
rl.on('close', () => (client ? client.close() : Promise.resolve()).then(() => process.exit(0)))
