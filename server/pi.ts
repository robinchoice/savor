import { spawn, type ChildProcess } from 'node:child_process'
import { imageBlock } from './acp.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BIN, command, mcpUrl } from './config.js'
import { START_MS } from './jsonrpc.js'
import { probeOptional } from './providers.js'
import { configKey, rememberSession, sessionIdOf, STOPPED, summarize, systemPrompt, type Host, type Session, type TurnInput } from './session.js'
import * as store from './store.js'

const extension = fileURLToPath(new URL('./pi-extension.mjs', import.meta.url))

export class PiSession implements Session {
  readonly config: string
  private child?: ChildProcess
  private ready: Promise<void>
  private stopped = false
  private active = false
  private confirming = 0
  private text = ''
  private error = ''
  private id = 0
  private pending?: { resolve(data: any): void; reject(e: Error): void }

  constructor(private host: Host, private thread: store.Thread) {
    this.config = configKey(thread.agent)
    this.ready = this.init()
  }

  private async init() {
    const { p, tid, cwd } = this.host
    const a = this.thread.agent
    if (a.permissionMode !== 'ask' || !(await probeOptional('pi')).installed) throw new Error('Pi requires RPC, MCP and Savor approvals.')
    if (this.stopped) return
    const sid = sessionIdOf(this.thread, 'pi')
    if (sid && !/^\w[\w-]*$/.test(sid)) throw new Error('Invalid Pi session ID.')
    const args = ['--mode', 'rpc', '--offline', '--no-approve', '--no-extensions', '-e', 'builtin:mcp', '-e', extension,
      '--no-skills', '--no-prompt-templates', '--tools', 'read,edit,write,bash,mcp__savor__*',
      '--session-dir', path.join(store.HOME, 'pi', tid), ...(sid ? ['--session', sid] : [])]
    if (a.model) {
      if (!/^[\w.][\w.-]*\/[\w.][\w./:-]*$/.test(a.model)) throw new Error('Use provider/model for Pi.')
      args.push('--model', a.model)
    }
    if (a.reasoning && !['low', 'medium', 'high'].includes(a.reasoning)) throw new Error('Unsupported Pi effort.')
    if (a.reasoning) args.push('--thinking', a.reasoning)
    const child = spawn(...command(BIN.pi, args), { cwd, stdio: ['pipe', 'pipe', 'ignore', 'pipe'] })
    this.child = child
    child.on('error', (e) => this.fail(e.message))
    child.on('close', (code) => {
      this.pending?.reject(new Error(STOPPED))
      this.host.closed(this.stopped ? STOPPED : `Pi exited with ${code}.`)
    })
    child.stdin!.on('error', () => {})
    const pipe = child.stdio[3] as NodeJS.WritableStream
    pipe.on('error', () => {})
    pipe.end(JSON.stringify({ url: mcpUrl(p.id, tid), token: store.state().mcpToken, instructions: systemPrompt(p, this.thread) }))
    let buffer = ''
    child.stdout!.setEncoding('utf8').on('data', (data) => {
      const lines = (buffer + data).split('\n')
      buffer = lines.pop()!
      for (const line of lines) {
        try {
          this.event(JSON.parse(line))
        } catch {
          this.fail('Invalid Pi RPC event.')
          return
        }
      }
    })
    const { commands } = await this.request('get_commands')
    if (!commands.some((c: any) => c.name === 'savor-approvals' && c.source === 'extension' && c.sourceInfo?.path === extension))
      throw new Error('Pi did not load Savor approvals.')
    const state = await this.request('get_state')
    if (!state.sessionId || (sid && sid !== state.sessionId)) throw new Error('Pi could not resume this session.')
    if (!state.model) throw new Error('Choose a model in Pi first.')
    const model = state.model.provider + '/' + state.model.id
    if ((a.model && a.model !== model) || (a.reasoning && a.reasoning !== state.thinkingLevel)) throw new Error('Pi did not accept the requested model or effort.')
    this.host.model(model)
    rememberSession(p, tid, 'pi', state.sessionId)
  }

  private write(record: object) {
    if (this.child?.stdin?.writable) this.child.stdin.write(JSON.stringify(record) + '\n')
  }

  private request(type: string, fields = {}) {
    const timer = setTimeout(() => this.pending?.reject(new Error(`Pi did not answer ${type} in time.`)), START_MS)
    return new Promise<any>((resolve, reject) => {
      this.pending = { resolve, reject }
      this.write({ type, id: String(++this.id), ...fields })
    }).finally(() => {
      clearTimeout(timer)
      this.pending = undefined
    })
  }

  start({ context, input, images }: TurnInput) {
    this.ready.then(async () => {
      if (this.stopped) return
      this.active = true
      this.text = this.error = ''
      const result = await this.request('prompt', { message: context + input, images: images.map(imageBlock) })
      if (result?.disposition !== 'started') this.fail('Pi did not start the prompt.')
    }).catch((e) => this.fail(e.message))
  }

  private event(e: any) {
    if (this.stopped) return
    if (e.type === 'response') {
      if (e.id === String(this.id)) e.success ? this.pending?.resolve(e.data) : this.pending?.reject(new Error(e.error))
      return
    }
    if (e.type === 'extension_ui_request') {
      const answer = (confirmed: boolean) => this.write({ type: 'extension_ui_response', id: e.id, confirmed })
      if (this.active && e.method === 'confirm') {
        this.confirming++
        void this.host.approve({ title: e.title, detail: e.message, requiresTerminal: true, options: [
          { id: 'allow', label: 'Allow once', kind: 'allow' }, { id: 'deny', label: 'Deny', kind: 'deny' },
        ] }).then((choice) => answer(!this.stopped && choice === 'allow'), () => answer(false)).finally(() => this.confirming--)
      } else if (['confirm', 'input', 'select', 'editor'].includes(e.method)) this.write({ type: 'extension_ui_response', id: e.id, cancelled: true })
      return
    }
    if (!this.active) return
    if (e.type === 'message_start' && e.message.role === 'assistant') this.text = this.error = ''
    if (e.type === 'message_update' && e.assistantMessageEvent.type === 'text_delta') {
      this.text += e.assistantMessageEvent.delta
      this.host.draft({ kind: 'conclusion', text: this.text, final: true })
    }
    if (e.type === 'message_end' && e.message.role === 'assistant') {
      this.text = e.message.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('')
      if (e.message.stopReason === 'error') this.error = e.message.errorMessage || 'Pi failed.'
    }
    if (e.type === 'tool_execution_start') this.host.activity.start(e.toolCallId, e.toolName === 'bash' ? 'command' : ['edit', 'write'].includes(e.toolName) ? 'edit' : 'note', e.args?.command ?? e.toolName + ' ' + summarize(e.args))
    if (e.type === 'tool_execution_end') this.host.activity.finish(e.toolCallId)
    if (e.type === 'agent_settled') {
      this.active = false
      this.host.ended(e.aborted ? { error: STOPPED } : this.error ? { error: this.error } : { text: this.text })
    }
  }

  private fail(error: string) {
    if (this.stopped) return
    this.host.closed(error)
    if (this.child) this.kill()
  }

  interrupt() {
    if (this.active && !this.confirming) this.write({ type: 'abort' })
    else this.kill()
  }

  end() {
    this.stopped = true
    if (!this.child) return this.host.closed(STOPPED)
    this.child.stdin?.end()
    setTimeout(() => this.child?.kill('SIGKILL'), 1500).unref()
  }

  kill() {
    this.end()
    this.child?.kill('SIGTERM')
  }
}
