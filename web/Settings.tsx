import { useEffect, useRef, useState } from 'preact/hooks'
import { Download, Smartphone, Trash2, X } from 'lucide-preact'
import { agentFor, api, desktop, formatDay, go, PROVIDER_NAMES, DEFAULT_PROVIDERS, useApi, useAgents, type ImportableSession, type Me, type Project, type Thread } from './api'
import { loadProfiles, pairThroughRelay, probePairing, switchProfile } from './transport'
import { parsePairingLink, scanQrCode } from './native'
import { TEMPLATES } from './templates'
import { DesktopSwitch } from './Account'
import { lang, plural, t, tx } from './i18n'

const TINTS = ['#b5654a', '#8b6bc7', '#3f9a78', '#c59a3d', '#c8577a', '#4a9bb8', '#7a8794']

export function Settings({ project, me }: { project: Project; me: Me }) {
  const manage = me.origin === 'local' || (me.primaryRoot && project.path.startsWith(me.primaryRoot + '/'))
  const [draft, setDraft] = useState({ name: project.name, tint: project.tint, verbosity: project.verbosity, paused: project.paused, agent: project.agent, worktreeSetup: project.worktreeSetup, type: project.type ?? '' })
  const [role, setRole] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const agents = useAgents()
  useEffect(() => void api<{ role: string }>('GET', `/projects/${project.id}/role`).then((r) => setRole(r.role)), [project.id])
  const set = (patch: Partial<typeof draft>) => {
    setSaved(false)
    setDraft({ ...draft, ...patch })
  }

  const save = async (e: Event) => {
    e.preventDefault()
    try {
      await api('PATCH', `/projects/${project.id}`, { ...draft, role })
      setError('')
      setSaved(true)
    } catch (err) {
      setError((err as Error).message)
    }
  }
  const remove = async () => {
    if (!confirm(t('Remove {name} from Savor? Files stay on disk.', { name: project.name }))) return
    try {
      await api('DELETE', `/projects/${project.id}` + (me.primaryRoot ? '?confirm=' + encodeURIComponent(project.path) : ''))
      go('/')
    } catch (e) {
      setError(tx((e as Error).message))
    }
  }

  return (
    <div class="page">
      <form class="form" onSubmit={save}>
        <h1>{t('Project settings')}</h1>
        <p class="muted mono">{project.path}</p>
        <label>
          {t('Name')}
          <input value={draft.name} onInput={(e) => set({ name: e.currentTarget.value })} />
        </label>
        <div>
          <div class="field-label">{t('Color')}</div>
          <div class="swatches">
            {TINTS.map((t) => (
              <button type="button" key={t} class={`swatch ${draft.tint === t ? 'selected' : ''}`} style={{ background: t }} onClick={() => set({ tint: t })} aria-label={t} />
            ))}
          </div>
        </div>
        <label>
          {t('Type')} <small class="muted">{t('adds the type\'s own tab: Export for academic writing, Today for a Kontor')}</small>
          <select value={draft.type} onChange={(e) => set({ type: e.currentTarget.value })}>
            <option value="">{t('Code')}</option>
            {TEMPLATES.map((tpl) => (
              <option key={tpl.slug} value={tpl.slug}>
                {t(tpl.title)}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('Role & instructions')} <small class="muted">{t('ROLE.md — every agent in this project gets this')}</small>
          <textarea rows={8} value={role ?? ''} placeholder={t('e.g. You are the engineer for a small bakery\'s ordering app. Keep the UI in German.')} onInput={(e) => (setSaved(false), setRole(e.currentTarget.value))} />
        </label>
        <label>
          {t('Worktree setup')} <small class="muted">{t('runs in every new worktree before the agent starts; gitignored files named in .worktreeinclude, such as .env, are copied over first')}</small>
          <textarea class="mono" rows={2} value={draft.worktreeSetup} placeholder={t('e.g. npm install')} onInput={(e) => set({ worktreeSetup: e.currentTarget.value })} />
        </label>
        <div class="row wide">
          <label>
            {t('Agent verbosity')}
            <select value={draft.verbosity} onChange={(e) => set({ verbosity: e.currentTarget.value as Project['verbosity'] })}>
              <option value="low">{t('Low — just results')}</option>
              <option value="medium">{t('Medium')}</option>
              <option value="high">{t('High — explain everything')}</option>
            </select>
          </label>
          <label>
            {t('Default agent')}
            <select
              value={draft.agent.provider}
              onChange={(e) => {
                const id = e.currentTarget.value
                set({ agent: agentFor(id, agents?.find((a) => a.id === id)) })
              }}
            >
              {DEFAULT_PROVIDERS.map(([id, name]) => {
                const info = agents?.find((a) => a.id === id)
                return (
                  <option key={id} value={id}>
                    {name}
                    {info && !info.installed ? t(' (not installed)') : ''}
                  </option>
                )
              })}
            </select>
          </label>
        </div>
        <label class="check">
          <input type="checkbox" checked={draft.paused} onChange={(e) => set({ paused: e.currentTarget.checked })} /> {t('Pause project — scheduled workflows don\'t run')}
        </label>
        <div class="row">
          <button class="primary" type="submit">
            {t('Save')}
          </button>
          {saved && <span class="muted">{t('Saved.')}</span>}
          {error && <span class="error-text">{error}</span>}
          <span class="spacer" />
          {manage && <button type="button" class="ghost danger" onClick={remove}>
            {t('Remove project')}
          </button>}
        </div>
      </form>
      {manage && <MoveSection project={project} />}
      {me.origin === 'local' && <ImportSection project={project} />}
    </div>
  )
}

interface MovePlan { from: string; to: string; mode: 'move' | 'relink'; blockers: string[]; processes: { pid: number; command: string }[]; symlink: boolean; claudeSessions: number; worktrees: number; leaves: boolean }


// Renaming or moving the folder, archiving it, or pointing the project at the place it already moved to.
function MoveSection({ project }: { project: Project }) {
  const [target, setTarget] = useState(project.path)
  const [plan, setPlan] = useState<MovePlan | null>(null)
  const [link, setLink] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')
  const parent = project.path.slice(0, project.path.lastIndexOf('/'))
  const archived = parent.endsWith('/_archive')
  const check = async (to: string) => {
    setTarget(to)
    setDone('')
    setError('')
    try {
      setPlan(await api<MovePlan>('POST', `/projects/${project.id}/move`, { path: to, dryRun: true }))
    } catch (e) {
      setPlan(null)
      setError(tx((e as Error).message))
    }
  }
  const run = async () => {
    setBusy(true)
    try {
      const moved = await api<Project>('POST', `/projects/${project.id}/move`, { path: plan!.to, from: plan!.from, link, force: plan!.processes.length > 0 })
      if (plan!.leaves) return go('/')
      setDone(t('The project is now at {path}.', { path: moved.path }))
      setTarget(moved.path)
      setPlan(null)
      setError('')
    } catch (e) {
      setError(tx((e as Error).message))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="form move-section">
      <h2>{t('Move folder')}</h2>
      <p class="muted">{t('Rename or move the project folder, or point the project at the place it already moved to. Conversations, worktrees and Claude Code sessions come along.')}</p>
      <form class="row" onSubmit={(e) => (e.preventDefault(), check(target))}>
        <input class="mono" value={target} onInput={(e) => (setPlan(null), setTarget(e.currentTarget.value))} aria-label={t('New path')} />
        <button type="submit" class="ghost" disabled={!target.trim() || target === project.path}>
          {t('Check')}
        </button>
        {!archived && (
          <button type="button" class="ghost" onClick={() => check(`${parent}/_archive/${project.path.slice(parent.length + 1)}`)}>
            {t('Archive')}
          </button>
        )}
      </form>
      {error && <p class="error-text">{error}</p>}
      {done && <p class="muted">{done}</p>}
      {plan && (
        <div class="move-plan">
          <p>
            {plan.mode === 'move' ? t('Moves the folder to {path}.', { path: plan.to }) : t('{path} already is this folder: the project points there.', { path: plan.to })}
            {plan.claudeSessions > 0 && ` ${plural(plan.claudeSessions, '{n} Claude Code session moves along.', '{n} Claude Code sessions move along.')}`}
            {plan.worktrees > 0 && ` ${plural(plan.worktrees, '{n} worktree gets repaired.', '{n} worktrees get repaired.')}`} {t('Savor\'s terminals of this project close.')}
            {plan.leaves && ` ${t('The project then leaves Savor\'s list. Its folder and conversations stay; adding the folder again brings it back.')}`}
          </p>
          {plan.blockers.map((b) => (
            <p key={b} class="error-text">
              {b}
            </p>
          ))}
          {plan.processes.length > 0 && (
            <div>
              <p class="warning-text">{t('Processes outside Savor work in the folder. They keep running in the old place:')}</p>
              <pre class="mono small">{plan.processes.map((p) => `${p.pid}  ${p.command}`).join('\n')}</pre>
            </div>
          )}
          {(plan.mode === 'move' || plan.symlink) && (
            <label class="check">
              <input type="checkbox" checked={link} onChange={(e) => setLink(e.currentTarget.checked)} /> {plan.mode === 'move' ? t('Leave a symlink at the old path') : t('Keep the symlink {path}', { path: plan.from })}
            </label>
          )}
          {!plan.blockers.length && (
            <div class="row">
              <button type="button" class="primary" disabled={busy} onClick={run}>
                {busy ? t('Moving…') : plan.processes.length ? t('Move anyway') : plan.mode === 'move' ? t('Move') : t('Point here')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Conversations from Claude Code and Codex sessions that ran in this folder outside Savor.
function ImportSection({ project }: { project: Project }) {
  const [open, setOpen] = useState(false)
  return (
    <div class="form">
      <h2>{t('Import conversations')}</h2>
      <p class="muted">{t('Claude Code and Codex keep transcripts of the sessions you ran in this folder. Bring them in as conversations; they continue with the same agent session.')}</p>
      <div class="row">
        <button type="button" class="ghost" onClick={() => setOpen(true)}>
          <Download size={14} /> {t('Import conversations…')}
        </button>
      </div>
      {open && <ImportDialog project={project} onClose={() => setOpen(false)} />}
    </div>
  )
}

function ImportDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [sessions, setSessions] = useState<ImportableSession[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<Thread[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    api<ImportableSession[]>('GET', `/projects/${project.id}/import`).then(
      (list) => {
        setSessions(list)
        setChosen(new Set(list.filter((s) => !s.imported).map((s) => s.id)))
      },
      (e: Error) => setError(e.message),
    )
  }, [])
  const toggle = (id: string) => setChosen((c) => {
    const next = new Set(c)
    next.has(id) ? next.delete(id) : next.add(id)
    return next
  })
  const run = async () => {
    setBusy(true)
    try {
      setDone(await api<Thread[]>('POST', `/projects/${project.id}/import`, { sessions: sessions!.filter((s) => chosen.has(s.id)).map(({ provider, id }) => ({ provider, id })) }))
      setError('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="overlay" onClick={onClose}>
      <div class="dialog import-dialog" onClick={(e) => e.stopPropagation()}>
        <header class="dialog-head">
          <Download size={18} />
          <div class="dialog-title">
            <b>{t('Import conversations')}</b>
            <small class="muted">{t('Sessions that ran in {path}', { path: project.path })}</small>
          </div>
          <button class="icon-btn" title={t('Close')} onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <div class="dialog-body">
          {error && <div class="error-text pad">{error}</div>}
          {done ? (
            <p class="pad">
              {plural(done.length, 'Imported {n} conversation.', 'Imported {n} conversations.')}{' '}
              <a class="link" href={`#/p/${project.id}`} onClick={onClose}>
                {t('Open conversations')}
              </a>
            </p>
          ) : sessions === null ? (
            <p class="muted pad">{t('Looking for sessions…')}</p>
          ) : !sessions.length ? (
            <p class="muted pad">{t('No Claude Code or Codex sessions found for this folder.')}</p>
          ) : (
            sessions.map((s) => (
              <label key={s.id} class={`import-row ${s.imported ? 'done' : ''}`}>
                <input type="checkbox" disabled={s.imported} checked={!s.imported && chosen.has(s.id)} onChange={() => toggle(s.id)} />
                <span class="import-title">{s.title}</span>
                <span class="muted small">
                  {PROVIDER_NAMES[s.provider]} · {formatDay(s.startedAt)} · {plural(s.messages, '{n} message', '{n} messages')}
                  {s.imported ? t(' · imported') : ''}
                </span>
              </label>
            ))
          )}
        </div>
        {!done && sessions?.length ? (
          <footer class="dialog-foot">
            <span class="muted small">{t('{n} selected', { n: chosen.size })}</span>
            <button class="primary" disabled={!chosen.size || busy} onClick={run}>
              {busy ? t('Importing…') : t('Import {n}', { n: chosen.size })}
            </button>
          </footer>
        ) : null}
      </div>
    </div>
  )
}

export interface DeviceRow { id: string; name: string; via: 'lan' | 'relay'; terminal?: boolean; approver?: boolean; expiresAt?: string; addedBy?: string | null; createdAt: string; lastSeenAt: string | null }
export interface Pairing { code: string; url: string; relayUrl: string | null; expiresAt: string }

export function PairingCode({ pairing }: { pairing: Pairing }) {
  const link = pairing.relayUrl ?? pairing.url
  const [qr, setQr] = useState('')
  useEffect(() => {
    let current = true
    import('qrcode-generator').then(({ default: qrcode }) => {
      const q = qrcode(0, 'M')
      q.addData(link)
      q.make()
      if (current) setQr(q.createSvgTag({ cellSize: 5, margin: 2, scalable: true }))
    })
    return () => void (current = false)
  }, [link])
  return (
    <div class="pairing">
      <div class="qr" dangerouslySetInnerHTML={{ __html: qr }} />
      <div>
        <p>{t('Scan the code, or open this link on the device:')}</p>
        <p class="mono">{link}</p>
        <p>
          {t('Code:')} <b class="mono">{pairing.code}</b> · {t('valid until {time}', { time: new Date(pairing.expiresAt).toLocaleTimeString() })}
        </p>
      </div>
    </div>
  )
}

// A device let in from afar, with when its time is up and who let it in.
const temporary = (d: DeviceRow) =>
  d.addedBy ? t('in until {time}, let in by {name}', { time: new Date(d.expiresAt!).toLocaleString(), name: d.addedBy }) : t('in until {time}', { time: new Date(d.expiresAt!).toLocaleString() })
interface RelayState { url: string | null; enabled: boolean; state: 'off' | 'connecting' | 'online' | 'error'; error?: string; id?: string }

const RELAY_LABEL = { off: t('Off'), connecting: t('Connecting…'), online: t('Connected'), error: t('Not connected') }


export function PairDevice({ devices }: { devices?: DeviceRow[] }) {
  const form = useRef<HTMLDivElement>(null)
  const [relay, , loadError] = useApi<RelayState>('/relay', (e) => e.type === 'devices')
  const [address, reload, addressError] = useApi<{ url: string | null; fallback: string }>('/devices/address', () => false)
  const [direct, setDirect] = useState(false)
  const [draft, setDraft] = useState<string>()
  const [pairing, setPairing] = useState<Pairing>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const node = pairing ? form.current?.querySelector('.pairing') : form.current
    node?.scrollIntoView({ block: 'nearest' })
  }, [!!relay && !!address, direct, pairing])
  useEffect(() => setPairing(undefined), [devices?.length, relay?.url, relay?.state, address?.url])
  useEffect(() => {
    if (!pairing) return
    const id = setTimeout(() => setPairing(undefined), Date.parse(pairing.expiresAt) - Date.now())
    return () => clearTimeout(id)
  }, [pairing])
  if (loadError || addressError) return <div class="error-text">{tx((loadError ?? addressError)!.message)}</div>
  if (!relay || !address) return <small>{t('Looking…')}</small>
  const saved = (direct ? address.url : relay.url) ?? ''
  const url = draft ?? saved
  const changed = url !== saved
  const target = URL.parse(url || address.fallback)
  const reachable = target && /^https?:$/.test(target.protocol) && !target.username && !target.password && !target.hash && !target.search
    && !/^(?:localhost\.?|127\..*|0\.0\.0\.0|\[::1?\])$/.test(target.hostname)
  const run = async (action: 'connect' | 'off' | 'save' | 'pair') => {
    setBusy(true)
    setPairing(undefined)
    setError('')
    try {
      if (action === 'pair') {
        const code = await api<Pairing>('POST', '/devices/pairing')
        if (!direct && !code.relayUrl) setError(t('Not connected'))
        else setPairing(direct ? { ...code, relayUrl: null } : code)
      } else {
        if (action === 'save') {
          await api('PUT', '/devices/address', { url })
          await reload()
        } else await api('PUT', '/relay', { url, enabled: action === 'connect' })
        setDraft(undefined)
      }
    } catch (e) {
      setError(tx((e as Error).message))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="pair-device" ref={form}>
      <div class="segmented">
        {[t('Via relay'), t('Direct')].map((label, i) => (
          <button key={i} disabled={busy} class={direct === !!i ? 'selected' : ''} aria-pressed={direct === !!i} onClick={() => {
            setDirect(!!i)
            setDraft(undefined)
            setPairing(undefined)
            setError('')
          }}>{label}</button>
        ))}
      </div>
      <small class="muted">{direct
        ? t('Without a relay, the device has to reach this computer directly: same network, or a VPN such as Tailscale.')
        : t('Use a relay you trust, or enter your own relay URL.')}</small>
      <label>
        {direct ? t('Address of this computer for paired devices') : t('Relay URL')}
        {direct && <small class="muted">{t('e.g. the HTTPS address {command} gives it, or its LAN address with Savor started as SAVOR_HOST=0.0.0.0', { command: `tailscale serve ${new URL(address.fallback).port}` })}</small>}
        <input disabled={busy || (!direct && relay.enabled)} placeholder={direct ? address.fallback : 'https://relay.example.com'} value={url} onInput={(e) => {
          setDraft(e.currentTarget.value)
          setPairing(undefined)
        }} />
      </label>
      <div class="row">
        {direct ? changed && <button class="ghost" disabled={busy} onClick={() => run('save')}>{t('Save')}</button> : (
          <>
            <button class="ghost" disabled={busy || !url.trim()} onClick={() => run(relay.enabled ? 'off' : 'connect')}>{relay.enabled ? t('Turn off') : t('Connect')}</button>
            <span class={`relay-state ${relay.state}`}><i />{RELAY_LABEL[relay.state]}{relay.state === 'error' && relay.error && ` · ${relay.error}`}</span>
          </>
        )}
        {direct && !reachable && <small class="muted">{t('Enter an address this phone can reach instead of localhost.')}</small>}
        {!changed && (direct ? reachable : relay.state === 'online') && (
          <button class="primary" disabled={busy || !devices} onClick={() => run('pair')}><Smartphone size={15} />{t('Show QR code')}</button>
        )}
      </div>
      {error && <div class="error-text">{error}</div>}
      {pairing && <PairingCode pairing={pairing} />}
    </div>
  )
}

export function Devices() {
  const [devices] = useApi<DeviceRow[]>('/devices', (e) => e.type === 'devices')
  const [error, setError] = useState('')
  const [shortcutName, setShortcutName] = useState(t('iPhone shortcut'))
  const [shortcutToken, setShortcutToken] = useState<string | null>(null)
  const [creatingToken, setCreatingToken] = useState(false)
  const revoke = (d: DeviceRow) => confirm(t('Revoke access for {name}?', { name: d.name })) && api('DELETE', `/devices/${d.id}`)
  const createToken = async () => {
    setCreatingToken(true)
    try {
      setShortcutToken((await api('POST', '/devices/token', { name: shortcutName })).token)
      setError('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setCreatingToken(false)
    }
  }
  return (
    <div class="page">
      <div class="form">
        <h1>{t('Devices & remote access')}</h1>
        <p class="muted">{t('Pair your phone or another computer to use Savor remotely. Requests from paired devices are marked as remote, and agents treat them with extra care.')}</p>
        <h2>{t('Pair a device')}</h2>
        <PairDevice devices={devices} />
        <details>
          <summary>{t('Relay')}</summary>
          <p class="muted">{t('A relay lets paired devices reach this computer from anywhere, without a VPN or open ports. Traffic is end-to-end encrypted between the device and this computer; the relay only forwards ciphertext. The relay does serve the web app, so use one you trust or run your own')} (<code>npm run relay</code>).</p>
        </details>
        {error && <div class="error-text">{error}</div>}
        <h2>{t('Shortcut token')}</h2>
        <p class="muted">{t('For iOS Shortcuts or other HTTP clients that reach this computer directly over your network or VPN. The token has the same access as a paired device. Revoke it in the device list below.')}</p>
        {shortcutToken ? (
          <div class="pairing">
            <div>
              <p>{t('Copy this Cookie header into your shortcut. It is shown only here, until you dismiss it or leave this page.')}</p>
              <input aria-label={t('Shortcut Cookie header')} class="mono" readOnly value={`savor_device=${shortcutToken}`} onFocus={(e) => e.currentTarget.select()} />
              <button class="ghost" onClick={() => setShortcutToken(null)}>{t('Done')}</button>
            </div>
          </div>
        ) : (
          <div class="row wide">
            <label>
              {t('Shortcut name')}
              <input value={shortcutName} onInput={(e) => setShortcutName(e.currentTarget.value)} />
            </label>
            <button class="primary" disabled={creatingToken || !shortcutName.trim()} onClick={createToken}>{t('Create token')}</button>
          </div>
        )}

        <h2>{t('Paired devices')}</h2>
        <p class="muted">
          {t('The terminal is a shell on this computer. A device you allow it can open one in every project folder and worktree and run any command as you. Turning it off or revoking the device ends its terminals right away.')}
        </p>
        <p class="muted">
          {t('A device that may let others in shows pairing codes itself and allows the devices that use them, for an hour, 12 hours or 7 days. Those get neither the terminal nor this right, and their access ends on its own.')}
        </p>
        {devices && !devices.length && <p class="muted">{t('None yet.')}</p>}
        {devices?.map((d) => (
          <div key={d.id} class="device">
            <Smartphone size={18} />
            <div>
              <b>{d.name}</b>
              <small class="muted">
                {d.via === 'relay' ? t('Via relay') : t('Direct')} · {t('paired {when}', { when: new Date(d.createdAt).toLocaleDateString() })} · {t('last seen {when}', { when: d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : t('never') })}
                {d.expiresAt && ` · ${temporary(d)}`}
              </small>
            </div>
            {!d.expiresAt && (
              <>
                <label class="check">
                  <input type="checkbox" checked={!!d.terminal} onChange={(e) => api('PATCH', `/devices/${d.id}`, { terminal: e.currentTarget.checked })} /> {t('Terminal')}
                </label>
                <label class="check">
                  <input type="checkbox" checked={!!d.approver} onChange={(e) => api('PATCH', `/devices/${d.id}`, { approver: e.currentTarget.checked })} /> {t('Lets devices in')}
                </label>
              </>
            )}
            <button class="ghost danger" onClick={() => revoke(d)}>
              <Trash2 size={14} /> {t('Revoke')}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

const spaced = (check: string) => `${check.slice(0, 3)} ${check.slice(3)}`

// A device with a valid code waits until it is allowed here. Both show the same number, so a request
// from someone else who got hold of the code stands out. On a device that lets others in (`host` set),
// the requests are those its own codes brought in, and it picks how long the new device may stay.
export function PairingRequests({ host }: { host?: string }) {
  const [requests] = useApi<{ id: string; name: string; via: 'relay' | 'lan'; check: string }[]>('/devices/requests', (e) => e.type === 'devices')
  const [hours, setHours] = useState(12)
  const request = requests?.[0]
  if (!request) return null
  const decide = (approve: boolean) => api('POST', `/devices/requests/${request.id}`, { approve, ...(host && approve && { hours }) }).catch(() => {})
  return (
    <div class="overlay">
      <div class="dialog pick-dialog pairing-request">
        <header class="dialog-head">
          <Smartphone size={18} />
          <div class="dialog-title">
            <b>{t('Allow “{name}”?', { name: request.name })}</b>
          </div>
        </header>
        <div class="dialog-body">
          <p>
            {host
              ? t('A device wants to use Savor on {host}. Only allow it if you just paired it and it shows this number:', { host })
              : request.via === 'relay'
                ? t('A device wants to use Savor on this computer through the relay. Only allow it if it is yours and shows this number:')
                : t('A device wants to use Savor on this computer directly. Only allow it if it is yours and shows this number:')}
          </p>
          <b class="check-number">{spaced(request.check)}</b>
          {host && (
            <label>
              {t('Access for')}
              <select value={hours} onChange={(e) => setHours(Number(e.currentTarget.value))}>
                <option value={1}>{t('1 hour')}</option>
                <option value={12}>{t('12 hours')}</option>
                <option value={168}>{t('7 days')}</option>
              </select>
            </label>
          )}
          <p class="muted">{t('If you didn\'t just pair a device, decline and don\'t share the pairing code again.')}</p>
        </div>
        <footer class="dialog-foot">
          <button class="ghost danger" onClick={() => decide(false)}>
            {t('Decline')}
          </button>
          <button class="primary" onClick={() => decide(true)}>
            {t('Allow')}
          </button>
        </footer>
      </div>
    </div>
  )
}

function Waiting({ check }: { check: string }) {
  return (
    <div class="gate">
      <img src="/icon.svg" alt="" />
      <h1>{t('Allow this device in Savor')}</h1>
      <p class="muted">{t('Savor asks on your computer, or on the phone that showed the code, whether to let this device in. Check that it shows the same number:')}</p>
      <b class="check-number">{spaced(check)}</b>
    </div>
  )
}

// The desktop app pairs under the name of the computer it runs on.
const useDeviceName = (set: (name: string) => void) => useEffect(() => void desktop?.deviceName?.().then((name) => name && set(name)), [])

// About how long a new Savor Cloud instance takes until it is online, for its setup link's estimate.
const SETUP_MINUTES = 8
type SetupPhase = 'checking' | 'offline' | 'ready' | 'setup used' | 'setup expired'

// Pairing a phone through the relay: the QR code carries the computer's public key and a one-time code.
// A Savor Cloud setup link also carries when its instance was created, in seconds. Its page waits until the
// instance is online, saying about how long that still takes, and says plainly when the link was used or ran out.
export function RemotePair({ daemonPk, code, relay, created }: { daemonPk: string; code: string; relay?: string; created?: number }) {
  const setup = !!created
  const [phase, setPhase] = useState<SetupPhase>(setup ? 'checking' : 'ready')
  const [now, setNow] = useState(Date.now())
  const [renaming, setRenaming] = useState(!setup)
  const [name, setName] = useState(/iPhone|Android|iPad/.exec(navigator.userAgent)?.[0] ?? t('My phone'))
  useDeviceName(setName)
  const [busy, setBusy] = useState(false)
  const [check, setCheck] = useState('')
  const [error, setError] = useState('')
  const closed = (reason: string) => (reason === 'setup used' || reason === 'setup expired' ? reason : null)
  // Checks right away, then every 15 seconds while the instance is not online yet.
  useEffect(() => {
    if (phase !== 'checking' && phase !== 'offline') return
    let stopped = false
    const probe = () =>
      probePairing(daemonPk, code, relay).then(
        () => !stopped && setPhase('ready'),
        (err) => {
          if (stopped) return
          // Its owner opening the link again goes straight to Savor.
          const owner = loadProfiles().find((p) => p.daemonPk === daemonPk)
          if ((err as Error).message === 'setup used' && owner) return switchProfile(owner)
          setPhase(closed((err as Error).message) ?? 'offline')
          setNow(Date.now())
        },
      )
    const timer = setTimeout(probe, phase === 'checking' ? 0 : 15_000)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [phase, now])
  const submit = async (e: Event) => {
    e.preventDefault()
    setBusy(true)
    try {
      await pairThroughRelay(daemonPk, code, name, setCheck, relay)
      location.replace('/')
    } catch (err) {
      const reason = (err as Error).message
      setCheck('')
      setBusy(false)
      if (setup && (closed(reason) || reason === 'daemon offline')) return setPhase(closed(reason) ?? 'offline')
      setError(reason === 'daemon offline' ? t('Your computer is not reachable through the relay.') : reason)
    }
  }
  if (check) return <Waiting check={check} />
  if (phase === 'checking') return <div class="gate"><img src="/icon.svg" alt="" /><p class="muted">{t('Looking for your Savor…')}</p></div>
  if (phase === 'setup used')
    return (
      <div class="gate">
        <img src="/icon.svg" alt="" />
        <h1>{t('This link was used already')}</h1>
        <p class="muted">{t('It works once. Open Savor on the device you used it with.')}</p>
        <p class="error-text">{t("Wasn't you? Then someone else opened your link. Tell whoever sent it to you right away.")}</p>
      </div>
    )
  if (phase === 'setup expired')
    return (
      <div class="gate">
        <img src="/icon.svg" alt="" />
        <h1>{t('This link has run out')}</h1>
        <p class="muted">{t('Ask whoever sent it to you for a new one.')}</p>
      </div>
    )
  if (phase === 'offline') {
    const minutes = (now / 1000 - created!) / 60
    const left = Math.ceil(SETUP_MINUTES - minutes)
    if (minutes > 60)
      return (
        <div class="gate">
          <img src="/icon.svg" alt="" />
          <h1>{t('This Savor is not reachable')}</h1>
          <p class="muted">{t('It was set up on {when} but is not online. Ask whoever sent you this link.', { when: new Date(created! * 1000).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' }) })}</p>
        </div>
      )
    return (
      <div class="gate">
        <img src="/icon.svg" alt="" />
        <h1>{t('Your Savor is being set up')}</h1>
        <p class="muted">
          {left > 0 ? plural(left, 'About one minute left.', 'About {n} minutes left.') : t('This takes longer than usual.')} {t('Leave this page open, it carries on by itself.')}
        </p>
        <div class="usage-bar setup-bar">
          <i style={{ width: `${Math.min(95, Math.max(5, (minutes / SETUP_MINUTES) * 100))}%` }} />
        </div>
        <small class="muted">{t('You can also close it: the link works until you use it.')}</small>
      </div>
    )
  }
  return (
    <div class="gate">
      <img src="/icon.svg" alt="" />
      <h1>{setup ? t('Your Savor is ready') : t('Pair this device')}</h1>
      <p class="muted">
        {setup ? t('This device becomes its owner, with full access, the terminal included. You allow other devices from here later.') + ' ' : ''}
        {t('The connection to your computer is end-to-end encrypted; the relay only passes it on.')}
      </p>
      <form class="form" onSubmit={submit}>
        {renaming ? (
          <label>
            {t('Device name')}
            <input value={name} onInput={(e) => setName(e.currentTarget.value)} />
          </label>
        ) : (
          <small class="muted">
            {t('Device name')}: <b>{name}</b> ·{' '}
            <button type="button" class="link" onClick={() => setRenaming(true)}>
              {t('Change')}
            </button>
          </small>
        )}
        {error && <div class="error-text">{error}</div>}
        <button class="primary" disabled={busy}>
          {busy ? t('Pairing…') : setup ? t('Open Savor') : t('Pair')}
        </button>
      </form>
      {error && <DesktopSwitch pair={false} />}
    </div>
  )
}

// In the iOS app: scan the QR code, or paste the pairing link when the camera can't.
export function AppPair() {
  const [link, setLink] = useState('')
  const [pairing, setPairing] = useState<ReturnType<typeof parsePairingLink>>(null)
  const [error, setError] = useState('')
  const use = (text: string) => {
    const next = parsePairingLink(text)
    setPairing(next)
    setError(next ? '' : t('That is not a Savor pairing link.'))
  }
  const scan = () => scanQrCode().then(use, (e) => setError((e as Error).message))
  if (pairing) return <RemotePair {...pairing} />
  return (
    <div class="gate">
      <img src="/icon.svg" alt="" />
      <h1>{t('Pair with your computer')}</h1>
      <p class="muted">{t('Open Savor on your computer, go to Devices & remote access → Pair a device, and scan the QR code.')}</p>
      <button class="primary" onClick={scan}>
        {t('Scan QR code')}
      </button>
      <form
        class="form"
        onSubmit={(e) => {
          e.preventDefault()
          use(link)
        }}
      >
        <label>
          {t('Or paste the pairing link')}
          <input value={link} onInput={(e) => setLink(e.currentTarget.value)} placeholder="https://…/#/rpair/…" />
        </label>
        {error && <div class="error-text">{error}</div>}
        <button class="ghost" disabled={!link.trim()}>
          {t('Continue')}
        </button>
      </form>
    </div>
  )
}

export function Pair({ code: initial }: { code?: string }) {
  const [code, setCode] = useState(initial ?? '')
  const [name, setName] = useState(/iPhone|Android|iPad/.exec(navigator.userAgent)?.[0] ?? t('My device'))
  useDeviceName(setName)
  const [check, setCheck] = useState('')
  const [error, setError] = useState('')
  const submit = async (e: Event) => {
    e.preventDefault()
    const next = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0')
    setCheck(next)
    const r = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name, check: next }) }).catch(() => null)
    if (r?.ok) return location.replace('/')
    setCheck('')
    setError((await r?.json().catch(() => null))?.error ?? t('Pairing failed'))

  }
  if (check) return <Waiting check={check} />
  return (
    <div class="gate">
      <img src="/icon.svg" alt="" />
      <h1>{t('Pair this device')}</h1>
      <form class="form" onSubmit={submit}>
        <label>
          {t('Pairing code')}
          <input value={code} onInput={(e) => setCode(e.currentTarget.value)} autoFocus={!initial} />
        </label>
        <label>
          {t('Device name')}
          <input value={name} onInput={(e) => setName(e.currentTarget.value)} />
        </label>
        {error && <div class="error-text">{error}</div>}
        <button class="primary" disabled={!code.trim()}>
          {t('Pair')}
        </button>
      </form>
      {error && <DesktopSwitch pair={false} />}
    </div>
  )
}
