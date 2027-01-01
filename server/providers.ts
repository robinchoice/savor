// What each agent can do (models, effort levels, permission modes) and whether it is installed and signed in.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { manualOnly, upgradeAgent, type AgentConfig, type Provider } from './store.js'
import { BIN, command } from './config.js'
import { codexSkills, codexUsage, probeCodex } from './codex.js'
import { claudeUsage, probeClaude } from './claude.js'
import { acpSkills } from './acp.js'

interface ModeInfo { id: string; label: string; detail: string; unsafe?: boolean }
export interface ModelInfo { id: string; label: string; detail?: string; efforts?: string[]; ultracode?: boolean }
export interface SkillInfo { name: string; description: string }
export interface ProviderInfo {
  id: Provider
  name: string
  installed: boolean
  version: string | null
  signedIn: boolean | null
  account: string | null
  models: ModelInfo[]
  efforts: string[]
  defaultEffort: string
  modes: ModeInfo[]
  defaultMode: string
  fast: boolean
  ultracode: boolean
  signIn: string
}

type Static = Omit<ProviderInfo, 'installed' | 'version' | 'signedIn' | 'account'>

export const STATIC: Record<Provider, Static> = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    models: [
      { id: '', label: 'Default' },
      { id: 'opus', label: 'Opus' },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'haiku', label: 'Haiku' },
    ],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'high',
    modes: [
      { id: 'acceptEdits', label: 'Accept edits', detail: 'File edits run without asking. Commands and other actions ask first.' },
      { id: 'auto', label: 'Auto', detail: 'Claude reviews actions itself. Availability depends on your model and account.' },
      { id: 'manual', label: 'Ask for everything', detail: 'Ask before file edits and commands that are not already allowed.' },
      { id: 'plan', label: 'Plan', detail: 'Explore and propose a plan before changing your source files.' },
      { id: 'dontAsk', label: "Don't ask", detail: 'Run only pre-approved tools. Deny anything that would need permission.' },
      { id: 'bypassPermissions', label: 'Bypass permissions', detail: 'Skip permission checks. Use only in an isolated environment you trust.', unsafe: true },
    ],
    defaultMode: 'auto',
    fast: true,
    ultracode: true,
    signIn: 'claude auth login',
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    models: [],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
    modes: [
      { id: 'read-only', label: 'Read-only', detail: 'Explore files without changing them. Ask before actions outside the read-only sandbox.' },
      { id: 'default', label: 'Ask for approval', detail: 'Work within the project. Ask before network access or actions outside the workspace.' },
      { id: 'auto-review', label: 'Approve for me', detail: 'Work within the project. Codex reviews requests for additional access itself.' },
      { id: 'full-access', label: 'Full access', detail: 'Run commands and edit files anywhere, with network access and no approval prompts.', unsafe: true },
    ],
    defaultMode: 'auto-review',
    fast: false,
    ultracode: false,
    signIn: 'codex login',
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    models: [],
    efforts: [],
    defaultEffort: '',
    modes: [
      { id: 'build', label: 'Build', detail: 'Make changes in the project. Ask before files outside it.' },
      { id: 'auto', label: 'Auto', detail: 'Make changes in the project. A model reviews risky commands and files outside the project instead of you.' },
      { id: 'plan', label: 'Plan', detail: 'Explore and plan using OpenCode’s plan mode.' },
      { id: 'full-access', label: 'Full access', detail: 'Run every action without asking, commands included. Use only in an isolated environment you trust.', unsafe: true },
    ],
    defaultMode: 'auto',
    fast: false,
    ultracode: false,
    signIn: 'opencode auth login',
  },
  pi: {
    id: 'pi', name: 'Pi', models: [], efforts: ['low', 'medium', 'high'], defaultEffort: '',
    modes: [{ id: 'ask', label: 'Ask for approval', detail: 'Ask before each local tool call.' }],
    defaultMode: 'ask', fast: false, ultracode: false, signIn: 'pi /login',
  },
  fx: {
    id: 'fx', name: 'fx', models: [], efforts: ['low', 'medium', 'high'], defaultEffort: '',
    modes: [{ id: 'ask', label: 'Ask for approval', detail: 'Ask before actions that fx has not already authorized.' }],
    defaultMode: 'ask', fast: false, ultracode: false, signIn: 'fx login',
  },
  'grok-build': {
    id: 'grok-build', name: 'Grok Build', models: [], efforts: [], defaultEffort: '',
    modes: [{ id: 'default', label: 'Ask for approval', detail: 'Ask before edits and commands unless CLI rules already allow or deny them.' }],
    defaultMode: 'default', fast: false, ultracode: false, signIn: 'grok login',
  },
  agy: {
    id: 'agy', name: 'Antigravity', models: [], efforts: [], defaultEffort: '',
    modes: [{ id: 'default', label: 'Ask for approval', detail: 'Ask before edits and commands unless CLI rules already allow or deny them.' }],
    defaultMode: 'default', fast: false, ultracode: false, signIn: 'agy acp --login',
  },
}

export const isUnsafe = (provider: string, mode: string) => !!STATIC[provider as Provider]?.modes.find((m) => m.id === mode)?.unsafe

// Applies a partial change to agent settings. A switch to another provider starts from that
// provider's defaults for whatever the change leaves out, since modes and efforts differ per provider.
export function mergeAgent(current: AgentConfig, patch: Partial<AgentConfig>, manual = false): AgentConfig {
  const next = { ...current, ...patch }
  const info = STATIC[next.provider]
  if (!info) throw new Error(`Unknown agent ${next.provider}.`)
  if (patch.provider && patch.provider !== current.provider) {
    if (patch.permissionMode === undefined) next.permissionMode = info.defaultMode
    if (patch.reasoning === undefined) next.reasoning = info.defaultEffort
    if (patch.model === undefined) next.model = ''
    if (patch.fast === undefined) next.fast = false
    if (patch.ultracode === undefined) next.ultracode = false
  }
  if (!info.modes.some((m) => m.id === next.permissionMode)) throw new Error(`${info.name} has no permission mode ${next.permissionMode}.`)
  if (manualOnly(next.provider)) {
    if (!manual) throw new Error(`Choose ${info.name} manually in a conversation.`)
    if (typeof next.model !== 'string' || !next.model.trim() || next.reasoning || next.fast || next.ultracode)
      throw new Error(`Select an available ${info.name} model.`)
  }
  return upgradeAgent(next)
}

// mergeAgent for settings that hold without anyone at the computer, like an agent's own change or a workflow's agent: no mode that skips approvals.
export function safeAgent(current: AgentConfig, patch: Partial<AgentConfig>): AgentConfig {
  const next = mergeAgent(current, patch)
  if (isUnsafe(next.provider, next.permissionMode)) throw new Error(`${STATIC[next.provider].name}'s mode ${next.permissionMode} skips approvals and cannot be set here.`)
  return next
}

function run(bin: string, args: string[], timeout = 10_000) {
  return new Promise<{ ok: boolean; missing: boolean; out: string }>((resolve) => {
    execFile(...command(bin, args), { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const missing = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT'
      resolve({ ok: !err, missing, out: `${stdout}${stderr}`.trim() })
    })
  })
}

const version = (out: string) => out.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] ?? null

type Probe = Pick<ProviderInfo, 'installed' | 'version' | 'signedIn' | 'account'> & { models?: ModelInfo[] }

export async function probeOptional(id: 'pi' | 'fx'): Promise<Probe> {
  const help = await run(BIN[id], id === 'pi' ? ['--offline', '--no-approve', '--no-extensions', '--help'] : ['--help'])
  const installed = help.ok && (id === 'pi' ? ['--mode', 'rpc', '--no-approve', '--no-extensions', '--no-mcp'].every((flag) => help.out.includes(flag)) : /\bacp\b/i.test(help.out))
  const v = installed ? await run(BIN[id], ['--version']) : null
  return { installed, version: v && version(v.out), signedIn: null, account: null }
}

const probes: Record<Provider, () => Promise<Probe>> = {
  pi: () => probeOptional('pi'),
  fx: () => probeOptional('fx'),
  'grok-build': async () => ({ installed: !!stamp(BIN['grok-build']), version: null, signedIn: null, account: null }),
  // Starting agy can load hooks. Only open a session when the user selects it.
  agy: async () => ({ installed: !!stamp(BIN.agy), version: null, signedIn: null, account: null }),
  async claude() {
    const v = await run(BIN.claude, ['--version'])
    if (v.missing) return { installed: false, version: null, signedIn: null, account: null }
    const [status, { models }] = await Promise.all([run(BIN.claude, ['auth', 'status']), probeClaude()])
    let auth: any = null
    try {
      auth = JSON.parse(status.out.slice(status.out.indexOf('{')))
    } catch {}
    return { installed: true, version: version(v.out), signedIn: auth ? !!auth.loggedIn : false, account: auth?.email ?? null, models }
  },
  async codex() {
    const v = await run(BIN.codex, ['--version'])
    if (v.missing) return { installed: false, version: null, signedIn: null, account: null }
    const probe = await probeCodex().catch(() => null)
    return { installed: true, version: version(v.out), signedIn: probe ? probe.signedIn : false, account: probe?.account ?? null, models: probe?.models ?? [] }
  },
  async opencode() {
    const v = await run(BIN.opencode, ['--version'])
    if (v.missing) return { installed: false, version: null, signedIn: null, account: null }
    // Each model's id on a line of its own, then its details as JSON; the variants are its effort levels.
    const out = await run(BIN.opencode, ['models', '--verbose'], 30_000)
    const parts = out.ok ? out.out.split(/^([\w.-]+\/\S+)$/m) : []
    const models: ModelInfo[] = []
    for (let i = 1; i < parts.length; i += 2) {
      let info: any = {}
      try {
        info = JSON.parse(parts[i + 1])
      } catch {}
      models.push({ id: parts[i], label: info.name ? `${info.name} · ${parts[i].split('/')[0]}` : parts[i], efforts: Object.keys(info.variants ?? {}) })
    }
    return { installed: true, version: version(v.out), signedIn: models.length > 0, account: null, models }
  },
}

const CACHE_MS = 5 * 60_000
let cache: { at: number; list: Promise<ProviderInfo[]> } | null = null
// The agents as last probed, for decisions that can't wait for a probe; null before the first one.
let known: ProviderInfo[] | null = null

// OpenCode leaves a 4 MB library in the temp folder each time it starts (anomalyco/opencode#21427), so
// its probe runs once per daemon start and again only when its binary or its sign-ins change (opencode
// auth login adds the models of Go, Zen or a provider). A missing agent is likewise probed again only
// once its binary turns up.
const ONCE: Partial<Record<Provider, true>> = { opencode: true }
const probed = new Map<Provider, { stamp: string; probe: Promise<Probe>; missing: boolean }>()

// The binary's path and modification time, found on PATH like the shell would; empty if it is missing.
function stamp(bin: string) {
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd'] : ['']
  const dirs = path.basename(bin) === bin ? (process.env.PATH ?? '').split(path.delimiter).filter(Boolean) : ['']
  for (const file of dirs.flatMap((dir) => exts.map((ext) => path.join(dir, bin + ext)))) {
    try {
      return `${file} ${fs.statSync(file).mtimeMs}`
    } catch {}
  }
  return ''
}

const OPENCODE_AUTH = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'auth.json')
const mtime = (file: string) => {
  try {
    return fs.statSync(file).mtimeMs
  } catch {
    return 0
  }
}

function runProbe(id: Provider) {
  const now = stamp(BIN[id]) + (id === 'opencode' ? ` ${mtime(OPENCODE_AUTH)}` : '')
  const hit = probed.get(id)
  if (hit?.stamp === now && (ONCE[id] || hit.missing)) return hit.probe
  const p = probes[id]()
  const entry = { stamp: now, probe: p, missing: false }
  probed.set(id, entry)
  void p.then((r) => (entry.missing = !r.installed), () => {})
  return p
}

export function listAgents(refresh = false): Promise<ProviderInfo[]> {
  if (!refresh && cache && Date.now() - cache.at < CACHE_MS) return cache.list
  const list = Promise.all(
    (Object.keys(STATIC) as Provider[]).map(async (id) => {
      const probe = await runProbe(id).catch((): Probe => ({ installed: false, version: null, signedIn: null, account: null }))
      const { models, ...rest } = probe
      return { ...STATIC[id], ...rest, models: models?.length ? models : STATIC[id].models }
    }),
  )
  cache = { at: Date.now(), list }
  void list.then((l) => (known = l))
  return list
}
export const knownAgents = () => known

// The skills an agent offers in a folder, as the agent itself reports them: its own, the user's, the
// project's and those of its plugins.
const skillProbes: Record<string, (cwd: string) => Promise<SkillInfo[]>> = {
  claude: (cwd) => probeClaude(cwd).then((r) => r.skills),
  codex: (cwd) => codexSkills(cwd).catch(() => []),
  opencode: (cwd) => acpSkills(cwd).catch(() => []),
}
const skillCache = new Map<string, { at: number; list: Promise<SkillInfo[]> }>()

// Savor answers /btw itself, for every agent.
const BTW: SkillInfo = { name: 'btw', description: 'Ask a side question, also while the agent works; the answer stays out of the conversation' }

export async function listSkills(provider: string, cwd: string): Promise<SkillInfo[]> {
  const probe = skillProbes[provider]
  if (!probe || !(await listAgents()).find((a) => a.id === provider)?.installed) return []
  const key = `${provider} ${cwd}`
  const hit = skillCache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.list
  const list = probe(cwd).then((l) => [...l, BTW])
  skillCache.set(key, { at: Date.now(), list })
  return list
}

// How much of each subscription limit is used, as the agents report it: Claude Code's /usage, Codex's
// rate limits and OpenCode Go’s usage endpoint.
interface UsageWindow { label: string; percent: number; resets: string | null; resetsAt?: number | null; limitId?: string | null }
export interface Usage { provider: Provider; name: string; windows: UsageWindow[] }

// The agents are asked every minute while one of them works, which is what uses the limits up, and every five
// minutes otherwise: each time starts their CLIs.
const USAGE_MS = 60_000
const USAGE_IDLE_MS = 5 * 60_000
// The last known usage is served right away; asking the agents takes several seconds. Values older
// than two refresh intervals are marked stale while the new ones are being asked for.
let usage: (Usage & { stale: boolean })[] = []
let usageAt = 0
let usageDone = 0
let usageRefresh: Promise<(Usage & { stale: boolean })[]> | null = null

const windowLabel = (mins: number) => (mins === 10080 ? 'Weekly' : mins % 1440 === 0 ? `${mins / 1440} days` : mins % 60 === 0 ? `${mins / 60} hours` : `${mins} minutes`)
const resetTime = (s: number) => new Date(s * 1000).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).replace(/\u202f?\s?([AP]M)$/, (_, m) => m.toLowerCase())

let claudeLimits: Awaited<ReturnType<typeof claudeUsage>> = []
let claudeAskedAt = -Infinity
let claudeRefresh: Promise<void> | null = null

async function readClaudeUsage() {
  if (!claudeRefresh && Date.now() - claudeAskedAt >= USAGE_MS) {
    claudeAskedAt = Date.now()
    // A probe without an answer reports nothing, so listUsage keeps the last values and marks them stale.
    claudeRefresh = claudeUsage().then((limits) => { claudeLimits = limits }).finally(() => { claudeRefresh = null })
  }
  if (claudeRefresh) await claudeRefresh
  return claudeLimits
}

const usageProbes: Partial<Record<Provider, (agent: ProviderInfo) => Promise<UsageWindow[] | null>>> = {
  // A window whose reset has passed starts over.
  async claude() {
    const limits = await readClaudeUsage()
    return limits.map((l) => {
      const resets = Date.parse(l.resets_at ?? '')
      return {
        label: l.group === 'session' ? '5 hours' : l.model ? `Weekly · ${l.model}` : 'Weekly',
        percent: resets < Date.now() ? 0 : l.percent,
        resets: resets ? resetTime(resets / 1000) : null,
      }
    })
  },
  async codex() {
    const limits = await codexUsage()
    return limits.flatMap((l) => [l.primary, l.secondary]
      .filter((w) => w !== null)
      .map((w) => ({
        label: `${windowLabel(w.windowDurationMins)}${l.limitId && l.limitId !== 'codex' ? ` · ${l.limitName || l.limitId}` : ''}`,
        percent: w.usedPercent,
        resets: w.resetsAt ? resetTime(w.resetsAt) : null,
        resetsAt: w.resetsAt ? w.resetsAt * 1000 : null,
        limitId: l.limitId,
      })))
  },
  async opencode(agent) {
    if (!agent.models.some((m) => m.id.startsWith('opencode-go/'))) return null
    const auth = JSON.parse(await fs.promises.readFile(OPENCODE_AUTH, 'utf8').catch(() => '{}'))['opencode-go']
    if (auth?.type !== 'api' || !auth.key) return null
    const response = await fetch('https://opencode.ai/inference/go/v1/usage', {
      headers: { Authorization: `Bearer ${auth.key}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    if (response.status === 401 || response.status === 403) return null
    if (!response.ok) return []
    const { usage } = await response.json()
    return [['rolling', '5 hours'], ['weekly', 'Weekly'], ['monthly', 'Monthly']].map(([id, label]) => {
      const { percent, resetsAt } = usage[id]
      const reset = Date.parse(resetsAt)
      if (!Number.isInteger(percent) || percent < 0 || percent > 100 || !Number.isFinite(reset)) throw new Error('Invalid OpenCode Go usage')
      return { label, percent, resets: resetTime(reset / 1000), limitId: 'opencode-go' }
    })
  },
}

export const knownUsage = () => usage

// `fresh` waits for values asked for within the last minute; `working` says that an agent works right now.
export function listUsage(fresh = false, working = false): Promise<(Usage & { stale: boolean })[]> {
  const every = fresh || working ? USAGE_MS : USAGE_IDLE_MS
  if (!usageRefresh && Date.now() - usageAt >= every) {
    usageAt = Date.now()
    usageRefresh = listAgents()
      .then(async (agents) =>
        (
          await Promise.all(
            agents
              .filter((a) => a.installed && a.signedIn && usageProbes[a.id])
              .map(async (a) => {
                const windows = await usageProbes[a.id]!(a).catch(() => [])
                const name = a.id === 'opencode' ? 'OpenCode Go' : a.name
                // A failed probe keeps the last values. A missing subscription (null) clears them.
                const stale = windows?.length === 0
                const shown = stale ? usage.find((u) => u.provider === a.id)?.windows : windows
                return { provider: a.id, name, windows: shown ?? [], stale }
              }),
          )
        ).filter((u) => u.windows.length),
      )
      .then((list) => (usage = list), () => usage)
      .finally(() => ((usageRefresh = null), (usageDone = Date.now())))
  }
  if ((fresh || !usage.length) && usageRefresh) return usageRefresh
  const stale = !!usageRefresh && Date.now() - usageDone > 2 * every
  return Promise.resolve(usage.map((u) => ({ ...u, stale: u.stale || stale })))
}
