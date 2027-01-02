import { useEffect, useRef, useState } from 'preact/hooks'
import { ArrowDown, ChevronLeft, GitBranch, Keyboard, Palette, Search, Settings2, ArrowUp, ArrowUpRight, Bot, Check, ChevronDown, ChevronRight, Laptop, MessageSquare, Mic, Plus, SlidersHorizontal, Smartphone, Trash2, X } from 'lucide-preact'
import { api, cap, desktop, fetchAgents, go, poolOf, PROVIDER_NAMES, useAgents, useApi, type AgentConfig, type DesktopComputerList, type Fallback, type Me, type Project } from './api'
import { native } from './native'
import { AgentButton, AgentMenu } from './Composer'
import { AgentStatusRow, ModeCards } from './Setup'
import { GitHubRow, useGitHub } from './SignIn'
import { useNotificationToggle } from './notify'
import { PleasanceFooter } from './PleasanceFooter'
import { setPrefs, usePrefs, type Density, type Prefs, type Theme } from './prefs'
import { Devices, PairingCode, type DeviceRow, type Pairing } from './Settings'
import { forgetProfile, loadProfile, loadProfiles, switchProfile } from './transport'
import { megabytes, type VoiceModels } from './voice'
import { resetLayout, useNarrow } from './Layout'
import { langPref, setLang, t, tx, type LangPref } from './i18n'

const REPO = 'https://github.com/robinchoice/savor'

// Savor has no server of its own that could take feedback, so it becomes an issue on GitHub.
function openIssue(text: string, details: string) {
  window.open(`${REPO}/issues/new?${new URLSearchParams({ title: text.trim().split('\n')[0].slice(0, 80), body: `${text.trim()}\n\n---\n${details}` })}`, '_blank', 'noreferrer')
}

const THEMES: [Theme, string][] = [['system', t('System')], ['light', t('Light')], ['dark', t('Dark')]]
const LANGS: [LangPref, string][] = [['system', t('System')], ['en', 'English'], ['de', 'Deutsch']]
const SHOWN: [keyof Prefs['show'], string][] = [['label', t('Label')], ['agent', t('Agent')], ['date', t('Date')], ['count', t('Message count')]]

function DensityPicker({ name, value, onChange }: { name: string; value: Density; onChange: (d: Density) => void }) {
  return (
    <div class="density">
      {(['normal', 'compact'] as const).map((d) => (
        <label key={d} class={value === d ? 'selected' : ''}>
          <span class={`bars ${d}`}>
            <i />
            <i />
            <i />
          </span>
          <span>
            {t(cap(d))} <input type="radio" name={name} checked={value === d} onChange={() => onChange(d)} />
          </span>
        </label>
      ))}
    </div>
  )
}

export function AppearanceMenu({ close }: { close?: () => void }) {
  const prefs = usePrefs()
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!close) return
    const on = (e: MouseEvent) => !e.composedPath().includes(ref.current!) && close()
    setTimeout(() => addEventListener('click', on))
    return () => removeEventListener('click', on)
  }, [])
  return (
    <div class={`menu appearance ${close ? 'right' : 'inline-appearance'}`} ref={ref}>
      {close && <div class="panel-head">
        <b>{t('Appearance')}</b>
        <button class="icon-btn" title={t('Close')} onClick={close}>
          <X size={16} />
        </button>
      </div>}
      {THEMES.map(([id, label]) => (
        <button key={id} class={prefs.theme === id ? 'selected' : ''} onClick={() => setPrefs({ theme: id })}>
          <span class={`theme-swatch ${id}`} />
          <span>{label}</span>
          {prefs.theme === id && <Check size={15} />}
        </button>
      ))}
      <div class="menu-label">{t('Language')}</div>
      <div class="segmented">
        {LANGS.map(([id, label]) => (
          <button key={id} class={langPref === id ? 'selected' : ''} onClick={() => langPref !== id && setLang(id)}>
            {label}
          </button>
        ))}
      </div>
      <div class="menu-label">{t('Conversations')}</div>
      <DensityPicker name="conversations" value={prefs.conversations} onChange={(conversations) => setPrefs({ conversations })} />
      <details>
        <summary>{t('Choose what to show')}</summary>
        {SHOWN.map(([key, label]) => (
          <label key={key} class="check">
            <input type="checkbox" checked={prefs.show[key]} onChange={(e) => setPrefs({ show: { ...prefs.show, [key]: e.currentTarget.checked } })} /> {label}

          </label>
        ))}
      </details>
      <div class="menu-label">{t('Messages')}</div>
      <DensityPicker name="messages" value={prefs.messages} onChange={(messages) => setPrefs({ messages })} />
    </div>
  )
}

export function FeedbackDialog({ me, onClose }: { me: Me; onClose: () => void }) {
  const [text, setText] = useState('')
  const [opened, setOpened] = useState(false)
  const open = () => {
    openIssue(text, `Savor ${me.version} · ${me.system}`)
    setOpened(true)
  }
  return (
    <div class="overlay" onClick={onClose}>
      <div class="dialog feedback-dialog" onClick={(e) => e.stopPropagation()}>
        <header class="dialog-head">
          <MessageSquare size={18} />
          <div class="dialog-title">
            <b>{t('Send feedback')}</b>
          </div>
          <button class="icon-btn" title={t('Close')} onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        {opened ? (
          <p class="dialog-body">{t('The issue form is open in your browser with your text filled in. Add screenshots there and submit.')}</p>
        ) : (
          <div class="dialog-body form">
            <label>
              {t('Your feedback')}
              <textarea rows={6} maxLength={4000} autoFocus placeholder={t('What could be better?')} value={text} onInput={(e) => setText(e.currentTarget.value)} />
            </label>
            <span class="muted small">
              {t('Opens a GitHub issue in your browser. Savor {version} · {system} is added to the text.', { version: me.version, system: me.system })}
            </span>
          </div>
        )}
        <footer class="dialog-foot">
          <span />
          {opened ? (
            <button class="primary" onClick={onClose}>
              {t('Done')}
            </button>
          ) : (
            <button class="primary" disabled={!text.trim()} onClick={open}>
              {t('Continue on GitHub')} <ArrowUpRight size={15} />
            </button>
          )}
        </footer>
      </div>
    </div>
  )
}

// On a device this computer lets let others in: a pairing code for a borrowed laptop or the like, and the
// devices it let in, each in until its time is up.
function LetDeviceIn() {
  const [devices] = useApi<DeviceRow[]>('/devices', (e) => e.type === 'devices')
  const [pairing, setPairing] = useState<Pairing | null>(null)
  // Allowing a device voids every open code, so the QR code goes too.
  useEffect(() => setPairing(null), [devices?.length])
  const end = (d: DeviceRow) => confirm(t('End access for {name}?', { name: d.name })) && api('DELETE', `/devices/${d.id}`)
  return (
    <div class="box">
      {devices?.map((d) => (
        <div key={d.id} class="row-item">
          <span class="tile">
            <Laptop size={17} />
          </span>
          <div>
            <b>{d.name}</b>
            <small class="muted">{t('in until {time}', { time: new Date(d.expiresAt!).toLocaleString() })}</small>
          </div>
          <button class="ghost small danger" onClick={() => end(d)}>
            {t('End')}
          </button>
        </div>
      ))}
      <button class="row-item" onClick={async () => setPairing(pairing ? null : await api('POST', '/devices/pairing'))}>
        <span class="tile">
          <Plus size={17} />
        </span>
        <div>
          <b>{t('Let another device in')}</b>
          <small class="muted">{t('For a while, e.g. a borrowed laptop. It can\'t use the terminal.')}</small>
        </div>
        {pairing ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
      </button>
      {pairing && <PairingCode pairing={pairing} />}
    </div>
  )
}

// Which agent CLIs are installed on this computer and signed in, and the agent new projects start with.
function Agents({ cloud, local }: { cloud: boolean; local: boolean }) {
  const [again, setAgain] = useState(0)
  const agents = useAgents(again)
  const [gh, reloadGh] = useGitHub(cloud)
  const [agent, reload] = useApi<AgentConfig>('/agent', () => false)
  const [menu, setMenu] = useState(false)
  const [error, setError] = useState('')
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    const outside = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setMenu(false)
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [menu])
  const info = agent && agents?.find((a) => a.id === agent.provider)
  const [result, setResult] = useState('')
  const [saving, setSaving] = useState(false)
  const setAgent = async (next: AgentConfig, apply = false) => {
    const { provider, model } = next
    const name = PROVIDER_NAMES[provider] + ' · ' + (model || t('Default'))
    if (apply && !confirm(t('Use {name} in all projects and open conversations, including waiting ones? Current replies will finish first. Permissions may be restricted. Completed conversations, runs with a fixed agent and fallback stay unchanged.', { name }))) return
    setSaving(true)
    setResult('')
    setError('')
    try {
      if (apply) {
        const counts = await api<{ projects: number; conversations: number }>('PUT', '/agent/model', { provider, model, apply })
        setResult(t('Applied {name} · Projects {projects} · Open conversations {conversations}', { name, ...counts }))
      } else if (local) await api('PUT', '/agent', next)
      else await api('PUT', '/agent/model', { provider, model })
    } catch (e) {
      setError(t((e as Error).message))
    } finally {
      await reload()
      setSaving(false)
    }
  }
  return (
    <div class="box">
      <div class="box-body" ref={ref}>
        {agent && info && (
          <>
            <div class="setting">
              <span>
                {t('New projects start with')}
                <small class={error ? 'error-text' : 'muted'}>{error || t('Then each project keeps the agent it last used')}</small>
              </span>
              <AgentButton agent={agent} info={info} open={menu} toggle={() => setMenu(!menu)} />
            </div>
            {agent.provider !== 'pi' && agent.provider !== 'fx' && (
              <button class="ghost" disabled={saving} onClick={() => setAgent(agent, true)}>{t('Apply model to all projects and open conversations')}</button>
            )}
            {result && <small role="status">{result}</small>}
            {local && <ModeCards agent={agent} info={info} onPick={(permissionMode) => setAgent({ ...agent, permissionMode })} />}
          </>
        )}
        {menu && agent && info && <AgentMenu settings={local ? 'local' : 'remote'} agent={agent} agents={agents ?? []} setAgent={setAgent} close={() => setMenu(false)} />}
        {local && <FallbackList />}
        {/* Signed out agents sign in here too, like in the setup; on a Savor Cloud server, so does GitHub. */}
        {local && agents?.map((a) => (
          <AgentStatusRow key={a.id} agent={a} onSignedIn={() => void fetchAgents(true).then(() => setAgain(again + 1))} />
        ))}
        {cloud && <GitHubRow gh={gh} onDone={reloadGh} />}
      </div>
    </div>
  )
}

// The agents every conversation goes on with when one reaches its usage limit, from the top, each with its own
// model, effort and permissions. Changes apply right away.
function FallbackList() {
  const agents = useAgents()?.filter((a) => a.id !== 'pi' && a.id !== 'fx')
  const [fallback, reload] = useApi<Fallback>('/fallback', (e) => e.type === 'settings')
  const [menu, setMenu] = useState<number | null>(null)
  const [error, setError] = useState('')
  if (!fallback) return null
  const { on, agents: list, limited, unavailable } = fallback
  const save = (next: Partial<Fallback>) =>
    api('PUT', '/fallback', { on, agents: list, ...next }).then(
      () => (setError(''), reload()),
      (e) => setError((e as Error).message),
    )
  const swap = (i: number, j: number) => {
    const next = [...list]
    ;[next[i], next[j]] = [next[j], next[i]]
    setMenu(null)
    save({ agents: next })
  }
  // A new entry starts with an installed agent that is not in the list yet, with its defaults.
  const add = () => {
    const p = agents?.find((a) => a.installed && !list.some((x) => x.provider === a.id)) ?? agents?.[0]
    if (p) save({ agents: [...list, { provider: p.id, model: '', reasoning: p.defaultEffort, fast: false, ultracode: false, permissionMode: p.defaultMode }] }).then(() => setMenu(list.length))
  }
  const first = list.find((a) => !limited.includes(poolOf(a)) && !unavailable.includes(poolOf(a)))
  return (
    <div class={`fallback ${on ? '' : 'off'}`}>
      <div class="setting">
        <span>
          {t('Switch agents at usage limits')}
          <small class={error ? 'error-text' : 'muted'}>{error || t('For open and new conversations in all projects on this computer')}</small>
        </span>
        <button class={`switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label={t('Switch agents at usage limits')} onClick={() => save({ on: !on })}>
          <i />
        </button>
      </div>
      <ol class="fallback-list">
        {list.map((a, i) => {
          const info = agents?.find((x) => x.id === a.provider)
          const mode = info?.modes.find((m) => m.id === a.permissionMode)
          const name = PROVIDER_NAMES[a.provider] ?? a.provider
          return (
            <li key={i}>
              <span class="fallback-rank">{i + 1}</span>
              <span class="fallback-name">
                <b>
                  {name} {i === 0 && <span class="ap-tag">{t('Preferred')}</span>}
                </b>
                {mode && <small class="muted">{t(mode.label)}</small>}
                <small class={limited.includes(poolOf(a)) || unavailable.includes(poolOf(a)) ? 'warn' : 'ok'}>{limited.includes(poolOf(a)) ? t('At its usage limit') : unavailable.includes(poolOf(a)) ? t('Not installed or signed in') : on && i > 0 && a === first ? t('Takes over now') : t('Available')}</small>
              </span>
              <span class="fallback-tools">
                <AgentButton agent={a} info={info} open={menu === i} toggle={() => setMenu(menu === i ? null : i)} />
                <button class="icon-btn" title={t('Move {name} up', { name })} disabled={i === 0} onClick={() => swap(i, i - 1)}>
                  <ArrowUp size={15} />
                </button>
                <button class="icon-btn" title={t('Move {name} down', { name })} disabled={i === list.length - 1} onClick={() => swap(i, i + 1)}>
                  <ArrowDown size={15} />
                </button>
                <button class="icon-btn" title={t('Remove {name}', { name })} onClick={() => (setMenu(null), save({ agents: list.filter((_, j) => j !== i) }))}>
                  <X size={15} />
                </button>
              </span>
              {menu === i && <AgentMenu agent={a} agents={agents ?? []} setAgent={(next) => save({ agents: list.map((x, j) => (j === i ? next : x)) })} close={() => setMenu(null)} />}
            </li>
          )
        })}
      </ol>
      {list.length < 10 && (
        <button class="ghost small fallback-add" onClick={add}>
          <Plus size={14} /> {t('Add an agent')}
        </button>
      )}
      <small class="muted">{t('Agents at a known limit are skipped, also before a new conversation starts. Once the limit of the agent a conversation had resets, its next request goes back to it. When all are at their limit, the conversation waits for the earliest reset.')}</small>
    </div>
  )
}

// The speech models voice input can use on this computer: which one it uses, and which are downloaded.
function VoiceInput() {
  const [voice] = useApi<VoiceModels>('/voice/models', (e) => e.type === 'voice')
  return (
    <div class="box">
      <div class="box-body">
        {voice?.models.map((m) => (
          <label key={m.id} class="setting voice-model">
            <input type="radio" name="voice-model" checked={voice.selected === m.id} onChange={() => api('PUT', '/voice/model', { id: m.id })} />
            <span>
              <b>{m.name}</b>
              <small class="muted">
                {t(m.detail)} {megabytes(m.size)} · {m.license}
              </small>
              {m.error && <small class="error-text">{m.error}</small>}
            </span>
            {m.downloaded !== null ? (
              <small class="muted">{Math.floor((m.downloaded / m.size) * 100)} %</small>
            ) : m.installed ? (
              <button class="ghost small" onClick={() => api('DELETE', `/voice/models/${m.id}`)}>
                {t('Remove')}
              </button>
            ) : (
              <button class="ghost small" onClick={() => api('POST', `/voice/models/${m.id}/download`)}>
                {t('Download')}
              </button>
            )}
          </label>
        ))}
      </div>
    </div>
  )
}

// Updates of the desktop app, and the restart of the daemon (as a service) into an installed update.
function UpdateSettings() {
  const [settings] = useApi<{ autoUpdate: boolean; autoRestart: boolean; service: boolean; usagePing: boolean | null }>('/settings', (e) => e.type === 'settings')
  if (!settings) return null
  const toggle = (key: 'autoUpdate' | 'autoRestart' | 'usagePing') => api('PATCH', '/settings', { [key]: !settings[key] })
  return (
    <>
      {desktop && (
        <div class="setting">
          <span>{t('Download and install updates automatically')}</span>
          <button class={`switch ${settings.autoUpdate ? 'on' : ''}`} role="switch" aria-checked={settings.autoUpdate} onClick={() => toggle('autoUpdate')}>
            <i />
          </button>
        </div>
      )}
      {settings.service && (
        <div class="setting">
          <span>
            {t('Restart automatically after updates')}
            <small class="muted">{t('Otherwise Savor asks before it restarts')}</small>
          </span>
          <button class={`switch ${settings.autoRestart ? 'on' : ''}`} role="switch" aria-checked={settings.autoRestart} onClick={() => toggle('autoRestart')}>
            <i />
          </button>
        </div>
      )}
      {settings.usagePing !== null && (
        <div class="setting">
          <span>
            {t('Count this installation')}
            <small class="muted">{t('Once a day, a random ID, the version and the platform, so we know how many people use Savor')}</small>
          </span>
          <button class={`switch ${settings.usagePing ? 'on' : ''}`} role="switch" aria-checked={settings.usagePing} onClick={() => toggle('usagePing')}>
            <i />
          </button>
        </div>
      )}
    </>
  )
}

// How long a notice waits for being seen on this computer or another device before it goes to the phones.
function PushDelay() {
  const [settings] = useApi<{ pushDelay: number }>('/settings', (e) => e.type === 'settings')
  if (!settings) return null
  return (
    <div class="setting wrap">
      <span>
        {t('Phones get a notice after')}
        <small class="muted">{t('Unless it was seen on another device first. Questions come after a minute at most, and at once when Savor is open nowhere.')}</small>
      </span>
      <div class="segmented">
        {[0, 1, 3, 5, 15].map((m) => (
          <button key={m} class={settings.pushDelay === m ? 'selected' : ''} onClick={() => api('PATCH', '/settings', { pushDelay: m })}>
            {m ? `${m} min` : t('At once')}
          </button>
        ))}
      </div>
    </div>
  )
}

// The computers this device is paired with through the relay; Savor talks to one of them at a time.
function Computers() {
  const active = loadProfile()!
  return (
    <details class="box" open>
      <summary>
        <span class="tile">
          <Laptop size={16} />
        </span>
        {t('Computers')} <ChevronDown size={16} class="chev" />
      </summary>
      <div class="box-body">
        {loadProfiles().map((p) =>
          p.daemonPk === active.daemonPk ? (
            <div key={p.daemonPk} class="setting">
              <span>{p.host ?? t('This computer')}</span>
              <span class="muted">{t('Connected')}</span>
            </div>
          ) : (
            <button key={p.daemonPk} class="setting" onClick={() => switchProfile(p)}>
              <span>{p.host ?? t('Your other computer')}</span>
              <span class="muted">{t('Switch')}</span>
              <ChevronRight size={15} />
            </button>
          ),
        )}
        {native ? (
          <button class="setting" onClick={() => go('/scan')}>
            <span>{t('Pair another computer')}</span>
            <ChevronRight size={15} />
          </button>
        ) : (
          <small class="muted">{t('To add a computer, scan the pairing QR code in Savor on it.')}</small>
        )}
      </div>
    </details>
  )
}

// The computers of the desktop app: this one and the ones paired with it, directly or through a relay. The app
// shows one at a time, each with its own page, so a paired computer treats the app like any paired device.
function useDesktopComputers() {
  const [computers, setComputers] = useState<DesktopComputerList | null>(null)
  const load = () => void desktop?.computers?.().then(setComputers)
  useEffect(load, [])
  return [computers, load] as const
}

const VIA: Record<string, string> = { direct: t('Direct'), relay: t('Via relay') }

function DesktopComputers() {
  const [computers, load] = useDesktopComputers()
  if (!computers) return null
  const forget = (c: DesktopComputerList['list'][number]) =>
    confirm(t('Remove {name} from this app? To end its access, revoke the device in Savor on {name} too.', { name: c.name })) && desktop!.forgetComputer!(c.id).then(load)
  return (
    <details class="box" open>
      <summary>
        <span class="tile">
          <Laptop size={16} />
        </span>
        {t('Computers')} <ChevronDown size={16} class="chev" />
      </summary>
      <div class="box-body">
        {computers.list.map((c) => (
          <div key={c.id} class="setting computer">
            <span>
              {c.via === 'local' ? t('This computer') : c.name}
              <small class="muted">{c.via === 'local' ? c.name : VIA[c.via]}</small>
            </span>
            {c.id === computers.current ? (
              <span class="muted">{t('Connected')}</span>
            ) : (
              <button class="ghost small" onClick={() => desktop!.openComputer!(c.id)}>
                {t('Switch')}
              </button>
            )}
            {c.via !== 'local' && (
              <button class="icon-btn" title={t('Remove from this app')} onClick={() => forget(c)}>
                <Trash2 size={14} />
              </button>
            )}
          </div>
        ))}
        <PairComputer />
        <div class="setting run-here">
          <span>
            {t('Run Savor on this computer')}
            <small class="muted">{t('Off: the app starts no Savor here and is only a client of the computers paired with it.')}</small>
          </span>
          <button class={`switch ${computers.server ? 'on' : ''}`} role="switch" aria-checked={computers.server} onClick={() => desktop!.setServer!(!computers.server).then(load)}>
            <i />
          </button>
        </div>
      </div>
    </details>
  )
}

// Pairing the desktop app with another computer: its pairing link opens in the window, and its page pairs.
function PairComputer() {
  const [open, setOpen] = useState(false)
  const [link, setLink] = useState('')
  const [error, setError] = useState('')
  if (!open)
    return (
      <button class="setting" onClick={() => setOpen(true)}>
        <span>{t('Pair another computer')}</span>
        <ChevronRight size={15} />
      </button>
    )
  const pair = async (e: Event) => {
    e.preventDefault()
    if (!(await desktop!.pairComputer!(link))) setError(t('That is not a Savor pairing link.'))
  }
  return (
    <form class="form pair-computer" onSubmit={pair}>
      <label>
        {t('Pairing link')}
        <small class="muted">{t('Open Savor on the other computer, go to Devices & remote access → Pair a device, and copy the link.')}</small>
        <input autoFocus value={link} onInput={(e) => setLink(e.currentTarget.value)} placeholder="https://…/#/pair/…" />
      </label>
      {error && <div class="error-text">{error}</div>}
      <button class="primary" disabled={!link.trim()}>
        {t('Pair')}
      </button>
    </form>
  )
}

// On a page that can't go on (its computer is offline or let this app go), the desktop app offers its other computers.
// The page of a pairing link only switches, it can't pair another.
export function DesktopSwitch({ pair = true }: { pair?: boolean }) {
  const [computers] = useDesktopComputers()
  if (!computers) return null
  return (
    <>
      {computers.list
        .filter((c) => c.id !== computers.current)
        .map((c) => (
          <button key={c.id} class="ghost" onClick={() => desktop!.openComputer!(c.id)}>
            {t('Switch to {host}', { host: c.via === 'local' ? t('This computer') : c.name })}
          </button>
        ))}
      {pair && <PairComputer />}
    </>
  )
}

function ServerUpdate({ me }: { me: Me }) {
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async () => {
    setBusy(true)
    setStatus(t('checking…'))
    try {
      const { version } = await api('GET', '/server-update')
      if (!version) return setStatus(t('up to date'))
      if (!confirm(t('Update {host} from {current} to {version} and restart the server? This app will reconnect automatically.', { host: me.host, current: me.version, version }))) return setStatus('')
      setStatus(t('Verifying the release. Waiting for the server to restart…'))
      await api('POST', '/server-update', { version }).catch((e) => {
        if (e.message !== t('Connection lost')) throw e
        setStatus(t('Update status unknown. Waiting for the server to reconnect…'))
      })
      // A new daemon version reloads the UI on reconnect. Keep a way back if startup fails.
      await new Promise((resolve) => setTimeout(resolve, 60000))
      setStatus(t('Check the server console. The previous image is Savor.AppImage.previous.'))
    } catch (e) {
      setStatus(tx((e as Error).message))
    } finally {
      setBusy(false)
    }
  }
  return <div class="box row-item">
    <div><b>{me.host}</b><small class="muted">Savor {me.version}{status && ` · ${status}`}</small></div>
    <button class="ghost small" disabled={busy} onClick={run}>{t('Update server')}</button>
  </div>
}

// Savor has no accounts: this is the computer it runs on, or on a paired device, that device.
export function AccountDialog({ me, project, agents, toggleAwake, open, onClose }: { me: Me; project?: Project; agents: boolean; toggleAwake: () => void; open: (what: 'feedback' | 'setup' | 'shortcuts') => void; onClose: () => void }) {
  const local = me.origin === 'local'
  const prefs = usePrefs()
  const [canNotify, notifyOn, toggleNotify] = useNotificationToggle(!local)
  const [update, setUpdate] = useState('')
  const [app, setApp] = useState<{ platform: string; version: string } | null>(null)
  useEffect(() => { desktop?.appInfo?.().then(setApp) }, [])
  const mac = app?.platform === 'darwin'
  const [available, setAvailable] = useState<string | null>(null)
  const [updating, setUpdating] = useState(false)
  const checkUpdate = async () => {
    setUpdating(true)
    setUpdate(t('checking…'))
    const version = await desktop!.checkForUpdates().catch(() => undefined)
    setUpdate(version ? t('{version} is available', { version }) : version === null ? t('up to date') : mac && !local ? t('Mac update failed. Check the installed version and use client-only mode.') : t('could not check for updates'))
    setUpdating(false)
    setAvailable(version ?? null)
  }
  const installUpdate = () => {
    setUpdate(t('installing, Savor restarts…'))
    setUpdating(true)
    desktop!.installUpdate(available!).then((ok) => {
      if (ok === false) setUpdate('')
    }).catch(() => setUpdate(mac ? t('Mac update failed. Check the installed version and use client-only mode.') : t('could not install the update'))).finally(() => setUpdating(false))
  }
  const forget = () => confirm(t('Forget this computer on this device? You will need to pair again.')) && forgetProfile().then(() => location.replace('/'))
  const narrow = useNarrow()
  const [section, setSection] = useState(agents ? 'agents' : '')
  const [search, setSearch] = useState('')
  const active = section || (narrow ? '' : 'general')
  const appSettings = t('App settings')
  const computer = local ? t('This computer') : me.host
  const topics = [
    { id: 'general', group: appSettings, icon: Settings2, name: t('General'), terms: [t('Notifications'), t('Bug button'), t('Layout'), t('Free windows'), t('Check for updates'), t('Computers'), t('Keep this computer awake'), t('First launch'), t('Let another device in')] },
    { id: 'appearance', group: appSettings, icon: Palette, name: t('Appearance'), terms: [t('Language'), t('Light'), t('Dark'), t('Messages'), t('Conversations')] },
    { id: 'shortcuts', group: appSettings, icon: Keyboard, name: t('Keyboard shortcuts'), terms: [] },
    { id: 'community', group: appSettings, icon: MessageSquare, name: t('Community'), terms: [t('Send feedback'), t('Report an issue')] },
    { id: 'agents', group: computer, icon: Bot, name: t('Agents'), terms: [t('Default agent'), t('Permissions'), t('Model'), t('Switch agents at usage limits'), ...Object.values(PROVIDER_NAMES)] },
    { id: 'voice', group: computer, icon: Mic, name: t('Voice input'), terms: [t('Model')], hidden: !local },
    { id: 'devices', group: computer, icon: Smartphone, name: t('Devices & remote access'), terms: [t('Pair a device'), t('Show QR code'), t('Relay'), t('Pair your phone'), t('Shortcut token'), t('Terminal')], hidden: !local },
    { id: 'settings', group: project?.name, icon: SlidersHorizontal, name: t('Project settings'), terms: [t('Role & instructions'), t('Worktree setup'), t('Default agent')] },
    { id: 'github', group: project?.name, icon: GitBranch, name: t('GitHub'), terms: [t('Issues'), t('Pull requests')], hidden: !!project?.type },
  ]
  const words = search.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const shown = topics.filter((item) => item.group && !item.hidden && words.every((word) => [item.group, item.name, ...item.terms].join(' ').toLowerCase().includes(word)))
  const title = topics.find((item) => item.id === active)?.name
  const choose = (id: string) => {
    if (id === 'shortcuts') return open('shortcuts')
    if (id === 'settings' || id === 'github') {
      onClose()
      return go(`/p/${project!.id}/${id}`)
    }
    setSection(id)
    setSearch('')
  }
  return (
    <div class="overlay" onClick={onClose}>
      <div class="dialog account-dialog" role="dialog" aria-label={t('Settings')} onClick={(e) => e.stopPropagation()}>
        <header class="dialog-head">
          {narrow && active && <button class="icon-btn" title={t('Back')} onClick={() => setSection('')}><ChevronLeft size={17} /></button>}
          <div class="dialog-title"><b>{active && narrow ? title : t('Settings')}</b></div>
          <small class="muted">{me.host}</small>
          <button class="icon-btn" title={t('Close')} onClick={onClose}><X size={16} /></button>
        </header>
        <div class="settings-split">
          {(!narrow || !active) && (
            <nav class="settings-nav" aria-label={t('Settings')}>
              <label><Search size={15} /><input type="search" placeholder={t('Search settings')} value={search} onInput={(e) => setSearch(e.currentTarget.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && shown.length === 1) choose(shown[0].id) }} /></label>
              {!shown.length && <p class="muted">{t('No matches')}</p>}
              {shown.map(({ id, name, icon: Icon, group }, i) => (
                <div key={id}>
                  {group !== shown[i - 1]?.group && <small class="muted">{group}</small>}
                  <button aria-current={active === id ? 'page' : undefined} onClick={() => choose(id)}>
                    <Icon size={16} /><span>{name}</span>
                    {(id === 'github' || id === 'settings') ? <ArrowUpRight size={14} /> : narrow && <ChevronRight size={15} />}
                  </button>
                </div>
              ))}
            </nav>
          )}
          {active && <div key={active} class="dialog-body">
            {!narrow && active !== 'devices' && <h1>{title}</h1>}
            {active === 'general' && <>
              {local ? (
                <div class="box row-item">
                  <span class="account">S</span>
                  <div>
                    <b>{me.host}</b>
                    <small class="muted">
                      Savor {me.version}
                      {update && ` · ${update}`}
                    </small>
                  </div>
                  {desktop && (
                    <button class="ghost small" onClick={available ? installUpdate : checkUpdate}>
                      {available ? t('Install and restart') : t('Check for updates')}
                    </button>
                  )}
                </div>
              ) : (
                <div class="box row-item">
                  <span class="tile">{desktop ? <Laptop size={17} /> : <Smartphone size={17} />}</span>
                  <div>
                    <b>{me.device}</b>
                    <small class="muted">
                      {t('Remote device · connected to {host}', { host: me.host })}
                      {loadProfile() ? ` ${t('via relay')}` : ''}
                      {me.expiresAt && ` · ${t('access until {time}', { time: new Date(me.expiresAt).toLocaleString() })}`}
                      {me.pairingId && desktop && ` · ${t('Pairing ID')} ${me.pairingId}`}
                      {me.primaryRoot && ` · ${t('Primary client')} · ${me.primaryRoot}`}
                      {!me.serverUpdate && ` · Savor ${me.version}`}
                      {!app && update && ` · ${update}`}
                    </small>
                  </div>
                  {desktop && !desktop.appInfo && (
                    <button class="ghost small" title={t('Updates this app, not {host}', { host: me.host })} onClick={available ? installUpdate : checkUpdate}>
                      {available ? t('Install and restart') : t('Check for updates')}
                    </button>
                  )}
                </div>
              )}
              {!local && app && <div class="box row-item">
                <div><b>{mac ? 'Mac' : t('This app')}</b><small class="muted">Savor {app.version}{update && ` · ${update}`}</small></div>
                <button class="ghost small" disabled={updating} onClick={available ? installUpdate : checkUpdate}>
                  {available ? t('Install and restart') : mac ? t('Update Mac') : t('Check for updates')}
                </button>
              </div>}
              {me.serverUpdate && <ServerUpdate me={me} />}
              {desktop?.computers ? <DesktopComputers /> : !local && loadProfile() && <Computers />}
              {me.approver && <LetDeviceIn />}
              <div class="box box-body">
                {local && (
                  <div class="setting">
                    <span>{t('Keep this computer awake')}</span>
                    <button class={`switch ${me.awake ? 'on' : ''}`} role="switch" aria-checked={me.awake} onClick={toggleAwake}>
                      <i />
                    </button>
                  </div>
                )}
                {local && <UpdateSettings />}
                {canNotify && (
                  <div class="setting">
                    <span>{t('Notifications')}</span>
                    <button class={`switch ${notifyOn ? 'on' : ''}`} role="switch" aria-checked={notifyOn} onClick={toggleNotify}>
                      <i />
                    </button>
                  </div>
                )}
                {local && <PushDelay />}
                <div class="setting">
                  <span>
                    {t('Bug button')}
                    <small class="muted">{t('Reports a bug with a screenshot of the screen')}</small>
                  </span>
                  <button class={`switch ${prefs.bugButton ? 'on' : ''}`} role="switch" aria-checked={prefs.bugButton} onClick={() => setPrefs({ bugButton: !prefs.bugButton })}>
                    <i />
                  </button>
                </div>
                <div class="setting wide-only">
                  <span>
                    {t('Free windows')}
                    <small class="muted">{t('Expert mode: move and resize panels anywhere, they may overlap')}</small>
                  </span>
                  <button class={`switch ${prefs.freeWindows ? 'on' : ''}`} role="switch" aria-checked={prefs.freeWindows} onClick={() => setPrefs({ freeWindows: !prefs.freeWindows })}>
                    <i />
                  </button>
                </div>
                <div class="setting wide-only">
                  <span>
                    {t('Layout')}
                    <small class="muted">{t('Puts every panel back in its place and size')}</small>
                  </span>
                  <button class="ghost" disabled={!prefs.layout && !prefs.windows} onClick={resetLayout}>
                    {t('Reset')}
                  </button>
                </div>
              </div>
              {local && <button class="box row-item" onClick={() => open('setup')}>
                <span class="tile"><Laptop size={16} /></span>
                <div><b>{t('First launch')}</b><small class="muted">{t('Agents, project and phone')}</small></div>
                <ChevronRight size={15} />
              </button>}
            </>}
            {active === 'appearance' && <AppearanceMenu />}
            {active === 'agents' && <Agents local={local} cloud={local && !!me.cloud} />}
            {active === 'voice' && local && <VoiceInput />}
            {active === 'devices' && local && <Devices />}
            {active === 'community' && <div class="box box-body">
              <button class="ghost wide" onClick={() => open('feedback')}>
                <MessageSquare size={15} /> {t('Send feedback')}
              </button>
              <label class="check wide-only">
                <input type="checkbox" checked={prefs.feedbackButton} onChange={(e) => setPrefs({ feedbackButton: e.currentTarget.checked })} /> {t('Show feedback in toolbar')}
              </label>
              <div class="row">
                <a class="ghost" href={REPO} target="_blank" rel="noreferrer">
                  {t('GitHub')} <ArrowUpRight size={14} />
                </a>
                <a class="ghost" href={`${REPO}/issues`} target="_blank" rel="noreferrer">
                  {t('Report an issue')} <ArrowUpRight size={14} />
                </a>
              </div>
            </div>}
          </div>}
        </div>
        <footer class="dialog-foot">
          <PleasanceFooter />
          <div class="row">
            {loadProfile() && !desktop?.computers && (
              <button class="ghost danger" onClick={forget}>
                {t('Forget this computer')}
              </button>
            )}
            <button class="primary" onClick={onClose}>
              {t('Done')}
            </button>
          </div>
        </footer>
      </div>
    </div>
  )
}
