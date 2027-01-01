import { useCallback, useEffect, useMemo, useState } from 'preact/hooks'
import { direct, transport } from './transport'
import { plural, t } from './i18n'

export class Unauthorized extends Error {}

export const go = (path: string) => (location.hash = path)

// On touch screens Return in a text box makes a new line and the Send button sends (in the composer also Cmd/Ctrl+Return).
export const returnSends = !matchMedia('(hover: none) and (pointer: coarse)').matches

// The conversation that was open when a project was left; its tab opens it again, otherwise a new one.
export const lastThreadKey = (pid: string) => `savor-last-thread:${pid}`

// The last failed calls, sent along with a bug report.
export const recentErrors: string[] = []

// A conversation fetched while Savor is not on screen stays unread, so its notice still reaches the phones.
export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  if (method === 'GET' && document.hidden) path += `${path.includes('?') ? '&' : '?'}hidden=1`
  const r = await transport.request(method, '/api' + path, body === undefined ? undefined : JSON.stringify(body))
  if (r.status >= 400) {
    recentErrors.unshift(`${method} /api${path} → ${r.status}`)
    recentErrors.length = Math.min(recentErrors.length, 5)
  }
  if (r.status === 401) throw new Unauthorized()
  let data: any = {}
  try {
    data = JSON.parse(r.body)
  } catch {}
  if (r.status >= 400) throw new Error(data.error ?? t('Request failed ({status})', { status: r.status }))
  return data
}

export async function apiBlob(path: string) {
  const r = await transport.blob('/api' + path)
  if (r.status === 401) throw new Unauthorized()
  if (r.status < 400) return r.blob
  let data: any = {}
  try {
    data = JSON.parse(await r.blob.text())
  } catch {}
  throw new Error(data.error ?? t('Request failed ({status})', { status: r.status }))
}

export type SavorEvent = { type: string; projectId?: string; threadId?: string; title?: string; body?: string; version?: string; lane?: string; draft?: Draft | null }
type Listener = (e: SavorEvent) => void
const listeners = new Set<Listener>()

export function connectEvents() {
  let version: string | undefined
  const receive = (data: string) => {
    const e = JSON.parse(data)
    // The first connect needs no refetch, every later one follows a daemon restart or a lost connection.
    // A daemon that came back updated serves a new UI, so that one loads.
    if (e.type === 'connected' && !version) return void (version = e.version)
    if (e.type === 'connected' && e.version !== version) return location.reload()
    listeners.forEach((l) => l(e))
  }
  let close = transport.stream('/api/events', receive)
  if (transport === direct) window.addEventListener('online', () => {
    close()
    close = direct.stream('/api/events', receive)
  })
}

export function useEvent(fn: Listener, deps: unknown[]) {
  useEffect(() => {
    listeners.add(fn)
    return () => void listeners.delete(fn)
  }, deps)
}

// Fetch `path` and refetch whenever a matching server event arrives.
export function useApi<T>(path: string | null, refetchOn: (e: SavorEvent) => boolean): [T | undefined, () => Promise<void>, Error | undefined] {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<Error>()
  const load = useCallback(async () => {
    if (path) await api<T>('GET', path).then((next) => {
      setData(next)
      setError(undefined)
    }, setError)
  }, [path])
  useEffect(() => {
    setData(undefined)
    setError(undefined)
    load()
  }, [load])
  const refetch = useMemo(() => coalesce(load), [load])
  useEffect(() => refetch.stop, [refetch])
  useEvent((e) => (e.type === 'connected' || refetchOn(e)) && refetch(), [refetch])
  return [data, load, error]
}

// Agents at work send several events a second, and each would fetch a whole list again: a project's
// conversations are a few hundred KB, which a phone decrypts, parses and renders per event. A refetch waits for
// the one in flight and runs once after it, through the relay at most once a second.
function coalesce(run: () => Promise<void>) {
  let running = false
  let again = false
  let stopped = false
  let last = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const go = async () => {
    timer = undefined
    if (stopped) return
    running = true
    again = false
    last = Date.now()
    await run()
    running = false
    if (again) schedule()
  }
  const schedule = () => {
    if (running) return void (again = true)
    timer ??= setTimeout(go, Math.max(0, last + (transport === direct ? 0 : 1000) - Date.now()))
  }
  return Object.assign(schedule, {
    stop: () => {
      stopped = true
      clearTimeout(timer)
    },
  })
}

export const readFileAsDataUrl = (f: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result as string)
    r.onerror = reject
    r.readAsDataURL(f)
  })

// Photos from a phone are several MB each, more than a message through the relay can carry by the
// handful, and more than an agent looks at: Claude scales images down to 1568 px, GPT to less. They
// become JPEGs of at most PHOTO_EDGE pixels, HEIC included, so 20 fit into one message. A photo the
// browser cannot decode stays as it is.
const PHOTO_EDGE = 1600
export async function attachmentFromFile(f: File): Promise<{ name: string; dataUrl: string; image: boolean }> {
  const image = f.type.startsWith('image/')
  const heic = /^image\/hei[cf]$/.test(f.type) || /\.hei[cf]$/i.test(f.name)
  if (heic || (f.type === 'image/jpeg' && f.size > 1024 * 1024)) {
    const url = URL.createObjectURL(f)
    try {
      const img = new Image()
      img.src = url
      await img.decode()
      const scale = Math.min(1, PHOTO_EDGE / Math.max(img.naturalWidth, img.naturalHeight))
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(img.naturalWidth * scale)
      canvas.height = Math.round(img.naturalHeight * scale)
      canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
      return { name: f.name.replace(/\.[^.]*$/, '') + '.jpg', dataUrl: canvas.toDataURL('image/jpeg', 0.8), image: true }
    } catch {
      // Not decodable here, e.g. HEIC outside Safari: sent as it is.
    } finally {
      URL.revokeObjectURL(url)
    }
  }
  return { name: f.name, dataUrl: await readFileAsDataUrl(f), image }
}

export interface AgentConfig { provider: string; model: string; reasoning: string; fast: boolean; ultracode: boolean; permissionMode: string }
interface Question { title: string; body: string; options: string[]; recommended?: number }
export interface ApprovalOption { id: string; label: string; kind: 'allow' | 'deny' }
interface FormField { name: string; label: string; description?: string; type: 'string' | 'number' | 'integer' | 'boolean' | 'enum'; required: boolean; format?: string; options?: { value: string; label: string }[]; default?: string | number | boolean; min?: number; max?: number }
export interface Approval { title: string; detail: string; requiresTerminal?: boolean; url?: string; fields?: FormField[]; options: ApprovalOption[]; status: 'pending' | 'resolved'; choice?: string; expired?: boolean }
export interface Message {
  id: string
  ts: string
  kind: 'user' | 'ack' | 'update' | 'conclusion' | 'error' | 'approval' | 'question'
  text?: string
  images?: string[]
  files?: string[]
  questions?: Question[]
  decisionIds?: string[]
  suggestions?: string[]
  commits?: string[]
  approval?: Approval
  modelInfo?: AgentConfig
  workTiming?: { startedAt: string; finishedAt: string }
  origin?: 'local' | 'remote'
  device?: string
  from?: { projectId: string; project: string; threadId: string; label: string }
  delivered?: boolean
  compacted?: { from: number; to: number }
  // A question to the fast lane and its answer; a question it passed on to the agent is handedOff.
  lane?: 'fast'
  handedOff?: boolean
}
// A message the agent or the fast lane is still writing, as far as it has come.
export interface Draft { kind: 'ack' | 'update' | 'conclusion'; text: string; lane?: 'fast'; modelInfo?: AgentConfig }
export interface Attachment { name: string; dataUrl: string }
interface ModeInfo { id: string; label: string; detail: string; unsafe?: boolean }
export interface ModelInfo { id: string; label: string; detail?: string; efforts?: string[]; ultracode?: boolean }
export interface ProviderInfo {
  id: string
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
export const agentFor = (provider: string, info?: ProviderInfo): AgentConfig => ({ provider, model: '', reasoning: info?.defaultEffort ?? '', fast: false, ultracode: false, permissionMode: info?.defaultMode ?? 'default' })
export interface Skill { name: string; description: string }
export interface Preset { id: string; name: string; agent: AgentConfig }
// The agents every conversation goes on with at a usage limit, from the top, the agents at a usage limit now and
// the ones that cannot run here (not installed or signed out), as pools like `limited`.
export interface Fallback { on: boolean; agents: AgentConfig[]; limited: string[]; unavailable: string[] }
// The agent a request starts on: this one, or with the fallback on and this one at its limit or unable to run,
// the first one of the fallback that can. What a usage limit belongs to, as poolOf in server/agents.ts:
// the agent, or with OpenCode its model's provider.
export const poolOf = (a: AgentConfig) => (a.provider === 'opencode' && a.model.includes('/') ? `opencode ${a.model.split('/')[0]}` : a.provider)
export const freeAgent = (agent: AgentConfig, f?: Fallback) => (f?.on && (f.limited.includes(poolOf(agent)) || f.unavailable.includes(poolOf(agent))) && f.agents.find((a) => !f.limited.includes(poolOf(a)) && !f.unavailable.includes(poolOf(a)))) || agent
export interface Thread {
  id: string
  title: string
  label: { name: string; hue: number } | null
  summary?: string | null
  createdAt: string
  updatedAt: string
  inputAt?: string
  agent: AgentConfig
  preview: string | null
  unread: boolean
  completed: boolean
  needsYou: boolean
  error: string | null
  notice?: { type: NoticeType; actor: string; at: string } | null
  resumeAt?: string | null
  ciWatch?: { sha: string } | null
  context?: { tokens: number; window: number | null } | null
  parentId?: string
  unattended?: boolean
  inbox?: boolean
  routedFrom?: { projectId: string; threadId: string }
  fork?: { provider: string; sessionId: string | null }
  agentSessions: { provider: string; sessionId: string }[]
  worktree?: { branch: string; path: string } | null
  fanout?: { id: string; base: string }
  workflow?: { id: string; name: string; trigger: Run['trigger']; due?: string; model?: string }
  busy?: boolean
  waiting?: boolean
  messageCount?: number
  waitsFor?: { reason: Reason; text: string; more?: number; since: string } | null
  startedAt?: string
  step?: string | null
}
// Why a conversation waits for the user: the first three block the agent, results only wait to be read.
export type Reason = 'approval' | 'question' | 'failed' | 'new' | 'result'
// How a conversation shows in the lists.
export type ThreadKind = 'blocked' | 'failed' | 'new' | 'seen' | 'working' | 'idle' | 'done'
const KINDS: Record<Reason, ThreadKind> = { approval: 'blocked', question: 'blocked', failed: 'failed', new: 'new', result: 'seen' }
export const kindOf = (t: Thread): ThreadKind => (t.waitsFor ? KINDS[t.waitsFor.reason] : t.busy || t.waiting ? 'working' : t.completed ? 'done' : 'idle')
export const RINGS: Record<ThreadKind, string> = { blocked: 'needs', failed: 'error', new: 'unread', seen: '', working: 'busy', idle: '', done: 'done' }
// What the latest notice about a conversation is. What waits for an answer or failed counts as that,
// whatever came later; conversations from before the types count by their state.
export type NoticeType = 'ask' | 'result' | 'run' | 'error' | 'ci' | 'message'
export const NOTICES: Record<NoticeType, { label: string; plural: string }> = {
  ask: { label: t('Question'), plural: t('Questions') },
  result: { label: t('Result'), plural: t('Results') },
  run: { label: t('Run'), plural: t('Runs') },
  error: { label: t('Error'), plural: t('Errors') },
  ci: { label: 'CI', plural: 'CI' },
  message: { label: t('Message'), plural: t('Messages') },
}
export function noticeOf(t: Thread): NoticeType | null {
  const reason = t.waitsFor?.reason
  if (reason === 'approval' || reason === 'question') return 'ask'
  if (reason === 'failed' && t.notice?.type !== 'ci') return 'error'
  return t.notice?.type ?? (reason === 'new' ? (t.workflow ? 'run' : 'result') : null)
}
export interface Worktree { branch: string; path: string; ahead: number; dirty: boolean }
interface Change { path: string; additions: number | null; deletions: number | null }
// One conversation of a fan-out, as the comparison shows it.
export interface FanoutRun { thread: Thread; worktree: Worktree | null; changes: Change[]; merged: boolean; answer: string | null; workTiming: { startedAt: string; finishedAt: string } | null }
export interface CommitFile { path: string; additions: number | null; deletions: number | null; patch: string }
export interface Commit { hash: string; subject: string; body: string; author: string; date: string; files: CommitFile[] }
export interface ImportableSession { provider: 'claude' | 'codex'; id: string; title: string; startedAt: string; messages: number; imported: boolean }
export interface Decision { id: string; groupId: string; title: string; body: string; options: string[]; recommended?: number; selected: number | null; answer: string | null; resolved: boolean }
export interface PlanStep { text: string; status: 'pending' | 'active' | 'done'; active?: string }
export interface PlanAgent { id: string; name: string; kind: 'agent' | 'command'; type?: string; doing?: string; status: 'running' | 'done' | 'failed' | 'stopped'; startedAt: string; finishedAt?: string; stoppable?: boolean }
export interface Plan { steps: PlanStep[]; agents: PlanAgent[] }
export interface ActivityEvent { id: number; type: 'thinking' | 'command' | 'edit' | 'note'; label: string; time: string; finishedAt?: string }
export interface Project {
  id: string
  name: string
  path: string
  tint: string
  agent: AgentConfig
  verbosity: 'low' | 'medium' | 'high'
  paused: boolean
  pinned: boolean
  fixed: boolean
  worktreeSetup: string
  type?: string
  counts: { working: number; blocked: number; unread: number; open: number }
}
export interface Doc { id: string; title: string; content: string; updatedAt: string; origin?: 'local' | 'remote' }
export interface Workflow { id: string; name: string; prompt: string; collection: string; cron: string | null; timezone: string; scheduleLabel: string | null; enabled: boolean; catchUp: boolean; button: boolean; onModelChange: boolean; model: string | null; agent: AgentConfig | null; next: string[]; lastRunAt: string | null; threadId: string | null; budgetUsd: number | null; monthlyBudgetUsd: number | null; nextRunAt?: string | null; lastRun?: Run | null; month?: { usd?: number; tokens?: number; unknownUsdRuns: number; unknownTokenRuns: number }; thread?: { id: string; title: string } | null }
// A run of a workflow. A skipped one has no conversation of its own: threadId is the conversation that was in its way.
export interface Run { at: string; trigger: 'scheduled' | 'manual' | 'caught' | 'early' | 'model'; due?: string; model?: string; status: 'working' | 'needs' | 'stopped' | 'budget' | 'failed' | 'finished' | 'skipped'; threadId: string; summary: string; workedMs?: number; usd?: number; tokens?: number; outcome?: 'successful' | 'partial' | 'blocked' | 'skipped' | 'waiting' | 'failed' | 'unknown'; steps?: { id: string; name: string; result?: { status: string; reason: string; evidence: string[]; followUp: string[] } }[]; modelStarted?: boolean; elapsedMs?: number; attempts?: { at: string; kind: string }[] }
export interface Proc { pid: number; name: string; cwd: string; command: string; url: string | null; log: string | null; threadId: string; startedAt: string }
export interface Usage { provider: string; name: string; windows: { label: string; percent: number; resets: string | null }[]; stale: boolean }
export interface Me { pairingId?: string; primaryRoot?: string; serverUpdate?: boolean; origin: 'local' | 'remote'; device: string | null; approver?: boolean; expiresAt?: string | null; awake: boolean; host: string; version: string; system: string; projectsDir: string; cloud?: boolean; setup: boolean }

// The computers of the desktop app: this one (`local`) and the ones paired with it, directly or through a relay.
export interface DesktopComputerList { server: boolean; current: string | null; list: { id: string; name: string; via: 'local' | 'direct' | 'relay' }[] }

// The desktop shell's bridge (desktop/preload.cjs). A browser has none. The folder dialog, the file manager and the
// context menu are only there on this computer's own page, not on the page of another computer shown in the app.
export const desktop = (
  window as {
    savorDesktop?: {
      pickFolder?(): Promise<string | null>
      appInfo?(): Promise<{ platform: string; version: string } | null>
      checkForUpdates(): Promise<string | null>
      installUpdate(version?: string): Promise<boolean | void>
      onUpdateReady(cb: (version: string) => void): void
      setContextActions?(root: string | null, cb: ((action: string, value: any) => void) | null): void
      notify?(options: { title: string; body: string; hash: string; tag: string }): void
      onOpen?(cb: (hash: string) => void): void
      showPath?(path: string): void
      computers?(): Promise<DesktopComputerList>
      openComputer?(id: string): void
      pairComputer?(link: string): Promise<boolean>
      forgetComputer?(id: string): Promise<void>
      setServer?(on: boolean): Promise<void>
      connected?(info: { host: string; daemonPk?: string }): void
      deviceName?(): Promise<string | null>
    }
  }
).savorDesktop

export const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', pi: 'Pi', fx: 'fx', agy: 'Antigravity', 'grok-build': 'Grok Build' }
export const manualOnly = (id: string) => id === 'agy' || id === 'grok-build'
export const DEFAULT_PROVIDERS = Object.entries(PROVIDER_NAMES).filter(([id]) => !manualOnly(id))

// Installed agents, their models and modes: shared by every picker and fetched again after a minute, so
// an agent installed or signed in since shows up with its models the next time a picker opens.
let agentsCache: { at: number; list: Promise<ProviderInfo[]> } | null = null
export function fetchAgents(refresh = false) {
  if (refresh || !agentsCache || Date.now() - agentsCache.at > 60_000) agentsCache = { at: Date.now(), list: api<ProviderInfo[]>('GET', refresh ? '/agents?refresh=1' : '/agents') }
  return agentsCache.list
}

// `again` fetches them again when it changes, like a picker opening.
export function useAgents(again?: unknown, manual = false) {
  const [agents, setAgents] = useState<ProviderInfo[]>()
  useEffect(() => void fetchAgents().then(setAgents, () => setAgents([])), [again])
  return manual ? agents : agents?.filter(a => !manualOnly(a.id))
}

// Claude Code describes its models as "Opus 5.5 · Best for …": the name with its version, then what it is for.
export const describeModel = (m: ModelInfo) => {
  const [, name, detail] = m.detail?.match(/^([^·]+?) · (.+)$/) ?? []
  return { name: name ?? m.label, detail: detail ?? m.detail ?? '' }
}

// The model by name, also for the default: "Opus 5.5" rather than "Default".
export const modelName = (a: AgentConfig, info?: ProviderInfo) => {
  const m = info?.models.find((m) => m.id === a.model)
  return m ? describeModel(m).name : a.model || t('Default')
}

export const effortLabel = (e: string) => t(e === 'xhigh' ? 'X-High' : cap(e))

export const agentSummary = (a: AgentConfig, info?: ProviderInfo) =>
  [modelName(a, info), a.reasoning && effortLabel(a.reasoning), a.fast && t('Fast'), a.ultracode && 'Ultracode'].filter(Boolean).join(' · ')

export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export const initial = (name: string) => (name.trim()[0] ?? '?').toLowerCase()

// Text on a project color: dark on light tints, white on the others.
function inkOn(tint: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(tint.slice(i, i + 2), 16))
  return 0.299 * r + 0.587 * g + 0.114 * b > 170 ? '#1b1c1f' : '#fff'
}
export const avatarStyle = (tint: string) => ({ background: tint, color: inkOn(tint) })

export const formatDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
// Share the formatter for one synchronous render, then pick up any system time zone change.
let clock: Intl.DateTimeFormat | undefined
export function formatTime(iso: string) {
  if (!clock) {
    clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
    queueMicrotask(() => { clock = undefined })
  }
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? date.toString() : clock.format(date)
}
// Only the time for today, the day before it otherwise.
export const formatStamp = (iso: string) => (new Date(iso).toDateString() === new Date().toDateString() ? formatTime(iso) : `${formatDay(iso)}, ${formatTime(iso)}`)
// What set a workflow run off. A run that was caught up says when it had been due, one after a model change the new model.
const dueAt = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
export const runTrigger = (r: { trigger: Run['trigger']; due?: string; model?: string }) =>
  r.trigger === 'model' ? t('New model {model}', { model: r.model ?? '' }) : r.trigger === 'caught' ? t('Caught up, was due {when}', { when: dueAt(r.due!) }) : r.trigger === 'early' ? t('Early, in place of {when}', { when: dueAt(r.due!) }) : r.trigger === 'manual' ? t('Manual') : t('Scheduled')
export function duration(ms: number) {
  const s = Math.round(ms / 1000)
  if (s < 60) return plural(s, '{n} second', '{n} seconds')
  const m = Math.round(s / 60)
  if (m < 60) return plural(m, '{n} minute', '{n} minutes')
  const h = Math.floor(m / 60)
  return `${plural(h, '{n} hour', '{n} hours')} ${m % 60} min`
}
