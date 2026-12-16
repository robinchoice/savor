#!/usr/bin/env node
import fs from 'node:fs'
import readline from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('--version')) {
  console.log('Pi 1.0.0 --mode rpc --no-extensions --no-approve --no-mcp')
  process.exit(0)
}
if (!['--no-approve', '--no-extensions', '--offline', 'builtin:mcp'].every((f) => args.includes(f))) process.exit(1)
const extension = args[args.lastIndexOf('-e') + 1]
const handlers = {}
let mcp, command
await (await import(extension)).default({
  registerMcpServer: (name, server) => { if (name === 'savor') mcp = server },
  on: (name, handler) => { handlers[name] = handler },
  registerCommand: (name) => { command = name },
})
if (!handlers.before_agent_start({ systemPrompt: '' }).systemPrompt.includes('inside Savor')) process.exit(2)
const output = (m) => process.stdout.write(JSON.stringify(m) + '\n')
const [provider, id] = args[args.indexOf('--model') + 1].split('/')
const model = { provider, id }
const thinkingLevel = args[args.indexOf('--thinking') + 1]
let approve
const client = new Client({ name: 'fake-pi', version: '1' })
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', async (line) => {
  const m = JSON.parse(line)
  const reply = (data) => output({ type: 'response', command: m.type, id: m.id, success: true, data })
  switch (m.type) {
    case 'get_commands': return reply({ commands: id === 'unsafe' ? [] : [{ name: command, source: 'extension', sourceInfo: { path: extension } }] })
    case 'get_state':
      fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ agent: 'pi', model, thinkingLevel, resumed: args.includes('--session') && args[args.indexOf('--session') + 1] }) + '\n')
      return reply({ sessionId: 'fake-pi', model, thinkingLevel })
    case 'extension_ui_response': return approve(m.confirmed)
    case 'abort': return output({ type: 'agent_settled', aborted: true })
    case 'prompt': {
      reply({ disposition: 'started' })
      const input = m.message.split('New input:\n').at(-1)
      output({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Pi draft' } })
      if (input === 'wait') return
      const confirm = (title, message) => new Promise((resolve) => {
        approve = resolve
        output({ type: 'extension_ui_request', method: 'confirm', id: 'approve', title, message })
      })
      const denied = await handlers.tool_call({ toolName: 'bash', input: { command: 'pwd' } }, { ui: { confirm } })
      if (await handlers.tool_call({ toolName: 'mcp__savor__send_conclusion_message' }, {})) process.exit(3)
      if (!client.transport) await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: mcp.headers } }))
      const text = denied?.block ? 'Pi denied' : 'Pi allowed'
      await client.callTool({ name: 'send_conclusion_message', arguments: { text } })
      output({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'fallback' }] } })
      output({ type: 'agent_settled', aborted: false })
    }
  }
})
