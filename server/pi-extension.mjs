import { Socket } from 'node:net'

export default async function savor(pi) {
  const pipe = new Socket({ fd: 3, readable: true, writable: false })
  let config = ''
  for await (const chunk of pipe.setEncoding('utf8')) config += chunk
  const { url, token, instructions } = JSON.parse(config)
  pi.registerMcpServer('savor', { url, headers: { Authorization: 'Bearer ' + token }, exposure: 'direct' })
  pi.on('before_agent_start', (event) => ({ systemPrompt: event.systemPrompt + '\n\n' + instructions }))
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName.startsWith('mcp__savor__')) return
    try {
      if (await ctx.ui.confirm(event.toolName, JSON.stringify(event.input, null, 2))) return
    } catch {}
    return { block: true, reason: 'Permission denied.' }
  })
  pi.registerCommand('savor-approvals', { handler: async () => {} })
}
