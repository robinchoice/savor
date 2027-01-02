import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export const HOME = process.env.SAVOR_HOME ?? path.join(os.homedir(), '.savor')

export type Provider = 'claude' | 'codex' | 'opencode' | 'pi' | 'fx' | 'agy' | 'grok-build'
export const manualOnly = (id: string) => id === 'agy' || id === 'grok-build'
// The old Antigravity adapter's sessions and permissions are unrelated to agy acp.
const RETIRED_PROVIDERS = ['gemini', 'grok', 'antigravity']
export interface AgentConfig { provider: Provider; model: string; reasoning: string; fast: boolean; ultracode: boolean; permissionMode: string }
export interface Project {
  id: string
  name: string
  path: string
  tint: string
  agent: AgentConfig
  verbosity: 'low' | 'medium' | 'high'
  paused: boolean
  // Pinned projects are tabs; the others are reached through the Projects menu.
  pinned: boolean
  // Fixed tabs keep the place they were given, left of the others, which follow by name.
  fixed: boolean
  // A shell command that runs in each new worktree before its first turn, e.g. `npm install`.
  worktreeSetup: string
  // The project type from templates/ (academic-writing, kontor); none for code.
  type?: string
  // The model the project's default agent last ran on, as the agent named it.
  model?: string
}
export interface Question { title: string; body: string; options: string[]; recommended?: number }
export type Origin = 'local' | 'remote'
// Where a backlog item or document came from: the origin of the input that wrote it, and the conversation whose agent did.
// Old ones have none and count as local, like old messages.
export interface Provenance { origin: Origin; from?: { projectId: string; threadId: string } }
export interface ApprovalOption { id: string; label: string; kind: 'allow' | 'deny' }
// A field of a form an MCP server asks the user to fill in. `min` and `max` bound a number, or the length of a string.
export interface FormField { name: string; label: string; description?: string; type: 'string' | 'number' | 'integer' | 'boolean' | 'enum'; required: boolean; format?: string; options?: { value: string; label: string }[]; default?: string | number | boolean; min?: number; max?: number }
// `url` is a page an MCP server asks the user to open, e.g. to sign in; `fields` a form it asks them to fill in.
interface Approval { title: string; detail: string; requiresTerminal?: boolean; url?: string; fields?: FormField[]; options: ApprovalOption[]; status: 'pending' | 'resolved'; choice?: string; expired?: boolean }
export interface Message {
  background?: boolean
  id: string
  ts: string
  // 'question' carries an agent's own clarifying questions (decisions) outside a conclusion.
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
  origin?: Origin
  device?: string
  // A message another conversation's agent sent with send_to_conversation; the label is kept as it was then.
  from?: { projectId: string; project: string; threadId: string; label: string }
  // Input that an agent message set off, directly or through conversations started from it: its turn sends no agent messages.
  chained?: boolean
  // User messages typed while the agent works wait here until the turn ends (or "Send now").
  delivered?: boolean
  // The idempotency key of an update, so that a retry is still recognized after a restart.
  key?: string
  // Savor compacted the agent's context after this message while the conversation was idle: tokens before and after.
  compacted?: { from: number; to: number }
  // A question to the fast lane and its answer, which the agent doesn't see as a request of its own (fastlane.ts).
  lane?: Lane
  fastQuestion?: string
  // A question the fast lane passed on to the agent.
  handedOff?: boolean
}
export type Lane = 'fast'
// What a notice about a conversation is: a question or approval, a result, a workflow run, an error,
// failed CI or a message from another project.
export type NoticeType = 'ask' | 'result' | 'run' | 'error' | 'ci' | 'message'
export interface Thread {
  id: string
  title: string
  label: { name: string; hue: number } | null
  // What the user's latest input asks for, in one sentence by the agent. The list shows it instead of the title.
  summary?: string | null
  createdAt: string
  updatedAt: string
  // When the latest input arrived. The list is ordered by it, so opening or finishing a conversation doesn't move it.
  inputAt?: string
  agent: AgentConfig
  agentSessions: { provider: Provider; sessionId: string }[]
  preview: string | null
  unread: boolean
  completed: boolean
  needsYou: boolean
  error: string | null
  // The latest notice about the conversation: what kind it is, who raised it and when. The inbox filters by it.
  notice?: { type: NoticeType; actor: string; at: string } | null
  // When the agent got the input it still owes work on. It is on disk so that a turn cut off by a
  // restart is found again.
  workingSince?: string | null
  // How often restarts of the daemon cut off the turn on this input; Savor stops continuing it after a few (agents.ts).
  restarts?: { inputId: string; count: number } | null
  // When Savor continues a turn that stopped at a usage limit: shortly after the limit resets.
  resumeAt?: string | null
  // Set while Claude Code goes on with API credit after its usage limit (agents.ts): when that limit resets (ms),
  // what the session cost before and the USD it may spend on top.
  apiCredit?: { resetsAt: number; fromUsd: number; budgetUsd: number } | null
  // The agent the conversation had before Savor switched it at a usage limit: a later request goes back to it once
  // that limit has reset.
  preferred?: AgentConfig | null
  // A pushed commit whose GitHub Actions runs the agent waits for, and the input it waits with: Savor
  // continues that request with their result.
  ciWatch?: { sha: string; since: string; inputId: string; projectId?: string } | null
  // How much the agent's last request put into its model's context window, and how large that window
  // is, as far as the agent says.
  context?: { tokens: number; window: number | null } | null
  parentId?: string
  inbox?: boolean
  routedFrom?: { projectId: string; threadId: string }
  // Set for a fork of the conversation `parentId`: how many messages that one had, and the agent
  // session to branch off, when its agent had one and can copy it. Without one the agent gets the
  // visible history.
  fork?: { provider: Provider; sessionId: string | null; messages: number }
  // Set when the conversation works in its own git worktree instead of the project folder.
  worktree?: { branch: string; path: string } | null
  // Set for one of several conversations that got the same prompt to compare their results: the
  // fan-out they belong to and the commit their worktrees started from.
  fanout?: { id: string; base: string }
  // Set for a run of a workflow: which one started the conversation and what set it off. A run that was
  // caught up carries the scheduled time it was due, one started early the scheduled time it took the place of,
  // one started by a model change the new model.
  // A run with a budget carries it (USD), for the agents that can hold to one.
  workflow?: { id: string; name: string; trigger: 'scheduled' | 'manual' | 'caught' | 'early' | 'model'; due?: string; lastDue?: string; model?: string; budgetUsd?: number; origin?: Origin; steps?: WorkflowStep[]; activeStep?: string; attempts?: WorkflowAttempt[]; attemptCounts?: Partial<Record<WorkflowAttempt['kind'], number>>; modelStarted?: boolean }
  // Set for a conversation that a workflow run started, directly or through others: like the run, it has no one watching.
  unattended?: boolean
  // What the conversation's agent sessions used so far, per provider, as each reports it: Claude Code and
  // OpenCode the cost in USD, Codex the tokens.
  spent?: Spent[]
}
interface Spent { provider: Provider; usd?: number; tokens?: number }
// The agent's own todo list for a request, and the subagents and background commands it runs there, as the agent reports them.
export interface PlanStep { text: string; status: 'pending' | 'active' | 'done'; active?: string }
export interface PlanAgent { id: string; name: string; kind: 'agent' | 'command'; type?: string; doing?: string; status: 'running' | 'done' | 'failed' | 'stopped'; startedAt: string; finishedAt?: string; stoppable?: boolean }
export interface Plan { steps: PlanStep[]; agents: PlanAgent[] }
export interface ActivityEvent { id: number; type: 'thinking' | 'command' | 'edit' | 'note'; label: string; time: string; finishedAt?: string }
export interface Decision {
  id: string
  groupId: string
  threadId: string
  title: string
  body: string
  options: string[]
  // Index of the option the agent recommends.
  recommended?: number
  selected: number | null
  answer: string | null
  resolved: boolean
  createdAt: string
  // Where the answer came from.
  origin?: Origin
}
export interface Doc extends Partial<Provenance> { id: string; title: string; content: string; updatedAt: string }
export interface WorkflowResult {
  status: 'successful' | 'partial' | 'blocked' | 'skipped' | 'waiting' | 'failed'
  reason: string
  evidence: string[]
  followUp: string[]
}
export interface WorkflowAttempt {
  at: string
  kind: 'start' | 'resume' | 'restart' | 'human' | 'check'
  stepId?: string
  check?: WorkflowStep['preflight']
}
export interface WorkflowStep {
  id: string
  name: string
  startedAt: string
  begun?: boolean
  finishedAt?: string
  result?: WorkflowResult
  preflight?: { checkedAt?: string; status: 'ready' | 'skipped' | 'blocked' | 'failed'; reason: string; evidence: string[]; followUp: string[] }
  delegated?: { projectId: string; threadId: string; evidence?: string }[]
}
export interface Workflow {
  id: string
  name: string
  prompt: string
  collection: string
  cron: string | null
  timezone: string
  scheduleLabel: string | null
  enabled: boolean
  // Whether a scheduled time that passed while Savor was not running is run once at the next start.
  catchUp: boolean
  // Whether the top bar shows a button that runs it early.
  button: boolean
  next: string[]
  lastRunAt: string | null
  updatedAt: string
  // Every scheduled time up to here is dealt with: it ran, was skipped or does not count.
  settledAt: string
  // Scheduled times that did not run because the run in conversation `blockedBy` was still open.
  skipped: { at: string; blockedBy: string }[]
  // Whether it also runs when the project's agent runs on a new model, and the model it last saw.
  onModelChange: boolean
  model: string | null
  // The agent its runs start on; null for the project's default agent.
  agent: AgentConfig | null
  origin: Origin
  // USD a single run may cost (agents that report cost and can stop there), and a month's runs together:
  // at 80 % Savor warns, at 100 % it pauses the workflow.
  budgetUsd: number | null
  monthlyBudgetUsd: number | null
  // The conversation in which an agent last created or changed it, so that conversation shows it.
  threadId: string | null
  preflight?: { file: string; maxAgeSeconds: number } | null
}
export interface Proc {
  pid: number
  name: string
  cwd: string
  command: string
  url: string | null
  log: string | null
  threadId: string
  startedAt: string
}
// Devices paired over the LAN get a cookie token (tokenHash), devices paired through the relay a public key.
// terminal: whether the device may open the terminal, a shell on this computer.
// `approver` may let other devices in from afar; those come in until `expiresAt`, with `addedBy` the approver's id.
export interface Device { id: string; name: string; tokenHash: string; publicKey?: string; push?: PushSubscription; terminal?: boolean; owner?: boolean; approver?: boolean; expiresAt?: string; addedBy?: string; createdAt: string; lastSeenAt: string | null }
// Where the device's browser receives Web Push (see push.ts).
export interface PushSubscription { endpoint: string; keys: { p256dh: string; auth: string } }
export interface Preset { id: string; name: string; agent: AgentConfig }

interface State {
  token: string
  mcpToken: string
  projects: { id: string; path: string }[]
  devices: Device[]
  primaryClient?: { id: string; root: string; grant: string }
  presets: Preset[]
  relay: { url: string | null; enabled: boolean }
  // Where paired devices reach this computer directly (LAN or VPN), when that is not PUBLIC_URL.
  publicUrl?: string | null
  // The folder the last new project was created in.
  projectsDir?: string
  // Older versions had one terminal switch for all paired devices; it carries over to each device.
  terminalRemote?: boolean
  // The speech model for voice input (an id from voice.ts), when not the default.
  voiceModel?: string
  // Whether the desktop app downloads and installs new releases by itself (desktop/main.cjs reads it).
  autoUpdate?: boolean
  // Whether the daemon, run as a service, restarts by itself once an update was installed.
  autoRestart?: boolean
  // The anonymous daily usage ping (usage.ts): off when false; the random installation ID, when the
  // last ping went out, and whether this is one of the maker's own installations.
  usagePing?: boolean
  installId?: string
  usagePingedAt?: string
  internal?: boolean
  // The agent new projects start with, else defaultAgent().
  agent?: AgentConfig
  // Where Claude Code finds an API key when an unattended run reaches its usage limit (README, "API credit"): an env
  // file and the variable in it, never the key itself, and the USD each takeover may spend.
  apiCredit?: { envFile: string; variable: string; headers?: string; budgetUsd?: number }
  // The agents every conversation goes on with when one reaches its usage limit, from the top, and whether that is on (agents.ts).
  fallback?: { on: boolean; agents: AgentConfig[] }
  // The daemon's long-term X25519 key for the relay tunnel (base64url secret key).
  identity: string
  relayToken: string
  // A Savor Cloud instance's setup code from cloud/install.sh, until a device pairs with it (devices.ts).
  setupCode?: { code: string; expires: number }
  // The daemon's VAPID key for Web Push (P-256, private JWK), created on first use.
  vapid?: crypto.webcrypto.JsonWebKey
  // Minutes a notice waits for being seen on another device before it goes to the phones (push.ts).
  pushDelay?: number
}

export const newId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 16)
export const now = () => new Date().toISOString()
export const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex')

// Constant-time comparison of a secret from a request against the expected value.
export const sameHash = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
export const safeEqual = (given: unknown, expected: string) => typeof given === 'string' && sameHash(hash(given), hash(expected))

// A file that exists but can't be read as JSON (e.g. zeros after a power loss) is logged and kept as
// <file>.damaged, so writing the fallback back doesn't lose what was in it.
export function readJson<T>(file: string, fallback: T): T {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return fallback
  }
  try {
    return JSON.parse(text) ?? fallback
  } catch {
    const copy = `${file}.damaged`
    if (!fs.existsSync(copy)) fs.copyFileSync(file, copy)
    console.warn(`Could not read ${file}; a copy is in ${copy}.`)
    return fallback
  }
}

// Synced before the rename, so a hard reset or a failed write leaves the old file or the new one, not
// an empty or cut-off one.
function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

export function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeAtomic(file, JSON.stringify(data, null, 2))
}

// Append-only logs survive a hard reset with zeros, blank or cut-off lines in them: those lines are
// skipped and logged, the file stays as it is. A cut-off last line gets its line break, so the next
// record appended doesn't end up on the same line.
function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return []
  const records: T[] = []
  let damaged = 0
  let last = false
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.replace(/\0/g, '')
    last = false
    if (!line.trim()) continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {}
    if (record && typeof record === 'object' && !Array.isArray(record)) records.push(record as T)
    else {
      damaged++
      last = true
    }
  }
  if (last) fs.appendFileSync(file, '\n')
  if (damaged) console.warn(`Skipped ${damaged} damaged records in ${file}; the file is otherwise unchanged.`)
  return records
}

// ---- read cache ----

// What the lists read on every request (conversations, their messages, decisions, processes) stays in memory, parsed,
// for as long as the file has the mtime and size it was read with. Every read checks that with a stat, because tests
// and a second daemon write into .savor too. A file changed in the last RACY_MS is read again each time: the next
// write could leave the same mtime and size, on file systems that count in seconds.
// What the cache holds is frozen, so a caller that changes it fails instead of changing what the next one reads. Over
// CACHE_BYTES of files, those read longest ago go first.
const CACHE_BYTES = 16 * 1024 * 1024
const RACY_MS = 2000
const cache = new Map<string, { mtimeMs: number; size: number; bytes: number; value: unknown }>()
let cacheBytes = 0

function freeze<T>(value: T): T {
  if (Array.isArray(value)) value.forEach(freeze)
  else if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) Object.values(value).forEach(freeze)
  else return value
  return Object.freeze(value)
}

// `key` names what `load` makes of `file`; `bytes` is what it weighs when that is not the file's size.
function cached<T>(key: string, file: string, load: () => T, bytes?: number): T {
  const at = Date.now()
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cacheBytes -= hit.bytes
    if (stat && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
      cache.set(key, hit)
      cacheBytes += hit.bytes
      return hit.value as T
    }
  }
  const value = freeze(load())
  if (!stat || at - stat.mtimeMs < RACY_MS) return value
  const entry = { mtimeMs: stat.mtimeMs, size: stat.size, bytes: Math.max(bytes ?? stat.size, 64), value }
  cache.set(key, entry)
  cacheBytes += entry.bytes
  for (const [oldest, e] of cache) {
    if (cacheBytes <= CACHE_BYTES) break
    cache.delete(oldest)
    cacheBytes -= e.bytes
  }
  return value
}

const cachedJson = <T>(file: string, fallback: T): T => cached(file, file, () => readJson(file, fallback))

// ---- global state ----

const stateFile = path.join(HOME, 'state.json')

export function state(): State {
  const s = readJson<Partial<State> | null>(stateFile, null)
  const full: State = {
    token: crypto.randomBytes(24).toString('hex'),
    mcpToken: crypto.randomBytes(24).toString('hex'),
    projects: [],
    devices: [],
    presets: [],
    relay: { url: null, enabled: false },
    identity: Buffer.from(crypto.randomBytes(32)).toString('base64url'),
    relayToken: crypto.randomBytes(24).toString('hex'),
    ...s,
  }
  if (full.agent) full.agent = upgradeAgent(full.agent)
  full.presets = full.presets.map((x) => ({ ...x, agent: upgradeAgent(x.agent) }))
  if (full.fallback) full.fallback.agents = full.fallback.agents.filter((a) => !RETIRED_PROVIDERS.includes(a.provider)).map(upgradeAgent)
  if (full.terminalRemote) for (const d of full.devices) d.terminal = true
  if ('terminalRemote' in full) {
    delete full.terminalRemote
    saveState(full)
  }
  if (!s || !s.identity || !s.relayToken) saveState(full)
  return full
}

// state.json holds tokens and the daemon key: readable by the owner only.
export const saveState = (s: State) => writeJson(stateFile, s)

// ---- presets ----

export const listPresets = () => state().presets

export function savePreset(name: string, agent: AgentConfig): Preset {
  const s = state()
  const preset = { id: newId(), name: name.trim().slice(0, 60), agent }
  s.presets = [...s.presets.filter((x) => x.name !== preset.name), preset]
  saveState(s)
  return preset
}

export function deletePreset(id: string) {
  const s = state()
  s.presets = s.presets.filter((x) => x.id !== id)
  saveState(s)
}

// ---- projects ----

const TINTS = ['#b5654a', '#8b6bc7', '#3f9a78', '#c59a3d', '#c8577a', '#4a9bb8', '#7a8794']
export const dataDir = (p: { path: string }) => path.join(p.path, '.savor')
export const defaultAgent = (): AgentConfig => ({ provider: 'claude', model: '', reasoning: 'high', fast: false, ultracode: false, permissionMode: 'acceptEdits' })
// Until Claude Code 2.1.284 Ultracode was an effort level on top of X-High, now it is a switch at any effort.
// Retired providers start with Claude's approval prompts; their conversation data stays intact.
export const upgradeAgent = (a: AgentConfig): AgentConfig =>
  RETIRED_PROVIDERS.includes(a.provider) ? { ...defaultAgent(), permissionMode: a.permissionMode === 'plan' ? 'plan' : 'manual' }
  : a.reasoning === 'ultracode' ? { ...a, reasoning: 'xhigh', ultracode: true }
  : { ...a, ultracode: !!a.ultracode }

function loadProject(ref: { path: string }): Project | null {
  const p = cachedJson<(Partial<Project> & Pick<Project, 'id' | 'name'>) | null>(path.join(ref.path, '.savor', 'project.json'), null)
  return p && ({ tint: TINTS[0], verbosity: 'medium', paused: false, pinned: true, fixed: false, worktreeSetup: '', ...p, agent: upgradeAgent({ ...defaultAgent(), ...p.agent }), path: ref.path } as Project)
}

// The project's folder moved or turned out to live elsewhere: its registration follows.
export function setProjectPath(id: string, dir: string): Project {
  const s = state()
  const ref = s.projects.find((r) => r.id === id)
  if (!ref) throw new NotFound(`project ${id}`)
  ref.path = dir
  saveState(s)
  const p = getProject(id)
  writeJson(path.join(dataDir(p), 'project.json'), p)
  return p
}

// The order of the tabs and the projects menu: the fixed ones as placed, then the others by name.
export const listProjects = (): Project[] => {
  const all = state().projects.flatMap((ref) => loadProject(ref) ?? [])
  return [...all.filter((p) => p.fixed), ...all.filter((p) => !p.fixed).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))]
}

export function getProject(id: string): Project {
  const p = listProjects().find((p) => p.id === id)
  if (!p) throw new NotFound(`project ${id}`)
  return p
}

export const expand = (dir: string) => path.resolve(dir.replace(/^~(?=$|\/)/, os.homedir()))

// Where a new project goes: next to the last one created, else into the folder most projects are in.
export function projectsDir() {
  const s = state()
  const count = new Map<string, number>()
  for (const p of s.projects) count.set(path.dirname(p.path), (count.get(path.dirname(p.path)) ?? 0) + 1)
  const dir = s.projectsDir ?? [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? path.join(os.homedir(), 'Projects')
  const home = os.homedir() + '/'
  return dir.startsWith(home) ? '~/' + dir.slice(home.length) : dir
}

export function addProject(dir: string, name?: string, setupAgent?: AgentConfig): Project {
  const abs = expand(dir)
  fs.mkdirSync(abs, { recursive: true })
  const s = state()
  const project = loadProject({ path: abs }) ?? {
    id: newId(),
    name: name || path.basename(abs),
    path: abs,
    tint: TINTS[s.projects.length % TINTS.length],
    agent: setupAgent ?? s.agent ?? defaultAgent(),
    verbosity: 'medium' as const,
    paused: false,
    pinned: true,
    fixed: false,
    worktreeSetup: '',
  }
  writeJson(path.join(abs, '.savor', 'project.json'), project)
  const added = !s.projects.some((r) => r.id === project.id)
  if (added) s.projects.push({ id: project.id, path: abs })
  if (setupAgent) s.agent = setupAgent
  if (added || setupAgent) saveState(s)
  return project
}

export function updateProject(id: string, patch: Partial<Omit<Project, 'id' | 'path'>>): Project {
  const p = { ...getProject(id), ...patch }
  writeJson(path.join(dataDir(p), 'project.json'), p)
  return p
}

// Fixes the tabs `ids` in this order; fixed ones not in the list follow them.
export function fixProjects(ids: string[]) {
  for (const id of ids) updateProject(id, { pinned: true, fixed: true })
  const s = state()
  const rank = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length)
  s.projects = [...s.projects].sort((a, b) => rank(a.id) - rank(b.id))
  saveState(s)
}

export function removeProject(id: string) {
  const s = state()
  s.projects = s.projects.filter((r) => r.id !== id)
  saveState(s)
}

export const readRole = (p: Project) => {
  const file = path.join(dataDir(p), 'ROLE.md')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}
export const saveRole = (p: Project, text: string) => fs.writeFileSync(path.join(dataDir(p), 'ROLE.md'), text)

// ---- threads, messages, activity ----

const threadDir = (p: Project, tid: string) => path.join(dataDir(p), 'threads', path.basename(tid))

export function listThreads(p: Project): Thread[] {
  const dir = path.join(dataDir(p), 'threads')
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .map((tid) => cachedJson<Thread | null>(path.join(dir, tid, 'thread.json'), null))
    .filter((t): t is Thread => !!t)
    .map((t) => ({ ...t, agent: upgradeAgent(t.agent), preferred: t.preferred && RETIRED_PROVIDERS.includes(t.preferred.provider) ? null : t.preferred }))
    .sort((a, b) => (b.inputAt ?? b.createdAt).localeCompare(a.inputAt ?? a.createdAt))
}

export function getThread(p: Project, tid: string): Thread {
  const t = cachedJson<Thread | null>(path.join(threadDir(p, tid), 'thread.json'), null)
  if (!t) throw new NotFound(`thread ${tid}`)
  return { ...t, agent: upgradeAgent(t.agent), preferred: t.preferred && RETIRED_PROVIDERS.includes(t.preferred.provider) ? null : t.preferred }
}

// A worktree removed outside Savor falls back to the project folder.
export const cwdOf = (p: Project, t: Thread) => (t.worktree && fs.existsSync(t.worktree.path) ? t.worktree.path : p.path)

export function createThread(p: Project, init: { title: string; label?: string | null; agent?: AgentConfig; parentId?: string; inbox?: boolean; routedFrom?: Thread['routedFrom']; fork?: Thread['fork']; worktree?: { branch: string; path: string } | null; workflow?: Thread['workflow']; fanout?: Thread['fanout']; unattended?: boolean }): Thread {
  const t: Thread = {
    id: newId(),
    title: init.title.slice(0, 300),
    label: init.label ? { name: init.label, hue: hueFor(init.label) } : null,
    createdAt: now(),
    updatedAt: now(),
    agent: init.agent ?? p.agent,
    agentSessions: [],
    preview: null,
    unread: false,
    completed: false,
    needsYou: false,
    error: null,
  }
  if (init.parentId) t.parentId = init.parentId
  if (init.inbox) t.inbox = true
  if (init.routedFrom) t.routedFrom = init.routedFrom
  if (init.fork) t.fork = init.fork
  if (init.worktree) t.worktree = init.worktree
  if (init.workflow) t.workflow = init.workflow
  if (init.fanout) t.fanout = init.fanout
  if (init.unattended) t.unattended = true
  saveThread(p, t)
  return t
}

export const saveThread = (p: Project, t: Thread) => writeJson(path.join(threadDir(p, t.id), 'thread.json'), t)

// A conversation goes with everything of it: its messages, activity, attachments, plans and decisions.
export function deleteThread(p: Project, tid: string) {
  fs.rmSync(threadDir(p, tid), { recursive: true, force: true })
  for (const d of listDecisions(p, tid)) fs.rmSync(path.join(decisionsDir(p), `${path.basename(d.id)}.json`), { force: true })
}

export const hueFor = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7)

export function updateThread(p: Project, tid: string, patch: Partial<Thread>): Thread {
  const t = { ...getThread(p, tid), ...patch, updatedAt: now() }
  saveThread(p, t)
  return t
}

// Plans by the id of the input whose request they belong to.
export const readPlans = (p: Project, tid: string): Record<string, Plan> => readJson(path.join(threadDir(p, tid), 'plans.json'), {})
export const savePlans = (p: Project, tid: string, plans: Record<string, Plan>) => writeJson(path.join(threadDir(p, tid), 'plans.json'), plans)

// Line comments on a conversation's changes, kept until they are sent to the agent. The web app owns their shape.
export const readReview = (p: Project, tid: string): unknown[] => readJson(path.join(threadDir(p, tid), 'review.json'), [])
export const saveReview = (p: Project, tid: string, comments: unknown[]) => writeJson(path.join(threadDir(p, tid), 'review.json'), comments)

const messagesFile = (p: Project, tid: string) => path.join(threadDir(p, tid), 'messages.jsonl')

// The list is the caller's; the messages in it are the cache's and can't be changed.
export function readMessages(p: Project, tid: string): Message[] {
  const file = messagesFile(p, tid)
  return [...cached(file, file, () => readJsonl<Message>(file))]
}

// How many messages a conversation has, without keeping them in memory: the lists count every conversation
// and read only the open ones.
export function countMessages(p: Project, tid: string) {
  const file = messagesFile(p, tid)
  return cached(`${file}#count`, file, () => readJsonl(file).length, 64)
}

export function appendMessage(p: Project, tid: string, m: Omit<Message, 'id' | 'ts'>): Message {
  const msg = { id: newId(), ts: now(), ...m }
  fs.appendFileSync(messagesFile(p, tid), JSON.stringify(msg) + '\n', { mode: 0o600 })
  return msg
}

// A changed or removed message rewrites the whole conversation, so it is replaced in one step like the JSON files.
export const writeMessages = (p: Project, tid: string, msgs: Message[]) =>
  writeAtomic(messagesFile(p, tid), msgs.map((m) => JSON.stringify(m) + '\n').join(''))

export function updateMessage(p: Project, tid: string, id: string, patch: Partial<Message>): Message {
  const msgs = readMessages(p, tid).map((m) => (m.id === id ? { ...m, ...patch } : m))
  writeMessages(p, tid, msgs)
  return msgs.find((m) => m.id === id)!
}

export const removeMessage = (p: Project, tid: string, id: string) =>
  writeMessages(
    p,
    tid,
    readMessages(p, tid).filter((m) => m.id !== id),
  )

// Activity is append-only: a start line per event, then a {id, finishedAt} line when it ends.
export function readActivity(p: Project, tid: string): ActivityEvent[] {
  const events = new Map<number, ActivityEvent>()
  for (const e of readJsonl<Partial<ActivityEvent> & { id: number }>(path.join(threadDir(p, tid), 'activity.jsonl')))
    if (Number.isInteger(e.id)) events.set(e.id, { ...events.get(e.id), ...e } as ActivityEvent)
  return [...events.values()]
}

export const appendActivity = (p: Project, tid: string, e: Partial<ActivityEvent> & { id: number }) =>
  fs.appendFileSync(path.join(threadDir(p, tid), 'activity.jsonl'), JSON.stringify(e) + '\n', { mode: 0o600 })

export const attachmentDir = (p: Project, tid: string) => path.join(threadDir(p, tid), 'attachments')

const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }
export const isImage = (name: string) => /\.(png|jpe?g|gif|webp)$/i.test(name)

// Stores an attachment as <id>-<original name> and says whether it is an image the agent can look at.
export function saveAttachment(p: Project, tid: string, file: { name: string; dataUrl: string }): { name: string; image: boolean } {
  const m = String(file.dataUrl).match(/^data:([\w.+-]+\/[\w.+-]+)?(?:;[^,]*)?;base64,(.+)$/)
  if (!m) throw new Error('Attachments must be sent as base64 data URLs.')
  const data = Buffer.from(m[2], 'base64')
  if (data.length > 20 * 1024 * 1024) throw new Error('Attachments are limited to 20 MB.')
  const ext = IMAGE_TYPES[m[1] ?? '']
  const base = path.basename(String(file.name || 'file')).replace(/[^\w.+-]+/g, '_').slice(0, 80) || 'file'
  const name = `${newId()}-${ext && !isImage(base) ? `${base}.${ext}` : base}`
  fs.mkdirSync(attachmentDir(p, tid), { recursive: true })
  fs.writeFileSync(path.join(attachmentDir(p, tid), name), data, { mode: 0o600 })
  return { name, image: !!ext || isImage(base) }
}

// ---- decisions ----

const decisionsDir = (p: Project) => path.join(dataDir(p), 'decisions')

// A project keeps the decisions of all its conversations in one folder. Which files are a conversation's is
// remembered until a file is added to the folder or removed from it, which changes the folder's mtime.
export function listDecisions(p: Project, threadId: string): Decision[] {
  const dir = decisionsDir(p)
  const read = (f: string) => cachedJson<Decision | null>(path.join(dir, f), null)
  const files = cached(dir, dir, () => {
    const byThread = new Map<string, string[]>()
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const d = f.endsWith('.json') && read(f)
      if (d) byThread.set(d.threadId, [...(byThread.get(d.threadId) ?? []), f])
    }
    return byThread
  })
  return (files.get(threadId) ?? [])
    .flatMap((f) => read(f) ?? [])
    .filter((d) => d.threadId === threadId)
    .map((d) => ({ ...d }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
}

export const saveDecision = (p: Project, d: Decision) => writeJson(path.join(decisionsDir(p), `${path.basename(d.id)}.json`), d)

// ---- documents (plain markdown files, first line is the title) ----

const docsDir = (p: Project) => path.join(dataDir(p), 'documents')

// A document is its markdown file; where its content came from sits next to it in <id>.json.
function readDoc(file: string): Doc {
  const [first, ...rest] = fs.readFileSync(file, 'utf8').split('\n')
  return {
    id: path.basename(file, '.md'),
    title: first.replace(/^#\s*/, ''),
    content: rest.join('\n').replace(/^\n/, ''),
    updatedAt: fs.statSync(file).mtime.toISOString(),
    ...readJson<Partial<Provenance>>(file.replace(/\.md$/, '.json'), {}),
  }
}

export function listDocs(p: Project): Doc[] {
  if (!fs.existsSync(docsDir(p))) return []
  return fs
    .readdirSync(docsDir(p))
    .filter((f) => f.endsWith('.md'))
    .map((f) => readDoc(path.join(docsDir(p), f)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function getDoc(p: Project, id: string): Doc {
  const file = path.join(docsDir(p), `${path.basename(id)}.md`)
  if (!fs.existsSync(file)) throw new NotFound(`document ${id}`)
  return readDoc(file)
}

// Like a workflow's, a document's origin is that of its last change.
export function saveDoc(p: Project, doc: { id?: string; title: string; content: string }, by: Provenance): Doc {
  const id = doc.id ? path.basename(doc.id) : newId()
  fs.mkdirSync(docsDir(p), { recursive: true })
  const file = path.join(docsDir(p), `${id}.md`)
  fs.writeFileSync(file, `# ${doc.title}\n\n${doc.content}`)
  writeJson(path.join(docsDir(p), `${id}.json`), by)
  return readDoc(file)
}

export function deleteDoc(p: Project, id: string) {
  for (const ext of ['.md', '.json']) fs.rmSync(path.join(docsDir(p), `${path.basename(id)}${ext}`), { force: true })
}

// ---- backlog ----

// What to start later, added by the user or by agents with add_to_backlog.
export interface BacklogItem extends Partial<Provenance> { id: string; title: string; createdAt: string }
export interface Backlog { items: BacklogItem[] }
const backlogFile = (p: Project) => path.join(dataDir(p), 'backlog.json')
export const readBacklog = (p: Project): Backlog => ({ items: readJson<Partial<Backlog>>(backlogFile(p), {}).items ?? [] })
const saveBacklog = (p: Project, b: Backlog) => writeJson(backlogFile(p), b)
// A backlog item is a prompt an agent starts from, not a document.
export const BACKLOG_TITLE_MAX = 300

export function addBacklogItem(p: Project, title: string, by: Provenance): BacklogItem {
  const backlog = readBacklog(p)
  const item = { id: newId(), title, createdAt: now(), ...by }
  saveBacklog(p, { ...backlog, items: [item, ...backlog.items] })
  return item
}
// Whether the item was on the backlog.
export function removeBacklogItem(p: Project, id: string): boolean {
  const backlog = readBacklog(p)
  const items = backlog.items.filter((i) => i.id !== id)
  saveBacklog(p, { ...backlog, items })
  return items.length < backlog.items.length
}

// ---- action log ----

// A change an agent made through one of Savor's tools, or tried to make: the tool, its arguments with long texts cut short,
// and the conversation that called it with the origin and device of the input it worked on.
export interface Action {
  at: string
  tool: string
  args: Record<string, unknown>
  error?: string
  projectId: string
  threadId: string
  origin: Origin
  device?: string
  chained?: boolean
}
// One JSON line per action in the project it changed. Past 1 MB the file becomes actions.1.jsonl, replacing the one before.
const ACTION_LOG_MAX = 1_000_000
export function logAction(p: Project, action: Action) {
  const file = path.join(dataDir(p), 'actions.jsonl')
  fs.mkdirSync(dataDir(p), { recursive: true })
  if (fs.existsSync(file) && fs.statSync(file).size > ACTION_LOG_MAX) fs.renameSync(file, path.join(dataDir(p), 'actions.1.jsonl'))
  fs.appendFileSync(file, JSON.stringify(action) + '\n')
}

// ---- workflows ----

const wfDir = (p: Project) => path.join(dataDir(p), 'workflows')
// What workflows saved by earlier versions don't have yet.
const wfDefaults = { next: [], collection: '', scheduleLabel: null, updatedAt: '', catchUp: true, button: false, settledAt: '', skipped: [], onModelChange: false, model: null, agent: null, budgetUsd: null, monthlyBudgetUsd: null, threadId: null }

export function listWorkflows(p: Project): Workflow[] {
  if (!fs.existsSync(wfDir(p))) return []
  return fs
    .readdirSync(wfDir(p))
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson<Partial<Workflow> | null>(path.join(wfDir(p), f), null))
    .filter((wf): wf is Partial<Workflow> => !!wf?.id)
    .map((wf) => ({ ...wfDefaults, ...wf, agent: wf.agent ? upgradeAgent(wf.agent) : null }) as Workflow)
}

export function getWorkflow(p: Project, id: string): Workflow {
  const wf = readJson<Partial<Workflow> | null>(path.join(wfDir(p), `${path.basename(id)}.json`), null)
  if (!wf) throw new NotFound(`workflow ${id}`)
  return { ...wfDefaults, ...wf, agent: wf.agent ? upgradeAgent(wf.agent) : null } as Workflow
}

// `by` is where the request came from. Whoever writes the instructions (prompt or chain) decides
// whether runs count as local or remote.
export function saveWorkflow(p: Project, wf: Partial<Workflow> & { name: string; prompt: string }, by?: Origin): Workflow {
  const prev = wf.id ? getWorkflow(p, wf.id) : null
  const next: Workflow = {
    id: newId(),
    collection: '',
    cron: null,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    scheduleLabel: null,
    enabled: true,
    catchUp: true,
    button: false,
    next: [],
    lastRunAt: null,
    updatedAt: now(),
    settledAt: now(),
    skipped: [],
    onModelChange: false,
    model: null,
    agent: null,
    origin: 'local',
    budgetUsd: null,
    monthlyBudgetUsd: null,
    threadId: null,
    ...prev,
    ...wf,
  }
  if (by && (!prev || next.prompt !== prev.prompt || String(next.next) !== String(prev.next) || JSON.stringify(next.preflight) !== JSON.stringify(prev.preflight))) next.origin = by
  // A label describes one schedule, so it goes when the schedule changes without it.
  if (prev && next.cron !== prev.cron && next.scheduleLabel === prev.scheduleLabel) next.scheduleLabel = null
  // A run only records its time; anything else is an edit.
  const edited = (['name', 'prompt', 'collection', 'cron', 'timezone', 'scheduleLabel', 'enabled', 'catchUp', 'button', 'onModelChange', 'budgetUsd', 'monthlyBudgetUsd'] as const).some((k) => next[k] !== prev?.[k])
  if (prev && (edited || String(next.next) !== String(prev.next) || JSON.stringify(next.preflight) !== JSON.stringify(prev.preflight) || JSON.stringify(next.agent) !== JSON.stringify(prev.agent))) next.updatedAt = now()
  // A changed or re-enabled schedule counts from now: what it would have run before is not caught up.
  if (prev && (next.cron !== prev.cron || next.timezone !== prev.timezone || next.enabled !== prev.enabled)) next.settledAt = now()
  // Setting the trigger only notes the current model: the next one starts a run.
  if (next.onModelChange && !prev?.onModelChange) next.model = p.model ?? null
  writeJson(path.join(wfDir(p), `${next.id}.json`), next)
  return next
}

export function deleteWorkflow(p: Project, id: string) {
  fs.rmSync(path.join(wfDir(p), `${path.basename(id)}.json`), { force: true })
  // Chains drop the link to it.
  for (const wf of listWorkflows(p)) if (wf.next.includes(id)) saveWorkflow(p, { ...wf, next: wf.next.filter((n) => n !== id) })
}

// ---- background processes ----

const procFile = (p: Project) => path.join(dataDir(p), 'processes.json')

export const listProcs = (p: Project): Proc[] => [...cachedJson<Proc[]>(procFile(p), [])]
export const saveProcs = (p: Project, procs: Proc[]) => writeJson(procFile(p), procs)

export class NotFound extends Error {}
