import { Fragment, render, type JSX } from 'preact'
import { createPortal, memo } from 'preact/compat'
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import {
  Asterisk, Hexagon, Code2, Sparkles, Plus, Search, MessageSquare, Check, MoreHorizontal, PanelLeft, PanelRight, FileText, Globe,
  BookOpen, CircleAlert, ArrowUp, ArrowLeft, Pencil, MessageSquarePlus, ArrowRight, Smartphone, Monitor, Bot, ShieldQuestion, X, ChevronUp, ChevronDown, ChevronRight, Paperclip, GitBranch, GitFork, GitMerge, Trash2, Copy, FileDiff, Split, SquareArrowOutUpRight, Workflow as WorkflowIcon, Mail, MailOpen, SquareTerminal, RotateCcw, Rabbit,
} from 'lucide-preact'
import {
  api, returnSends, avatarStyle, cap, desktop, duration, effortLabel, formatStamp, formatTime, freeAgent, go, initial, lastThreadKey, PROVIDER_NAMES, runTrigger, useApi, useEvent, kindOf, noticeOf, NOTICES, RINGS, type ActivityEvent, type AgentConfig, type Approval, type ApprovalOption, type Attachment, type Decision, type Draft, type Fallback, type Message, type Plan, type PlanAgent, type PlanStep, type Proc, type Project, type Reason, type Thread, type Workflow, type Worktree,
} from './api'
import { Composer, quoteInComposer, type Picked } from './Composer'
import { transport } from './transport'
import { Preview } from './Preview'
import { PleasanceFooter } from './PleasanceFooter'
import { Changes, type ReviewComment, type Source } from './Changes'
import { Fanout } from './Fanout'
import { ActivityLog } from './Activity'
import { schedule, when } from './Workflows'
import { usePrefs } from './prefs'
import { keyLabel, useKey, useShortcut } from './Shortcuts'
import { runInTerminal, setTerminalHome, showTerminal } from './Terminal'
import { offerUndo, resetWalk, swipeToFinish, ThumbBar, UndoToast } from './Swipe'
import { Panel, useHidePanel, useNarrow } from './Layout'
import { plural, t, tx } from './i18n'
import { citationsIn, FOCUS_HEAD, shortName, StudyContext, type Cite } from './cite'

const SHELL = /\blanguage-(bash|sh|shell|zsh)\b/

// Savor's own links, which agents get as http://localhost:4317/#/p/…, stay in the app. On a paired
// device they name the computer's localhost, so any loopback port counts.
function savorRoute(href: string) {
  try {
    const url = new URL(href)
    const own = url.origin === location.origin || ['localhost', '127.0.0.1'].includes(url.hostname)
    return own && url.pathname === '/' && /^#\/(p|all|devices)(\/|$)/.test(url.hash) ? url.hash : null
  } catch {
    return null
  }
}

// An absolute path on the computer, like /srv/app/src/main.ts:42 or file:///srv/app.
function localPath(href: string) {
  const raw = href.startsWith('file://') ? href.slice(7) : href.startsWith('/') && !href.startsWith('//') ? href : null
  const m = raw && decodeURIComponent(raw).match(/^(.+?)(?::(\d+)(?::\d+)?|#L(\d+))?$/)
  return m ? { path: m[1].replace(/\/$/, '') || '/', line: Number(m[2] ?? m[3]) || null } : null
}

// A path in a project opens in its Files, the project folder itself opens the project. Others the
// desktop app shows in the system's file manager.
async function openPath({ path, line }: { path: string; line: number | null }) {
  const projects = await api<Project[]>('GET', '/projects')
  const p = projects.filter((p) => path === p.path || path.startsWith(`${p.path}/`)).sort((a, b) => b.path.length - a.path.length)[0]
  if (!p) return desktop?.showPath?.(path)
  const rel = path.slice(p.path.length + 1)
  go(rel ? `/p/${p.id}/files/f/${encodeURIComponent(rel)}${line ? `/${line}` : ''}` : `/p/${p.id}`)
}

// Other links in messages open in a new tab, so the click doesn't replace Savor itself.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  const href = node.tagName === 'A' && node.getAttribute('href')
  if (!href || href.startsWith('#') || localPath(href)) return
  const route = savorRoute(href)
  if (route) return node.setAttribute('href', route)
  node.setAttribute('target', '_blank')
  node.setAttribute('rel', 'noreferrer')
})

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false }) as string), [text])
  const ref = useRef<HTMLDivElement>(null)
  const study = useContext(StudyContext)
  const onClick = (e: MouseEvent) => {
    const chip = study && (e.target as HTMLElement).closest<HTMLElement>('.cite-chip')
    if (chip) return study.open(chip.dataset.key!, Number(chip.dataset.page) || null)
    const href = (e.target as HTMLElement).closest('a')?.getAttribute('href')
    const local = href && localPath(href)
    if (!local) return
    e.preventDefault()
    void openPath(local)
  }
  // Shell code blocks, and those without a language, get a button below them that runs the command in the project's terminal.
  useLayoutEffect(() => {
    const slots: HTMLElement[] = []
    for (const code of ref.current!.querySelectorAll<HTMLElement>('pre > code')) {
      if (code.className && !SHELL.test(code.className)) continue
      const pre = code.parentElement!
      const row = document.createElement('div')
      row.className = 'md-command'
      pre.replaceWith(row)
      const slot = document.createElement('span')
      row.append(pre, slot)
      slots.push(slot)
      render(
        <button class="ghost small" title={t('Run in the terminal below')} onClick={() => runInTerminal(code.textContent!.trimEnd())}>
          <SquareTerminal size={13} /> {t('Run in terminal')}
        </button>,
        slot,
      )
    }
    return () => slots.forEach((slot) => render(null, slot))
  }, [html])
  // In Study, citations like [@key, p. 12] become chips that open their source at that page.
  useLayoutEffect(() => {
    if (!study) return
    const walk = document.createTreeWalker(ref.current!, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement!.closest('code, pre, a') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    })
    const nodes: Text[] = []
    while (walk.nextNode()) if ((walk.currentNode as Text).data.includes('@')) nodes.push(walk.currentNode as Text)
    for (const node of nodes) {
      const found = citationsIn(node.data)
      if (!found.length) continue
      const frag = document.createDocumentFragment()
      let at = 0
      for (const g of found) {
        frag.append(node.data.slice(at, g.start))
        for (const part of g.parts) frag.append(typeof part === 'string' ? part : citeChip(part))
        at = g.end
      }
      frag.append(node.data.slice(at))
      node.replaceWith(frag)
    }
  }, [html, !!study])
  useLayoutEffect(() => {
    if (!study) return
    for (const chip of ref.current!.querySelectorAll<HTMLButtonElement>('.cite-chip')) {
      const s = study.sources.find((x) => x.key === chip.dataset.key)
      const locator = chip.dataset.locator ? `, ${chip.dataset.locator}` : ''
      // [-@key] leaves out the authors, who are named in the sentence.
      chip.textContent = s ? (chip.dataset.suppress ? s.year || shortName(s) : shortName(s)) + locator : `@${chip.dataset.key}${locator}`
      chip.title = s ? [s.title, s.venue].filter(Boolean).join(' · ') : t('Not in the bibliography')
      chip.classList.toggle('missing', !s)
      chip.disabled = !s
    }
  }, [html, study?.sources])
  return <div class="md" ref={ref} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />
}

// The sources a question was narrowed to (Study) show as a note, not as the list sent to the agent.
function UserText({ text, q }: { text: string; q: string }) {
  const [own, focus] = text.split(`\n\n${FOCUS_HEAD}\n`)
  return (
    <div class="plain">
      <Highlighted text={own} q={q} />
      {focus !== undefined && (
        <div class="focus-note" title={focus}>
          <BookOpen size={13} /> {plural(focus.split('\n').length, 'Answered only from {n} source', 'Answered only from {n} sources')}
        </div>
      )}
    </div>
  )
}

function citeChip(c: Cite) {
  const chip = document.createElement('button')
  chip.type = 'button'
  chip.className = 'cite-chip'
  chip.dataset.key = c.key
  chip.dataset.locator = c.locator
  if (c.page) chip.dataset.page = String(c.page)
  if (c.suppress) chip.dataset.suppress = '1'
  chip.textContent = `@${c.key}`
  return chip
}

const PROVIDER_ICONS: Record<string, [any, string]> = {
  claude: [Asterisk, '#d97757'],
  codex: [Hexagon, '#9aa4b2'],
  opencode: [Code2, '#7fb069'],
}

export function ProviderIcon({ provider, size = 18 }: { provider: string; size?: number }) {
  const [Icon, color] = PROVIDER_ICONS[provider] ?? [Sparkles, '#999']
  return <Icon size={size} color={color} strokeWidth={2.4} class="provider-icon" />
}

const Label = ({ label }: { label: Thread['label'] }) =>
  label && (
    <span class="label-pill" style={{ '--hue': label.hue }}>
      {label.name}
    </span>
  )

// "For you" first: what blocks an agent, then new results, then read ones that wait for a follow-up or Finish.
const RANK: Record<Reason, number> = { approval: 0, question: 0, failed: 1, new: 2, result: 3 }
export const byUrgency = <T extends Thread>(list: T[]) =>
  list.sort((a, b) => {
    const [x, y] = [a.waitsFor!, b.waitsFor!]
    // What blocks an agent the longest waiting first, results the newest first.
    return RANK[x.reason] - RANK[y.reason] || (RANK[x.reason] < 2 ? x.since.localeCompare(y.since) : y.since.localeCompare(x.since))
  })

// Where Next came from, so Previous leads back. It lives in the module, the button remounts with every view.
const trail: string[] = []
// Conversations Next has left in this round. Next walks on to the first one it hasn't left yet instead of back to the
// top of the list, so a conversation you don't answer right away doesn't keep coming back. Once it has left all of
// them, a new round starts at the top.
const passed = new Set<string>()

// Next skips the open one by the address, not by the last render: hashchange comes later, so a key pressed twice
// would otherwise open the same conversation again.
const nextOf = (paths: string[]) => {
  const others = paths.filter((p) => `#${p}` !== location.hash)
  return others.find((p) => !passed.has(p)) ?? others[0]
}

const goNext = (path: string) => {
  const here = location.hash.slice(1)
  if (passed.has(path)) passed.clear()
  passed.add(here)
  trail.push(here)
  go(path)
}

// Opens the next conversation that needs you. Previous goes back along the conversations Next left.
export function NextButton({ paths }: { paths: string[] }) {
  const latest = useRef(paths)
  latest.current = paths
  const [, setDepth] = useState(trail.length)
  const open = () => {
    const path = nextOf(latest.current)
    if (!path) return
    goNext(path)
    setDepth(trail.length)
  }
  const back = () => {
    let path = trail.pop()
    while (path !== undefined && `#${path}` === location.hash) path = trail.pop()
    setDepth(trail.length)
    if (path !== undefined) go(path)
  }
  useShortcut('next', open)
  useShortcut('previous', back)
  const nextKey = useKey('next')
  const previousKey = useKey('previous')
  return (
    <>
      {trail.length > 0 && (
        <button class="prev-btn" title={t('Back to the conversation before the last Next')} onClick={back}>
          <ArrowLeft size={15} />
          <span>{t('Previous')}</span> {previousKey && <kbd>{keyLabel(previousKey)}</kbd>}
        </button>
      )}
      {paths.some((p) => `#${p}` !== location.hash) && (
        <button class="next-btn" title={t('Open the next conversation that needs you')} onClick={open}>
          <ArrowRight size={15} />
          <span>{t('Next')}</span> {nextKey && <kbd>{keyLabel(nextKey)}</kbd>}
        </button>
      )}
    </>
  )
}

export function Conversations({ project, threadId, fanoutId, isNew }: { project: Project; threadId?: string; fanoutId?: string; isNew?: boolean }) {
  const [threads] = useApi<Thread[]>(`/projects/${project.id}/threads`, (e) => e.projectId === project.id && ['thread', 'status', 'message', 'processes', 'activity', 'plan'].includes(e.type))
  const [worktrees] = useApi<Worktree[]>(`/projects/${project.id}/worktrees`, (e) => e.projectId === project.id && e.type === 'thread')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | 'you' | 'working'>('all')
  const [closed, setClosed] = useState<string[]>(() => JSON.parse(localStorage.getItem('savor-closed-sections') ?? '["finished"]'))
  const toggle = (id: string) => {
    const next = closed.includes(id) ? closed.filter((c) => c !== id) : [...closed, id]
    localStorage.setItem('savor-closed-sections', JSON.stringify(next))
    setClosed(next)
  }

  const q = query.toLowerCase()
  const visible = (threads ?? []).filter((t) => !q || t.title.toLowerCase().includes(q) || t.summary?.toLowerCase().includes(q) || t.label?.name.toLowerCase().includes(q))
  const open = visible.filter((t) => !t.completed)
  const forYou = byUrgency(open.filter((t) => t.waitsFor))
  const working = open.filter((t) => !t.waitsFor && (t.busy || t.waiting))
  const rest = open.filter((t) => !t.waitsFor && !t.busy && !t.waiting)
  const finished = visible.filter((t) => t.completed)
  const nextPaths = forYou.map((t) => `/p/${project.id}/t/${t.id}`)
  // Without a conversation to return to, open one that needs you or is idle; otherwise start a new one.
  // On a phone the list itself is that view.
  // The effect runs after paint and hashchange comes later still, so the props can be stale: a click on New or on
  // another tab may already have left the project's bare address. Only that address is replaced.
  const narrow = useNarrow()
  const top = [...forYou, ...rest][0]
  useEffect(() => {
    if (!narrow && threads && location.hash === `#/p/${project.id}`) location.replace(`#/p/${project.id}/${top ? `t/${top.id}` : 'new'}`)
  }, [narrow, threadId, fanoutId, isNew, !!threads, top?.id])
  // A phone shows either the list or what is open, never both.
  const detail = !!(threadId || fanoutId || isNew)
  useHidePanel('list', narrow && detail)
  useHidePanel('main', narrow && !detail)

  // Worktrees and fan-outs keep their actions below the conversations; their conversations carry the branch.
  const fanouts = new Map<string, Thread[]>()
  for (const t of open) if (t.fanout) (fanouts.get(t.fanout.id) ?? fanouts.set(t.fanout.id, []).get(t.fanout.id)!).push(t)
  const fanoutPaths = new Set((threads ?? []).flatMap((t) => (t.fanout && t.worktree ? [t.worktree.path] : [])))
  const plainWorktrees = (worktrees ?? []).filter((w) => !fanoutPaths.has(w.path))

  const filtered = { all: open, you: forYou, working }
  // On a phone the bar below a conversation walks through the list as shown, or all of it for one outside the filter.
  const all = [...forYou, ...working, ...rest, ...finished]
  const shown = filter === 'all' ? all : filtered[filter]
  const siblings = shown.some((t) => t.id === threadId) ? shown : all
  useEffect(() => {
    if (!threadId) resetWalk()
  }, [threadId])
  const tab = (id: keyof typeof filtered, label: string) => (
    <button class={`filter ${filter === id ? 'active' : ''} ${id === 'you' && forYou.length ? 'attention' : ''}`} onClick={() => setFilter(id)}>
      {label} <b>{filtered[id].length}</b>
    </button>
  )

  const section = (id: string, title: string, list: Thread[]) =>
    list.length > 0 && (
      <div class={`sec ${id} ${closed.includes(id) ? 'closed' : ''}`}>
        <button class="sec-head" onClick={() => toggle(id)}>
          {title} <span class="sec-count">{list.length}</span>
          <ChevronDown size={13} />
        </button>
        {!closed.includes(id) && list.map((t) => <ThreadCard key={t.id} project={project} thread={t} active={t.id === threadId} />)}
      </div>
    )

  return (
    <div class={`conversations ${detail ? 'has-detail' : ''}`}>
      <Panel id="list">
        <aside class="conv-list">
          <div class="conv-head">
            <h2>{t('Conversations')}</h2>
            <NextButton paths={nextPaths} />
            <a class="new-btn" href={`#/p/${project.id}/new`} title={t('New conversation')}>
              <Plus size={18} />
            </a>
          </div>
          <label class="search">
            <Search size={15} />
            <input placeholder={t('Search conversations...')} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
          </label>
          <div class="filters">
            {tab('all', t('All'))}
            {tab('you', t('For you'))}
            {tab('working', t('Working'))}
          </div>
          {filter !== 'all' ? (
            <div class="cards">
              {filtered[filter].map((t) => <ThreadCard key={t.id} project={project} thread={t} active={t.id === threadId} />)}
              {threads && !filtered[filter].length && <p class="muted center">{q ? t('No matching conversations.') : t('No conversations in this filter.')}</p>}
            </div>
          ) : (
            <div class="cards">
              {section('for-you', t('For you'), forYou)}
              {section('working', t('Working'), working)}
              {section('open', t('Open'), rest)}
              {(fanouts.size > 0 || plainWorktrees.length > 0) && (
                <div class={`sec worktrees ${closed.includes('worktrees') ? 'closed' : ''}`}>
                  <button class="sec-head" onClick={() => toggle('worktrees')}>
                    {t('Worktrees')} <span class="sec-count">{fanouts.size + plainWorktrees.length}</span>
                    <ChevronDown size={13} />
                  </button>
                  {!closed.includes('worktrees') && (
                    <>
                      {[...fanouts].map(([id, list]) => (
                        <a key={id} class={`fan-head ${id === fanoutId ? 'active' : ''}`} href={`#/p/${project.id}/fan/${id}`} title={t('Compare the results')}>
                          <Split size={14} />
                          <span class="fan-title">{list[0].title}</span>
                          <span class="muted small">{list.some((t) => t.busy || t.waiting) ? t('{done} of {n} finished', { done: list.filter((th) => !th.busy && !th.waiting).length, n: list.length }) : t('Compare')}</span>
                        </a>
                      ))}
                      {plainWorktrees.map((w) => (
                        <WorktreeHead key={w.path} project={project} branch={w.branch} path={w.path} info={w} />
                      ))}
                    </>
                  )}
                </div>
              )}
              {section('finished', t('Finished'), finished)}
              {threads && !visible.length && <p class="muted center">{q ? t('No matching conversations.') : t('No conversations yet.')}</p>}
            </div>
          )}
          <footer class="list-foot">
            <PleasanceFooter />
          </footer>
        </aside>
      </Panel>
      {threadId ? (
        <ThreadView key={threadId} project={project} threadId={threadId} next={nextPaths} siblings={siblings} />
      ) : fanoutId ? (
        <Panel id="main" title={t('Comparison')}>
          <Fanout key={fanoutId} project={project} id={fanoutId} />
        </Panel>
      ) : (
        <Panel id="main" title={t('New conversation')}>
          <NewConversation project={project} />
        </Panel>
      )}
      <UndoToast />
    </div>
  )
}

function WorktreeHead({ project, branch, path, info }: { project: Project; branch: string; path: string; info?: Worktree }) {
  const [menu, setMenu] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const run = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what)
    try {
      await fn()
      setError('')
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy('')
    }
  }
  const merge = () => run(t('Merging…'), () => api('POST', `/projects/${project.id}/worktrees/merge`, { path }))
  const remove = () => {
    if (!confirm(t('Delete the worktree and branch “{branch}”? Unmerged changes are lost. Its conversations stay and continue in the project folder.', { branch }))) return
    run(t('Deleting…'), () => api('DELETE', `/projects/${project.id}/worktrees?path=${encodeURIComponent(path)}`))
  }
  return (
    <div class="wt-head">
      <GitBranch size={14} />
      <span class="wt-name" title={path}>
        {branch}
      </span>
      <span class="muted small">{busy || (info ? `${info.ahead ? plural(info.ahead, '{n} commit ahead', '{n} commits ahead') : t('nothing to merge')}${info.dirty ? ` · ${t('uncommitted changes')}` : ''}` : t('removed'))}</span>
      {info && (
        <div class="menu-anchor">
          <button class="icon-btn" title={t('Worktree actions')} onClick={() => setMenu(!menu)}>
            <MoreHorizontal size={15} />
          </button>
          {menu && (
            <div class="menu right" onClick={() => setMenu(false)}>
              <button disabled={!info.ahead} onClick={merge}>
                <GitMerge size={14} /> {t('Merge into the project')}
              </button>
              <button class="danger" onClick={remove}>
                <Trash2 size={14} /> {t('Delete worktree and branch')}
              </button>
            </div>
          )}
        </div>
      )}
      {error && <div class="error-text small">{error}</div>}
    </div>
  )
}

export const REASONS: Record<Reason, string> = { approval: t('Approval'), question: t('Question'), failed: t('Failed'), new: t('New result'), result: t('Result') }
// Markdown of a result as one plain line.
export const plain = (md: string) => md.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>|]+/g, '').replace(/\s+/g, ' ').trim()
const short = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

// Counts by itself, so a second passing draws only this.
export function Elapsed({ since, format = short }: { since: string; format?: (ms: number) => string }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return <>{format(Math.max(0, now - Date.parse(since)))}</>
}

// Lists outside the project link elsewhere and name the project on each card.
// The inbox names the type of the latest notice instead of the state, and who raised it when that is not the agent.
// Outside its project, a conversation names the project it belongs to.
function ProjectTag({ project }: { project: Project }) {
  return (
    <span class="project-tag" title={project.name}>
      <span class="avatar small" style={avatarStyle(project.tint)}>{initial(project.name)}</span>
      <span class="project-tag-name">{project.name}</span>
    </span>
  )
}

export function ThreadCard({ project, thread: th, active, href = `#/p/${project.id}/t/${th.id}`, badge, children }: { project: Project; thread: Thread; active: boolean; href?: string; badge?: boolean; children?: JSX.Element | null }) {
  const { conversations, show } = usePrefs()
  const avatar = badge && <ProjectTag project={project} />
  const w = th.waitsFor
  const kind = kindOf(th)
  const finish = (e: Event) => {
    e.preventDefault()
    api('PATCH', `/projects/${project.id}/threads/${th.id}`, { completed: true })
  }
  // A result can be finished with a swipe to the right, and taken back right after.
  const swipe = (e: PointerEvent) =>
    swipeToFinish(e, () =>
      api('PATCH', `/projects/${project.id}/threads/${th.id}`, { completed: true }).then(() =>
        offerUndo(t('Finished: {title}', { title: th.summary ?? th.title }), () => api('PATCH', `/projects/${project.id}/threads/${th.id}`, { completed: false })),
      ),
    )
  const swipeable = (card: JSX.Element) => (w?.reason === 'result' ? <div class="swipe-row">{card}</div> : card)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault()
    setMenu({ x: e.clientX, y: e.clientY })
  }
  const contextMenu = menu && <CardMenu project={project} thread={th} active={active} href={href} at={menu} close={() => setMenu(null)} />
  const notice = badge && noticeOf(th)
  const chip = notice ? (
    <span class={`chip notice n-${notice} ${th.unread || th.needsYou ? 'fresh' : ''}`}>
      {w?.reason === 'question' && w.more ? t('{n} questions', { n: w.more + 1 }) : NOTICES[notice].label}
      {th.notice && ['run', 'message'].includes(notice) && <span class="notice-actor"> · {th.notice.actor}</span>}
    </span>
  ) : (
    w && <span class={`chip ${kind}`}>{w.reason === 'question' && w.more ? t('{n} questions', { n: w.more + 1 }) : REASONS[w.reason]}</span>
  )
  const ring = <span class={`ring ${RINGS[kind]}`} title={w ? REASONS[w.reason] : kind === 'working' ? t('Working') : kind === 'done' ? t('Finished') : th.error === STOPPED ? t('Stopped') : t('Ready')} />
  const when = kind === 'working' ? th.startedAt && <Elapsed since={th.startedAt} /> : show.date && formatStamp(w?.since ?? th.updatedAt)
  const branch = th.worktree && (
    <span class="branch-tag" title={th.worktree.path}>
      <GitBranch size={11} /> {th.worktree.branch}
    </span>
  )
  // Open and finished conversations take one line, in the compact density all do.
  if (conversations === 'compact' || kind === 'idle' || kind === 'done')
    return (
      <>
        {swipeable(<a href={href} class={`card compact ${kind} ${active ? 'active' : ''}`} onContextMenu={onContextMenu} onPointerDown={w?.reason === 'result' ? swipe : undefined}>
          {ring}
          {avatar}
          <div class="card-title" title={th.title}>{th.summary ?? th.title}</div>
          <span class="card-meta">
            {conversations !== 'compact' && show.label && <Label label={th.label} />}
            {chip}
            {when}
          </span>
        </a>)}
        {contextMenu}
      </>
    )
  return (
    <>
      {swipeable(<a href={href} class={`card ${kind} ${active ? 'active' : ''}`} onContextMenu={onContextMenu} onPointerDown={w?.reason === 'result' ? swipe : undefined}>
        <div class="card-top">
          {avatar}
          {chip}
          {show.label && <Label label={th.label} />}
          {branch}
          <span class="card-when">
            {show.agent && (
              <span title={PROVIDER_NAMES[th.agent.provider] ?? th.agent.provider}>
                <ProviderIcon provider={th.agent.provider} size={12} />
              </span>
            )}
            {show.count && (
              <span>
                <MessageSquare size={12} /> {th.messageCount}
              </span>
            )}
            {when}
          </span>
        </div>
        <div class="card-title" title={th.title}>{th.summary ?? th.title}</div>
        {kind === 'working' ? (
          <div class="card-step">
            <span class="ring busy" /> <span>{th.waiting && !th.busy ? waitingFor(th) : th.step ?? t('Working')}</span>
          </div>
        ) : w?.reason === 'approval' || w?.reason === 'question' ? (
          <div class="card-ask">
            <span>{w.text}</span>
            {!children && <span class="respond">{w.reason === 'approval' ? t('Review') : t('Answer')}</span>}
          </div>
        ) : w ? (
          <div class="card-text">{plain(w.text)}</div>
        ) : null}
        {children}
        {w?.reason === 'result' && (
          <div class="card-actions">
            <button class="ghost small" onClick={finish}>
              <Check size={12} /> {t('Finish')}
            </button>
          </div>
        )}
      </a>)}
      {contextMenu}
    </>
  )
}

// Right-clicking a conversation marks it unread again, or read, and finishes or reopens it. Marking the open
// one unread leaves it, since showing it would mark it read at once.
function CardMenu({ project, thread: th, active, href, at, close }: { project: Project; thread: Thread; active: boolean; href: string; at: { x: number; y: number }; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const on = (e: MouseEvent) => !e.composedPath().includes(ref.current!) && close()
    setTimeout(() => {
      addEventListener('click', on)
      addEventListener('contextmenu', on)
    })
    return () => {
      removeEventListener('click', on)
      removeEventListener('contextmenu', on)
    }
  }, [])
  const mark = (unread: boolean) => {
    close()
    // A finished conversation marked unread comes back among the open ones.
    api('PATCH', `/projects/${project.id}/threads/${th.id}`, { unread, ...(unread && th.completed && { completed: false }) })
    if (unread && active) go(href.slice(1).replace(/\/t\/[^/]+$|\/[^/]+\/[^/]+$/, ''))
  }
  const complete = (completed: boolean) => {
    close()
    api('PATCH', `/projects/${project.id}/threads/${th.id}`, { completed })
  }
  return (
    <div ref={ref} class="menu" style={{ position: 'fixed', left: at.x, top: at.y }}>
      {th.unread ? (
        <button onClick={() => mark(false)}>
          <MailOpen size={14} /> {t('Mark as read')}
        </button>
      ) : (
        <button onClick={() => mark(true)}>
          <Mail size={14} /> {t('Mark as unread')}
        </button>
      )}
      {th.completed ? (
        <button onClick={() => complete(false)}>
          <RotateCcw size={14} /> {t('Reopen')}
        </button>
      ) : (
        <button onClick={() => complete(true)}>
          <Check size={14} /> {t('Finish')}
        </button>
      )}
    </div>
  )
}

// What the desktop context menu offers for the selected or copied text while a project is shown: open it
// in Files, quote it, send it to another project or run it in the terminal. The inbox shows no terminal,
// so there running a command opens the conversation in its project first.
export function ContextActions({ project, projects, threadId, inbox }: { project: Project; projects: Project[]; threadId?: string; inbox?: boolean }) {
  const [elsewhere, setElsewhere] = useState<string | null>(null)
  useEffect(() => {
    const own = `/p/${project.id}${threadId ? `/t/${threadId}` : ''}`
    if (inbox) setTerminalHome(() => go(own))
    desktop?.setContextActions?.(project.path, (action, value) => {
      if (action === 'terminal') runInTerminal(value)
      if (action === 'quote') quoteInComposer(value, () => go(own))
      if (action === 'elsewhere') setElsewhere(value)
      if (action === 'open') go(`/p/${project.id}/files/f/${encodeURIComponent(value.path)}${value.line ? `/${value.line}` : ''}`)
    })
    return () => {
      if (inbox) setTerminalHome(null)
      desktop?.setContextActions?.(null, null)
    }
  }, [project.id, project.path, threadId, inbox])
  return elsewhere !== null ? <RunElsewhereDialog projects={projects} from={project} threadId={threadId} text={elsewhere} onClose={() => setElsewhere(null)} /> : null
}

// Text sent from the context menu to another project: to a new conversation there, or to one of its open ones.
// A line naming the conversation it comes from lets that agent read up on it with read_conversation.
function RunElsewhereDialog({ projects, from, threadId, text: selected, onClose }: { projects: Project[]; from: Project; threadId?: string; text: string; onClose: () => void }) {
  const others = projects.filter((p) => p.id !== from.id)
  const [pid, setPid] = useState(others[0]?.id ?? '')
  const [tid, setTid] = useState('')
  const [text, setText] = useState(selected)
  const [withSource, setWithSource] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState<string | null>(null)
  const [threads] = useApi<Thread[]>(pid ? `/projects/${pid}/threads` : null, () => false)
  const [source] = useApi<Thread[]>(threadId ? `/projects/${from.id}/threads` : null, () => false)
  const origin = source?.find((t) => t.id === threadId)
  const target = others.find((p) => p.id === pid)
  const send = async () => {
    setBusy(true)
    const body = origin && withSource ? `${text.trim()}\n\n---\nFrom “${origin.summary ?? origin.title}” in ${from.name} (read_conversation id ${origin.id}, project ${from.id})` : text.trim()
    try {
      const id = tid ? (await api('POST', `/projects/${pid}/threads/${tid}/messages`, { text: body }), tid) : (await api<Thread>('POST', `/projects/${pid}/threads`, { text: body })).id
      setSent(`/p/${pid}/t/${id}`)
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <div class="overlay" onClick={onClose}>
      <div class="dialog elsewhere-dialog" onClick={(e) => e.stopPropagation()}>
        <header class="dialog-head">
          <SquareArrowOutUpRight size={18} />
          <div class="dialog-title">
            <b>{t('Run in another project')}</b>
          </div>
          <button class="icon-btn" title={t('Close')} onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        {sent ? (
          <p class="dialog-body">{tid ? t('Sent to “{title}” in {project}.', { title: threads?.find((th) => th.id === tid)?.title ?? '', project: target?.name ?? '' }) : t('Started a new conversation in {project}.', { project: target?.name ?? '' })}</p>
        ) : !others.length ? (
          <p class="dialog-body">{t('There is no other project yet.')}</p>
        ) : (
          <form
            class="dialog-body form"
            onSubmit={(e) => {
              e.preventDefault()
              send()
            }}
          >
            <label>
              {t('Project')}
              <select value={pid} onChange={(e) => (setPid(e.currentTarget.value), setTid(''))}>
                {others.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t('Conversation')}
              <select value={tid} onChange={(e) => setTid(e.currentTarget.value)}>
                <option value="">{t('New conversation')}</option>
                {threads
                  ?.filter((t) => !t.completed)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.summary ?? t.title}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              {t('Message')}
              <textarea
                rows={6}
                autoFocus
                value={text}
                onInput={(e) => setText(e.currentTarget.value)}
                onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && !e.isComposing && returnSends && (e.preventDefault(), e.currentTarget.form!.requestSubmit())}
              />
            </label>
            {origin && (
              <label class="check">
                <input type="checkbox" checked={withSource} onChange={(e) => setWithSource(e.currentTarget.checked)} /> {t('Say where it comes from, so the agent can read this conversation')}
              </label>
            )}
            {error && <div class="error-text">{error}</div>}
          </form>
        )}
        <footer class="dialog-foot">
          <span />
          {sent ? (
            <div class="pick-actions">
              <button class="ghost" onClick={onClose}>
                {t('Done')}
              </button>
              <button class="primary" onClick={() => (onClose(), go(sent))}>
                {t('Open conversation')} <ArrowRight size={15} />
              </button>
            </div>
          ) : (
            others.length > 0 && (
              <button class="primary" disabled={busy || !text.trim() || !pid} onClick={send}>
                <ArrowUp size={15} /> {busy ? t('Sending…') : tid ? t('Send') : t('Start')}
              </button>
            )
          )}
        </footer>
      </div>
    </div>
  )
}

function NewConversation({ project }: { project: Project }) {
  const [chosen, setAgent] = useState<AgentConfig | null>(null)
  const [fallback] = useApi<Fallback>('/fallback', (e) => e.type === 'settings' || e.type === 'status')
  // Until the user picks one, the composer shows the agent the request starts on. The project's agent goes along, so
  // the daemon makes the same switch and the project keeps its agent for when the limit has reset.
  const agent = chosen ?? freeAgent(project.agent, fallback)
  const [worktree, setWorktree] = useState<string | null>(null)
  const [fanout, setFanout] = useState<AgentConfig[] | null>(null)
  // #/p/<id>/new?voice=1, e.g. from a phone shortcut, starts recording right away, also when this view is open already.
  // The query leaves the address at once, so Back doesn't record again.
  const [voice, setVoice] = useState(0)
  useEffect(() => {
    const on = () => {
      if (new URLSearchParams(location.hash.split('?')[1]).get('voice') !== '1') return
      history.replaceState(null, '', location.hash.split('?')[0])
      setVoice((n) => n + 1)
    }
    on()
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  const send = async (text: string, attachments: Attachment[], opts?: { fast: true; astra?: boolean }) => {
    if (fanout) {
      const [first] = await api<Thread[]>('POST', `/projects/${project.id}/fanout`, { text, attachments, agents: fanout })
      return `/p/${project.id}/fan/${first.fanout!.id}`
    }
    const autoQuick = !opts && !chosen && agent === project.agent
    const t = await api<Thread>('POST', `/projects/${project.id}/threads`, { text, attachments, agent: chosen ?? project.agent, worktree, autoQuick, ...opts })
    return `/p/${project.id}/t/${t.id}`
  }
  return (
    <section class="thread new-thread">
      <div class="new-hero">
        <h1>{t('What do you want to build?')}</h1>
        <p class="muted">
          {t('Start a conversation in {name}. Each conversation gets its own agent session.', { name: project.name })}
        </p>
      </div>
      <Composer project={project} agent={agent} setAgent={setAgent} onSend={send} quick placeholder={t('Describe what you want…')} worktree={worktree} setWorktree={setWorktree} fanout={fanout} setFanout={setFanout} voice={voice} autoFocus />
    </section>
  )
}

// Between turns: the agent ended its turn without a conclusion and continues when its background work
// or CI is done, or Savor continues the turn once the usage limit it stopped at resets.
const waitingFor = (th: Thread) =>
  th.resumeAt ? t('Usage limit · continues {when}', { when: formatStamp(th.resumeAt) }) : th.ciWatch ? t('Waiting for CI · {sha}', { sha: th.ciWatch.sha.slice(0, 7) }) : t('Waiting for background work')
// What the daemon records as the error of a turn the user stopped. That is not a failure.
export const STOPPED = 'Turn stopped.'

interface ThreadData { thread: Thread; busy: boolean; waiting: boolean; background: boolean; startedAt?: string; drafts: Draft[]; answering: boolean; messages: Message[]; decisions: Decision[]; processes: Proc[] }

// How full the agent's context window is: a share of it once the agent has named its size, the tokens until then.
function ContextUse({ context: c }: { context: NonNullable<Thread['context']> }) {
  const share = c.window ? c.tokens / c.window : 0
  return (
    <span class={`status context${share >= 0.8 ? ' full' : ''}`} title={c.window ? t('{n} of {window} tokens in the agent\'s context window', { n: c.tokens.toLocaleString(), window: c.window.toLocaleString() }) : t('{n} tokens in the agent\'s context window', { n: c.tokens.toLocaleString() })}>
      {t('Context')} {c.window ? `${Math.round(share * 100)}%` : `${Math.round(c.tokens / 1000)}k`}
    </span>
  )
}

// `back` is where the arrow leads; set outside the project, a second button opens the conversation there.
// `next` lists the conversations that need you, so Finish & next can open the first other one.
// `siblings` are the project's conversations in the list's order, for the bar below a conversation on a phone.
// `plain` is the chat of academic writing: no browser, changes or terminal; its main conversation has no way back.
export function ThreadView({ project, threadId, back, next, siblings, plain }: { project: Project; threadId: string; back?: string; next?: string[]; siblings?: Thread[]; plain?: 'main' | 'side' }) {
  const base = `/projects/${project.id}/threads/${threadId}`
  const [data, reload, loadError] = useApi<ThreadData>(base, (e) => (e.threadId === threadId && ['message', 'thread', 'status'].includes(e.type)) || (e.projectId === project.id && e.type === 'processes'))
  // Back on screen, an open conversation counts as seen.
  useEffect(() => {
    const seen = () => !document.hidden && reload()
    document.addEventListener('visibilitychange', seen)
    return () => document.removeEventListener('visibilitychange', seen)
  }, [reload])
  const [activity] = useApi<ActivityEvent[]>(`${base}/activity`, (e) => e.threadId === threadId && (e.type === 'activity' || e.type === 'status'))
  const [plans] = useApi<Record<string, Plan>>(`${base}/plans`, (e) => e.threadId === threadId && (e.type === 'plan' || e.type === 'status'))
  const [links] = useApi<{ source: { project: { id: string; name: string; tint: string }; thread: Thread } | null; targets: { project: { id: string; name: string; tint: string }; thread: Thread }[] }>(data?.thread.inbox || data?.thread.routedFrom ? `${base}/links` : null, (e) => ['thread', 'status', 'projects'].includes(e.type))
  // Chat, browser or changes: the first preview of a conversation opens the browser, after that the last choice stands.
  const viewKey = `savor-view:${threadId}`
  const [view, setViewState] = useState(() => localStorage.getItem(viewKey))
  const [chatHidden, setChatHidden] = useState(false)
  const [activityOpen, setActivityOpen] = useState(false)
  // What the agent says while the chat is out of sight shows above the small composer.
  const [seen, setSeen] = useState(0)
  const composerHost = useMemo(() => {
    const el = document.createElement('div')
    el.className = 'composer-slot'
    return el
  }, [])
  const composerFocus = useRef<HTMLElement | null>(null)
  const mountComposer = useMemo(() => {
    const mount = () => {
      let previous: HTMLDivElement | null = null
      return (slot: HTMLDivElement | null) => {
        const active = composerHost.contains(document.activeElement) ? document.activeElement as HTMLElement : null
        if (!slot) {
          if (composerHost.parentElement === previous) composerFocus.current = active
          previous = null
          return
        }
        previous = slot
        if (composerHost.parentElement === slot) return
        slot.appendChild(composerHost)
        ;(active ?? composerFocus.current)?.focus({ preventScroll: true })
        composerFocus.current = null
      }
    }
    return { chat: mount(), floating: mount() }
  }, [])
  const narrow = useNarrow()
  // A suggestion taken up earlier must not come back when the view changes.
  const setView = useCallback((v: 'chat' | 'browser' | 'changes') => {
    localStorage.setItem(viewKey, v)
    setViewState(v)
    setDraft(undefined)
  }, [viewKey])
  // On a phone the page takes the whole view, so finding leads back to the chat.
  const openFind = () => {
    if (narrow) setView('chat')
    setChatHidden(false)
    setFind((f) => ({ ...f, open: true }))
  }
  const [draft, setDraft] = useState<string>()
  const [picked, setPicked] = useState<Picked[]>([])
  const [menu, setMenu] = useState(false)
  const [find, setFind] = useState<{ open: boolean; q: string; at: number }>({ open: false, q: '', at: 0 })
  // The changes shown: the worktree since it branched off, uncommitted changes, or a commit.
  const [source, setSource] = useState<Source | null>(null)
  const [review] = useApi<ReviewComment[]>(`${base}/review`, (e) => e.threadId === threadId && e.type === 'review')
  const saveReview = (comments: ReviewComment[]) => api('PUT', `${base}/review`, { comments })
  // Picked answers stay with their conversation like the composer's draft, until they are sent.
  const answersKey = `savor-answers:${threadId}`
  const [answers, setAnswers] = useState<Record<string, Pick>>(() => JSON.parse(localStorage.getItem(answersKey) ?? '{}'))
  useLayoutEffect(() => (Object.keys(answers).length ? localStorage.setItem(answersKey, JSON.stringify(answers)) : localStorage.removeItem(answersKey)), [answers])
  const listRef = useRef<HTMLDivElement>(null)
  const opened = useRef(false)
  const historyIds = useRef<Set<string>>()
  const findRef = useRef<HTMLInputElement>(null)

  // A finished conversation is not what the project's tab opens again; reopened, it is.
  useEffect(() => {
    if (!data) return
    const key = lastThreadKey(project.id)
    if (data.thread.completed) {
      if (localStorage.getItem(key) === threadId) localStorage.removeItem(key)
    } else if (location.hash === `#/p/${project.id}/t/${threadId}`) localStorage.setItem(key, threadId)
  }, [data?.thread.completed])

  const mode = plain ? 'chat' : view ?? (data?.thread.preview ? 'browser' : 'chat')
  // Browser and changes both sit beside the chat.
  const browserMode = mode !== 'chat'
  const floating = browserMode && (chatHidden || narrow)
  // Beside the page the conversation list makes room, as it always did.
  useHidePanel('list', browserMode)
  useHidePanel('main', browserMode && chatHidden && !narrow)
  useEffect(() => setSeen(data?.messages.length ?? 0), [floating, !data])
  useLayoutEffect(() => {
    const el = listRef.current
    if (!el || !data || find.open) return
    const frame = requestAnimationFrame(() => {
      // Opened, or just answered, an unfinished conversation starts at the top of its latest answer.
      const answered = !opened.current || data.messages.at(-1)?.kind === 'conclusion'
      const answer = answered && !data.thread.completed ? [...el.querySelectorAll<HTMLElement>('.msg.conclusion')].at(-1) : undefined
      el.scrollTop = answer ? answer.offsetTop - el.offsetTop - 20 : el.scrollHeight
      opened.current = true
    })
    return () => cancelAnimationFrame(frame)
  }, [data?.messages.length, data?.busy, browserMode, activityOpen, Object.keys(plans ?? {}).length])
  // Ctrl/⌘F searches the conversation instead of the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !e.shiftKey) {
        e.preventDefault()
        openFind()
        setTimeout(() => findRef.current?.select())
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [narrow])

  const matches = useMemo(() => {
    const q = find.q.trim().toLowerCase()
    if (!find.open || !q || !data) return []
    return data.messages.filter((m) => (m.text ?? '').toLowerCase().includes(q) || m.approval?.title.toLowerCase().includes(q)).map((m) => m.id)
  }, [find.open, find.q, data?.messages])
  const currentMatch = matches.length ? matches[((find.at % matches.length) + matches.length) % matches.length] : null
  const matchSet = useMemo(() => new Set(matches), [matches])
  useLayoutEffect(() => {
    if (currentMatch) document.getElementById(`msg-${currentMatch}`)?.scrollIntoView({ block: 'center' })
  }, [currentMatch])
  // What stop and finish do is known once the conversation has loaded, below.
  const keys = useRef<{ stop?: () => void; finish?: () => void }>({})
  // The questions card sends its answers through the composer, which hands its submit up here.
  const sendAnswers = useRef<(next: boolean) => void>()
  useShortcut('stop', () => keys.current.stop?.())
  useShortcut('finish', () => keys.current.finish?.())
  useShortcut('browser', () => setView(mode === 'browser' ? 'chat' : 'browser'))
  // What a message is drawn from keeps its identity until the conversation loads again or an answer is picked, so
  // whatever else changes here draws no message again.
  const rows = useMemo(() => {
    if (!data) return []
    let agent = data.messages.find((m) => m.modelInfo)?.modelInfo ?? data.thread.agent
    // A message's decisions in list order, looked up by id instead of scanning all of them per message.
    const index = new Map(data.decisions.map((d, i) => [d.id, i]))
    return data.messages.map((m) => {
      agent = m.modelInfo ?? agent
      const asked = m.decisionIds?.length ? m.decisionIds!.map((id) => index.get(id)).filter((i): i is number => i !== undefined).sort((a, b) => a - b).map((i) => data.decisions[i]) : NONE
      return { m: { ...m, modelInfo: agent }, decisions: asked }
    })
  }, [data])
  const attributedMessages = useMemo(() => rows.map((r) => r.m), [rows])
  const startWorkflow = useMemo(() => (data?.thread.workflow ? { ...data.thread.workflow, href: `#/p/${project.id}/workflows/${data.thread.workflow.id}` } : undefined), [data?.thread.workflow, project.id])
  const setAnswer = useCallback((id: string, a: Pick) => setAnswers((all) => ({ ...all, [id]: a })), [])
  const submitAnswers = useCallback((next: boolean) => sendAnswers.current?.(next), [])
  const showCommit = useCallback((hash: string) => {
    setSource(hash)
    setView('changes')
  }, [setView])
  const showBrowser = useCallback(() => setView('browser'), [setView])

  if (!data) return (
    <Panel id="main" title={t('Chat')}>
      <section class="thread">
        <div class="empty-state" role="status">
          <p>{loadError ? t('Could not load this conversation: {error}', { error: loadError.message }) : t('Loading conversation…')}</p>
          {loadError && <button class="ghost" onClick={reload}>{t('Try again')}</button>}
        </div>
      </section>
    </Panel>
  )
  const { thread, messages, decisions, busy, waiting } = data
  historyIds.current ??= new Set(messages.map((m) => m.id))
  // An agent can be stopped while it works, waits, or still runs background work after its conclusion.
  const stoppable = busy || waiting || data.background
  const elapsed = data.startedAt && <Elapsed since={data.startedAt} format={duration} />
  const send = (text: string, attachments: Attachment[] = [], opts?: { fast: true; astra?: boolean }) => api('POST', `${base}/messages`, { text, attachments, ...opts })
  // Claude Code and Codex take input within a running turn; it is queued first, so it is not lost when the turn just ended.
  const steer = async (text: string, attachments: Attachment[]) => {
    const m = await api<Message>('POST', `${base}/messages`, { text, attachments })
    await api('POST', `${base}/messages/${m.id}/steer`)
  }
  const setAgent = (agent: AgentConfig) => api('PATCH', base, { agent })
  const patch = (b: object) => api('PATCH', base, b)
  const stop = () => api('POST', `${base}/stop`)
  // A suggestion can also start its own conversation, with the same agent and in the same worktree.
  const sendNew = async (text: string) => {
    const t = await api<Thread>('POST', `/projects/${project.id}/threads`, { text, agent: thread.agent, worktree: thread.worktree?.branch ?? null })
    go(`/p/${project.id}/t/${t.id}`)
  }

  // Another agent's input leaves earlier questions open; the user's own passes over them.
  const lastUser = messages.map((m) => m.kind === 'user' && !m.from && !m.lane).lastIndexOf(true)
  const last = messages[messages.length - 1]
  const askedIds = new Set(messages.flatMap((m, i) => (i > lastUser || m.kind === 'question' ? m.decisionIds ?? [] : [])))
  const asked = decisions.filter((d) => !d.resolved && askedIds.has(d.id))
  const answering = asked.length
    ? {
        picked: asked.filter((d) => hasAnswer(answers[d.id])).length,
        total: asked.length,
        send: async (comment: string, attachments: Attachment[]) => {
          await api('POST', `${base}/decisions`, { answers: asked.map((d) => ({ id: d.id, ...answers[d.id] })), comment, attachments })
          setAnswers((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !asked.some((d) => d.id === id))))
        },
      }
    : undefined
  const lastConclusion = [...messages].reverse().find((m) => m.kind === 'conclusion')
  const showNext = !busy && last?.kind === 'conclusion' && !asked.length && last.suggestions?.length
  const canComplete = plain !== 'main' && !busy && !thread.completed && last?.kind === 'conclusion' && !asked.length
  const nextPath = next && nextOf(next)
  keys.current = { stop: stoppable ? stop : undefined, finish: canComplete ? () => patch({ completed: true }) : undefined }
  const queued = messages.filter((m) => m.kind === 'user' && m.delivered === false).length
  // A request's plan stands in front of what ended it: its conclusion or error, or the next input with a plan.
  // The plan of a request still open stays at the end, above the working row.
  const planAt = new Map<string, string>()
  let openPlan: string | null = null
  for (const m of messages) {
    const own = m.kind === 'user' && m.delivered !== false && plans?.[m.id] && (plans[m.id].steps.length || plans[m.id].agents.length)
    if (openPlan && (own || m.kind === 'conclusion' || m.kind === 'error')) {
      planAt.set(m.id, openPlan)
      openPlan = null
    }
    if (own) openPlan = m.id
  }
  const planCard = (id: string, live: boolean) => <PlanCard key={`plan-${id}`} plan={plans![id]} live={live} stop={(aid) => api('POST', `${base}/plans/agents/${encodeURIComponent(aid)}/stop`)} />
  // Same order as agents.stateOf: a question or a pending approval comes before the turn it waits in.
  const status = thread.needsYou
    ? { icon: <span class="ring needs" />, text: t('Your turn'), cls: 'needs' }
    : busy || waiting
      ? { icon: <span class="ring busy" />, text: busy ? t('Working') : waitingFor(thread), cls: 'working' }
      : thread.error === STOPPED
        ? { icon: <span class="ring" />, text: t('Stopped'), cls: '' }
      : thread.error
        ? { icon: <CircleAlert size={13} />, text: t('Error'), cls: 'error' }
        : thread.completed
          ? { icon: <span class="ring done" />, text: t('Finished'), cls: 'done' }
          : { icon: <span class="ring" />, text: t('Ready'), cls: '' }
  const running = activity?.filter((a) => !a.finishedAt && (!data.startedAt || a.time >= data.startedAt)).at(-1)
  const workingLabel = running ? { thinking: t('Thinking'), command: t('Running a command'), edit: t('Editing files'), note: t('Working') }[running.type] : t('Working')

  const rename = () => {
    const name = prompt(t('Label'), thread.label?.name ?? '')
    if (name !== null) patch({ label: name })
  }
  const fork = async () => {
    const t = await api<Thread>('POST', `${base}/fork`)
    go(`/p/${project.id}/t/${t.id}`)
  }
  // Claude Code's and Codex's own terminal UI resume the conversation's session.
  const inTerminal = ['claude', 'codex', 'opencode'].includes(thread.agent.provider) && thread.agentSessions.some((s) => s.provider === thread.agent.provider)
  const openInTerminal = async () => showTerminal((await api<{ id: string }>('POST', `${base}/terminal`)).id)
  const remove = async () => {
    if (!confirm(t('Delete this conversation and its history?'))) return
    await api('DELETE', base)
    go(back ?? `/p/${project.id}`)
  }
  const step = (dir: 1 | -1) => setFind((f) => ({ ...f, at: f.at + dir }))

  const toggleChat = () => {
    setChatHidden(!chatHidden)
    setDraft(undefined)
  }
  const showChat = () => (narrow ? setView('chat') : setChatHidden(false))
  const showActivity = () => {
    if (browserMode) setView('chat')
    setActivityOpen(true)
  }
  // On a phone and beside the preview, the header keeps only the menu and the switch.
  const compactHead = browserMode || narrow
  const said = thread.needsYou ? t('Your turn') : last && last.kind !== 'user' && messages.length > seen ? last.text : ''
  const bubble = busy || waiting ? (
    <button class="bubble" title={t('Show the conversation')} onClick={showChat}>
      <span class="spinner" /> {busy ? workingLabel : waitingFor(thread)}
      {elapsed && <span class="muted"> · {elapsed}</span>}
    </button>
  ) : said ? (
    <button class="bubble" title={t('Show the conversation')} onClick={showChat}>
      <ProviderIcon provider={last?.modelInfo?.provider ?? thread.agent.provider} size={15} /> <span>{said}</span>
    </button>
  ) : null
  const composer = (
    <Composer
      project={project}
      threadId={threadId}
      automatic={!!thread.workflow || thread.unattended || thread.inbox}
      agent={thread.agent}
      setAgent={setAgent}
      onSend={send}
      quick={!plain}
      onSteer={['claude', 'codex'].includes(thread.agent.provider) ? steer : undefined}
      busy={busy}
      onStop={stoppable ? stop : undefined}
      placeholder={floating ? t('Tell the agent what to change…') : busy ? t('Add a follow-up (queued until the agent is done)…') : t('Add a follow-up...')}
      draft={draft}
      picked={picked}
      clearPicked={(items) => setPicked((current) => current.filter((p) => !items.includes(p)))}
      review={review}
      removeReview={(remove) => api('PUT', `${base}/review`, { remove })}
      compact={floating}
      answering={answering}
      submitRef={sendAnswers}
      onNext={nextPath ? () => goNext(nextPath) : undefined}
      autoFocus
    />
  )

  return (
    <div class={`thread-layout ${browserMode ? 'browser' : ''}`}>
      {createPortal(composer, composerHost)}
      <Panel id="main" title={t('Chat')} class={`thread-layout ${browserMode ? 'browser' : ''}`}>
          <section class="thread">
            <header class="thread-head">
              {plain !== 'main' && (
                <a class="square back" href={`#${back ?? `/p/${project.id}`}`} title={plain ? t('Back to the chat') : t('All conversations')}>
                  <ArrowLeft size={17} />
                </a>
              )}
              {browserMode && (
                <button class="square list" title={t('Show conversations')} onClick={() => setView('chat')}>
                  <PanelLeft size={17} />
                </button>
              )}
              <div class="thread-head-text">
                <h1>{thread.summary ?? thread.title}</h1>
                <div class="thread-sub">
                  {back && (
                    <a href={`#/p/${project.id}/t/${threadId}`} title={t('Open in {name}', { name: project.name })}>
                      <ProjectTag project={project} />
                    </a>
                  )}
                  <Label label={thread.label} />
                  <span class={`status ${status.cls}`}>
                    {status.icon} {status.text}{status.cls === 'working' && busy && elapsed ? <> · {elapsed}</> : ''}
                  </span>
                  {data.background && !busy && !waiting && <span class="status">{t('Background work running')}</span>}
                  {stoppable && <button class="status stop-work" onClick={stop}>{t('Stop')}</button>}
                  {queued > 0 && <span class="status">{t('{n} queued', { n: queued })}</span>}
                  {thread.worktree && (
                    <span class="status worktree" title={thread.worktree.path}>
                      <GitBranch size={12} /> {thread.worktree.branch}
                    </span>
                  )}
                  {thread.fanout && (
                    <a class="status" href={`#/p/${project.id}/fan/${thread.fanout.id}`} title={t('Compare with the other agents')}>
                      <Split size={12} /> {t('Comparison')}
                    </a>
                  )}
                  {thread.fork && (
                    <a class="status fork" href={`#/p/${project.id}/t/${thread.parentId}`} title={t('Open the conversation this one branches off')}>
                      <GitFork size={12} /> {t('Fork')}
                    </a>
                  )}
                  {thread.context && <ContextUse context={thread.context} />}
                </div>
              </div>
              <div class="head-actions">
                {back && (
                  <a class="square" href={`#/p/${project.id}/t/${threadId}`} title={t('Open in {name}', { name: project.name })}>
                    <SquareArrowOutUpRight size={16} />
                  </a>
                )}
                {!compactHead && plain !== 'main' && (
                  <button class={`square ${thread.completed ? 'on' : ''}`} title={thread.completed ? t('Reopen') : t('Finish')} onClick={() => patch({ completed: !thread.completed })}>
                    <Check size={17} />
                  </button>
                )}
                <div class="group">
                  {!compactHead && (
                    <button class={`square ${find.open ? 'on' : ''}`} title={t('Find in conversation (Ctrl+F)')} onClick={() => setFind({ ...find, open: !find.open })}>
                      <Search size={17} />
                    </button>
                  )}
                  <div class="menu-anchor">
                    <button class="square" title={t('More')} onClick={() => setMenu(!menu)}>
                      <MoreHorizontal size={17} />
                    </button>
                    {menu && (
                      <div class="menu right" onClick={() => setMenu(false)}>
                        {compactHead && <button onClick={() => patch({ completed: !thread.completed })}>{thread.completed ? t('Reopen') : t('Finish')}</button>}
                        {compactHead && <button onClick={openFind}>{t('Find in conversation')}</button>}
                        {compactHead && <button onClick={showActivity}>{t('Show activity')}</button>}
                        {plain === 'main' && <button onClick={() => go(`/p/${project.id}/new`)}>{t('New chat')}</button>}
                        {!plain && <button onClick={rename}>{t('Rename label')}</button>}
                        {!busy && !plain && <button onClick={fork}>{t('Fork conversation')}</button>}
                        {!busy && inTerminal && !plain && <button onClick={openInTerminal}>{t('Open in terminal')}</button>}
                        {!plain && <button onClick={() => navigator.clipboard.writeText(`${project.path}/.savor/threads/${thread.id}/messages.jsonl`)}>{t('Copy file path')}</button>}
                        {stoppable && <button onClick={stop}>{t('Stop agent')}</button>}
                        <button class="danger" onClick={remove}>
                          {t('Delete conversation')}
                        </button>
                      </div>
                    )}
                  </div>
                  {!compactHead && (
                    <button class={`square ${activityOpen ? 'on' : ''}`} title={t('Activity')} onClick={() => setActivityOpen(!activityOpen)}>
                      <PanelRight size={17} />
                    </button>
                  )}
                </div>
                {!plain && <div class="modes">
                  <button class={mode === 'chat' ? 'on' : ''} aria-pressed={mode === 'chat'} title={t('Chat')} onClick={() => setView('chat')}>
                    <MessageSquare size={15} /> <span>{t('Chat')}</span>
                  </button>
                  <button class={mode === 'browser' ? 'on' : ''} aria-pressed={mode === 'browser'} title={t('Browser')} onClick={() => setView('browser')}>
                    <Globe size={15} /> <span>{t('Browser')}</span>
                  </button>
                  <button class={mode === 'changes' ? 'on' : ''} aria-pressed={mode === 'changes'} title={t('Changes')} onClick={() => setView('changes')}>
                    <FileDiff size={15} /> <span>{t('Changes')}</span>
                    {review?.length ? <i class="mode-count">{review.length}</i> : null}
                  </button>
                </div>}
              </div>
            </header>
            {links && (links.source || links.targets.length > 0) && (
              <div class="routing-links">
                {links.source && <a href={`#/all/inbox/${links.source.project.id}/${links.source.thread.id}`}>← {t('Inbox')} · {links.source.thread.summary ?? links.source.thread.title}</a>}
                {links.targets.map(({ project: target, thread: t }) => <a key={t.id} href={`#/all/inbox/${target.id}/${t.id}`}><span class={`ring ${RINGS[kindOf(t)]}`} />{target.name} · {t.summary ?? t.title}</a>)}
              </div>
            )}
            <ThreadWorkflows project={project} threadId={threadId} />
            <div class="thread-body">
                {find.open && (
                  <div class="find-bar">
                    <Search size={14} />
                    <input
                      ref={findRef}
                      autoFocus
                      placeholder={t('Find in conversation…')}
                      value={find.q}
                      onInput={(e) => setFind({ open: true, q: e.currentTarget.value, at: 0 })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') step(e.shiftKey ? -1 : 1)
                        if (e.key === 'Escape') setFind({ open: false, q: '', at: 0 })
                      }}
                    />
                    <span class="count">{find.q.trim() ? (matches.length ? t('{n} of {total}', { n: matches.indexOf(currentMatch!) + 1, total: matches.length }) : t('No matches')) : ''}</span>
                    <button class="icon-btn" title={t('Older match (Shift+Enter)')} disabled={!matches.length} onClick={() => step(-1)}>
                      <ChevronUp size={16} />
                    </button>
                    <button class="icon-btn" title={t('Newer match (Enter)')} disabled={!matches.length} onClick={() => step(1)}>
                      <ChevronDown size={16} />
                    </button>
                    <button class="icon-btn" title={t('Close (Esc)')} onClick={() => setFind({ open: false, q: '', at: 0 })}>
                      <X size={16} />
                    </button>
                  </div>
                )}

                <div class="messages" ref={listRef}>
                  {rows.map(({ m, decisions: asked }, i) => (
                    <Fragment key={m.id}>
                      {planAt.has(m.id) && planCard(planAt.get(m.id)!, false)}
                      <MessageItem
                        m={m}
                        history={historyIds.current!.has(m.id)}
                        provider={thread.agent.provider}
                        workflow={i === 0 ? startWorkflow : undefined}
                        decisions={asked}
                        active={i > lastUser || m.kind === 'question'}
                        answers={asked.length ? answers : NO_ANSWERS}
                        setAnswer={setAnswer}
                        send={submitAnswers}
                        base={base}
                        highlight={matchSet.has(m.id) ? find.q.trim() : ''}
                        match={matchSet.has(m.id) ? (m.id === currentMatch ? 'current' : 'match') : ''}
                        onCommit={showCommit}
                        preview={!browserMode && m.id === lastConclusion?.id && thread.preview}
                        onPreview={showBrowser}
                      />
                      {m.compacted && (
                        <div class="compacted-row">
                          {t('Context compacted while idle · {from}k → {to}k tokens', { from: Math.round(m.compacted.from / 1000), to: Math.round(m.compacted.to / 1000) })}
                        </div>
                      )}
                    </Fragment>
                  ))}
                  {openPlan && planCard(openPlan, busy || waiting)}
                  <Drafts key={threadId} threadId={threadId} data={data} base={base} list={listRef} />
                  {(busy || waiting) && (
                    <button class="working-row" title={t('Show activity')} onClick={showActivity}>
                      <span class="spinner" /> {busy ? workingLabel : waitingFor(thread)}{elapsed && <span class="muted"> · {elapsed}</span>} <ChevronRight size={13} />
                    </button>
                  )}
                  {showNext && lastConclusion ? (
                    <div class="next-actions">
                      <div class="next-head">{t('Next steps')}</div>
                      {lastConclusion.suggestions!.map((s) => (
                        <div class="next-row" key={s}>
                          <button class="next-text" onClick={() => send(s)}>
                            <span>{s}</span>
                            <span class="next-send">
                              <ArrowUp size={14} />
                            </span>
                          </button>
                          <button class="next-edit" title={t('Edit before sending')} onClick={() => setDraft(s)}>
                            <Pencil size={15} />
                          </button>
                          <button class="next-new" title={t('Start in a new conversation')} onClick={() => sendNew(s)}>
                            <MessageSquarePlus size={15} />
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>

                {canComplete && (
                  <div class="complete-actions">
                    <button class="mark-complete" onClick={() => patch({ completed: true })}>
                      <span>
                        <Check size={16} />
                      </span>
                      {t('Finish')}
                    </button>
                    {nextPath && (
                      <button class="mark-complete" onClick={() => patch({ completed: true }).then(() => goNext(nextPath))}>
                        <span>
                          <ArrowRight size={16} />
                        </span>
                        {t('Finish & next')}
                      </button>
                    )}
                  </div>
                )}
                {busy && nextPath && (
                  <div class="complete-actions">
                    <button class="mark-complete" title={t('Open the next conversation that needs you')} onClick={() => goNext(nextPath)}>
                      <span>
                        <ArrowRight size={16} />
                      </span>
                      {t('Next')}
                    </button>
                  </div>
                )}

            </div>
            {!floating && <div class="composer-slot" ref={mountComposer.chat} />}
          </section>
          {!browserMode && activityOpen && (
            <aside class="side-panel">
              <div class="panel-title">
                {t('Activity')}
                <button class="icon-btn" title={t('Close')} onClick={() => setActivityOpen(false)}>
                  <X size={15} />
                </button>
              </div>
              <ActivityLog events={activity ?? []} messages={attributedMessages} />
            </aside>
          )}
      </Panel>
      {browserMode && (
        <Panel id="stage" title={mode === 'changes' ? t('Changes') : t('Preview')}>
          <section class="stage">
            {mode === 'changes' ? (
              <Changes
                project={project}
                thread={thread}
                commits={[...messages].reverse().flatMap((m) => m.commits ?? [])}
                source={source ?? (thread.worktree ? 'base' : 'uncommitted')}
                setSource={setSource}
                comments={review ?? []}
                saveComments={saveReview}
                narrow={narrow}
                chatHidden={chatHidden}
                onToggleChat={toggleChat}
              />
            ) : (
              <Preview key={base} base={base} url={thread.preview} onPick={(p) => setPicked([...picked, p])} narrow={narrow} chatHidden={chatHidden} onToggleChat={toggleChat} />
            )}
            {floating && (
              <div class="float">
                {bubble}
                <div class="composer-slot" ref={mountComposer.floating} />
              </div>
            )}
          </section>
        </Panel>
      )}
      {narrow && siblings && (
        <ThumbBar project={project} threadId={threadId} siblings={siblings}>
          {siblings.map((t) => <ThreadCard key={t.id} project={project} thread={t} active={t.id === threadId} />)}
        </ThumbBar>
      )}
    </div>
  )
}

const NONE: Decision[] = []
const NO_ANSWERS: Record<string, Pick> = {}
const nothing = () => {}

// What the agent and the fast lane are writing, by lane, as it grows; each growth draws only this. A finished draft
// stays until the conversation has reloaded with its message, so the answer doesn't blink away in between.
function Drafts({ threadId, data, base, list }: { threadId: string; data: ThreadData; base: string; list: { current: HTMLDivElement | null } }) {
  const [drafts, setDrafts] = useState<Record<string, Draft & { done?: boolean }>>({})
  useEffect(() => {
    setDrafts((local) => {
      const next: Record<string, Draft> = {}
      for (const d of data.drafts) next[d.lane ?? 'agent'] = d
      // A reload may have started before the latest growth arrived, or before the draft began.
      for (const [lane, mine] of Object.entries(local)) {
        const d = next[lane]
        const writing = lane === 'fast' ? data.answering : data.busy
        if (!mine.done && writing && (!d || (mine.kind === d.kind && mine.text.startsWith(d.text)))) next[lane] = mine
      }
      return next
    })
  }, [data])
  useEvent((e) => {
    if (e.type !== 'draft' || e.threadId !== threadId) return
    const lane = e.lane ?? 'agent'
    setDrafts((ds) => (e.draft ? { ...ds, [lane]: e.draft } : ds[lane] ? { ...ds, [lane]: { ...ds[lane], done: true } } : ds))
  }, [threadId])
  // A growing answer stays in view while the user reads along at the end.
  useEffect(() => {
    const el = list.current
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight
  }, [drafts.agent?.text, drafts.fast?.text, data.answering])
  return (
    <>
      {['agent', 'fast'].map((lane) => {
        const d = drafts[lane]
        return d && <MessageItem key={`draft-${lane}`} m={{ id: `draft-${lane}`, ts: new Date().toISOString(), kind: d.kind, text: d.text, modelInfo: d.modelInfo, lane: d.lane }} drafting provider={data.thread.agent.provider} decisions={NONE} active={false} answers={NO_ANSWERS} setAnswer={nothing} send={nothing} base={base} highlight="" match="" onCommit={nothing} />
      })}
      {data.answering && (
        <div class="working-row fast">
          <span class="spinner" /> <Rabbit size={14} /> {t('The fast lane is answering…')}
          <button class="status stop-work" onClick={() => api('POST', base + '/stop-fast')}>{t('Stop')}</button>
        </div>
      )}
    </>
  )
}

// The workflows an agent saved in this conversation, so they can be paused or deleted where they came up.
function ThreadWorkflows({ project, threadId }: { project: Project; threadId: string }) {
  const base = `/projects/${project.id}/workflows`
  const [workflows] = useApi<Workflow[]>(base, (e) => e.type === 'workflows' && e.projectId === project.id)
  const mine = workflows?.filter((w) => w.threadId === threadId)
  if (!mine?.length) return null
  const remove = (w: Workflow) => confirm(t('Delete “{name}”?', { name: w.name })) && api('DELETE', `${base}/${w.id}`)
  const rows = mine.map((w) => (
    <div key={w.id} class="thread-wf">
      <a href={`#/p/${project.id}/workflows/${w.id}`}>
        <WorkflowIcon size={14} /> <b>{t(w.name)}</b>
      </a>
      <span class="muted">
        {schedule(w)}
        {w.nextRunAt && ` · ${t('Next run {when}', { when: when(w.nextRunAt) })}`}
      </span>
      {!w.enabled && <span class="off-badge">{t('Paused')}</span>}
      <span class="thread-wf-actions">
        <button class="ghost small" onClick={() => api('PUT', `${base}/${w.id}`, { enabled: !w.enabled })}>
          {w.enabled ? t('Pause') : t('Resume')}
        </button>
        <button class="ghost small danger" title={t('Delete workflow')} onClick={() => remove(w)}>
          <Trash2 size={13} />
        </button>
      </span>
    </div>
  ))
  if (mine.length === 1) return <div class="thread-workflows">{rows}</div>
  // Several fold into one line, so on a phone they don't push the conversation off the screen.
  return (
    <details class="thread-workflows">
      <summary>
        <WorkflowIcon size={14} /> {plural(mine.length, '{n} workflow from this conversation', '{n} workflows from this conversation')}
        <ChevronDown size={14} class="chev" />
      </summary>
      {rows}
    </details>
  )
}

function Avatar({ m, provider }: { m: Message; provider: string }) {
  if (m.kind === 'user') return <span class="msg-avatar user">{m.from ? <Bot size={14} /> : m.origin === 'remote' ? <Smartphone size={14} /> : <Monitor size={14} />}</span>
  return (
    <span class="msg-avatar">
      <ProviderIcon provider={m.modelInfo?.provider ?? provider} />
    </span>
  )
}

// Plain text with the find query highlighted.
// Every message of a search compiles the same query; the regex is kept for the query it was built for.
let builtFor: string | null = null
let built: RegExp | null = null
function Highlighted({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>
  if (q !== builtFor) {
    builtFor = q
    built = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi')
  }
  const parts = text.split(built!)
  return <>{parts.map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))}</>
}

const attachmentLabel = (name: string) => name.replace(/^[0-9a-f]{16}-/, '')

const INPUT_TYPES: Record<string, string> = { email: 'email', uri: 'url', date: 'date' }

// A form an MCP server asks the user to fill in, with the approval's options as its buttons.
function ApprovalForm({ a, submit }: { a: Approval; submit: (choice: string, content?: Record<string, unknown>) => Promise<unknown> }) {
  const fields = a.fields!
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(fields.map((f) => [f.name, f.default ?? (f.type === 'boolean' ? false : '')])))
  const [error, setError] = useState('')
  const set = (name: string, v: unknown) => setValues((vs) => ({ ...vs, [name]: v }))
  const send = (o: ApprovalOption) => {
    setError('')
    submit(o.id, o.kind === 'allow' ? values : undefined).catch((e: Error) => setError(e.message))
  }
  return (
    <form class="form approval-form" onSubmit={(e) => (e.preventDefault(), send(a.options.find((o) => o.kind === 'allow')!))}>
      {fields.map((f) => {
        const label = (
          <>
            {f.label}
            {f.required && ' *'} {f.description && <small class="muted">{f.description}</small>}
          </>
        )
        if (f.type === 'boolean')
          return (
            <label key={f.name} class="check">
              <input type="checkbox" checked={values[f.name] === true} onChange={(e) => set(f.name, e.currentTarget.checked)} /> {label}
            </label>
          )
        const v = values[f.name] as string | number
        return (
          <label key={f.name}>
            {label}
            {f.type === 'enum' ? (
              <select name={f.name} value={v} required={f.required} onChange={(e) => set(f.name, e.currentTarget.value)}>
                <option value="" />
                {f.options!.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : f.type === 'string' ? (
              <input name={f.name} type={INPUT_TYPES[f.format ?? ''] ?? 'text'} value={v} required={f.required} minLength={f.min} maxLength={f.max} onInput={(e) => set(f.name, e.currentTarget.value)} />
            ) : (
              <input name={f.name} type="number" step={f.type === 'integer' ? 1 : 'any'} value={v} required={f.required} min={f.min} max={f.max} onInput={(e) => set(f.name, e.currentTarget.value === '' ? '' : e.currentTarget.valueAsNumber)} />
            )}
          </label>
        )
      })}
      {error && <div class="banner">{error}</div>}
      <div class="row">
        {a.options.map((o) =>
          o.kind === 'allow' ? (
            <button key={o.id} type="submit" class="primary">
              {o.label}
            </button>
          ) : (
            <button key={o.id} type="button" class="ghost" onClick={() => send(o)}>
              {o.label}
            </button>
          ),
        )}
      </div>
    </form>
  )
}

// Drawn again only when one of its own props changes: `provider` is the conversation's agent, for messages that name none.
const MessageItem = memo(function MessageItem({ m, history, provider, workflow, decisions, active, answers, setAnswer, send, base, highlight, match, onCommit, preview, onPreview, drafting }: { history?: boolean; drafting?: boolean; m: Message; provider: string; workflow?: NonNullable<Thread['workflow']> & { href: string }; decisions: Decision[]; active: boolean; answers: Record<string, Pick>; setAnswer: (id: string, a: Pick) => void; send: (next: boolean) => void; base: string; highlight: string; match: string; onCommit: (hash: string) => void; preview?: string | false | null; onPreview?: () => void }) {
  const motion = history ? '' : 'incoming'
  const [approvalError, setApprovalError] = useState('')
  const [copyState, setCopyState] = useState('')
  useEffect(() => {
    if (!copyState) return
    const timer = setTimeout(() => setCopyState(''), 2000)
    return () => clearTimeout(timer)
  }, [copyState])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(m.text ?? '')
      setCopyState(t('Copied'))
    } catch {
      setCopyState(t('Could not copy'))
    }
  }
  const who = m.kind === 'user' ? (m.origin === 'remote' ? `${t('You')} · ${m.device ?? t('remote device')}` : t('You')) : m.lane ? t('Fast lane') : (PROVIDER_NAMES[m.modelInfo?.provider ?? provider] ?? m.modelInfo?.provider ?? provider)
  const worked = m.workTiming && Date.parse(m.workTiming.finishedAt) - Date.parse(m.workTiming.startedAt)
  const queued = m.kind === 'user' && m.delivered === false
  const [open, setOpen] = useState(false)

  // The message that starts a workflow run is the workflow, not something the user typed: its instructions fold away.
  if (workflow && m.kind === 'user') {
    return (
      <div class={`msg wf-start ${match} ${motion}`} id={`msg-${m.id}`}>
        <button class="wf-chip" aria-expanded={open || !!match} onClick={() => setOpen(!open)}>
          <WorkflowIcon size={15} /> <b>{workflow.name}</b>
          <span>
            {runTrigger(workflow)} · {formatTime(m.ts)}
          </span>
          <ChevronRight size={14} />
        </button>
        {(open || match) && (
          <div class="wf-chip-body">
            <div class="plain"><Highlighted text={m.text ?? ''} q={highlight} /></div>
            <a href={workflow.href}>
              <WorkflowIcon size={14} /> {t('Open workflow')}
            </a>
          </div>
        )}
      </div>
    )
  }

  if (m.kind === 'approval') {
    const a = m.approval!
    return (
      <div class={`msg ${match} ${motion}`} id={`msg-${m.id}`}>
        <div class="msg-head">
          <Avatar m={m} provider={provider} /> <b>{who}</b> <span class="muted">{formatTime(m.ts)}</span>
        </div>
        <div class="msg-card approval">
          <div class="approval-title">
            <ShieldQuestion size={16} /> {a.title ?? t('Permission request')}
          </div>
          {a.detail && <pre>{a.requiresTerminal ? a.detail : a.detail.slice(0, 1500)}</pre>}
          {a.status === 'pending' && approvalError && <p class="error-text">{approvalError}</p>}
          {a.url && (
            <a class="approval-link" href={a.url} target="_blank" rel="noreferrer">
              {a.url}
            </a>
          )}
          {a.status === 'pending' && a.fields ? (
            <ApprovalForm a={a} submit={(choice, content) => api('POST', `${base}/approvals/${m.id}`, { choice, content })} />
          ) : a.status === 'pending' && a.options?.length ? (
            <div class="row">
              {a.options.map((o) => (
                <button key={o.id} class={o.kind === 'allow' ? 'primary' : 'ghost'} onClick={() => api('POST', `${base}/approvals/${m.id}`, { choice: o.id }).catch((e) => setApprovalError(t(e.message)))}>
                  {t(o.label)}
                </button>
              ))}
            </div>
          ) : (
            <div class="muted">{a.expired ? t('Expired: the agent stopped waiting for an answer') : (a.options?.find((o) => o.id === a.choice)?.label ?? cap(a.status))}</div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div class={`msg ${m.kind} ${m.from ? 'from-agent' : ''} ${queued ? 'queued' : ''} ${drafting ? 'drafting' : ''} ${m.lane ? 'fast-lane' : ''} ${match} ${motion}`} id={`msg-${m.id}`} aria-busy={drafting || undefined}>
      <div class="msg-head">
        <Avatar m={m} provider={provider} />{' '}
        {m.from ? (
          <a class="from-agent-link" href={`#/p/${m.from.projectId}/t/${m.from.threadId}`} title={t('Open the conversation that sent this')}>
            <b>{t('Agent')} · {m.from.label}</b> ({m.from.project})
          </a>
        ) : (
          <b>{who}</b>
        )}{' '}
        <span class="muted">{formatTime(m.ts)}</span>
        {worked ? <span class="muted">{t('Worked for {time}', { time: duration(worked) })}</span> : null}
        {m.kind === 'question' && <span class="muted">{t('Your turn')}</span>}
        {m.kind === 'user' && m.lane && <span class="lane-chip"><Rabbit size={12} /> {t('Quick question')}</span>}
        {m.handedOff && <span class="lane-chip" title={t('The fast lane needs help from the agent or is unavailable.')}><Rabbit size={12} /> {t('Passed to the agent')}</span>}
        {m.modelInfo?.model && <span class="muted">{m.modelInfo.model}{m.modelInfo.reasoning && ` · ${t('{level} effort', { level: effortLabel(m.modelInfo.reasoning) })}`}</span>}
        {m.text && <button class="icon-btn copy-message" title={copyState || t('Copy message')} aria-label={copyState || t('Copy message')} onClick={copy}>{copyState === 'Copied' ? <Check size={13} /> : <Copy size={13} />}</button>}
        {copyState && <span class="muted" role="status">{copyState}</span>}
      </div>
      {(m.text || m.images?.length || m.files?.length) && (
        <div class={`msg-card ${m.kind}${m.kind === 'error' && m.text === STOPPED ? ' stopped' : ''}`}>
          {m.images?.length ? (
            <div class="msg-images">
              {m.images.map((img) => (
                <AttachmentImage key={img} path={`/api${base}/attachments/${img}`} />
              ))}
            </div>
          ) : null}
          {m.files?.length ? (
            <div class="msg-files">
              {m.files.map((f) => (
                <a key={f} href={`/api${base}/attachments/${f}`} download={attachmentLabel(f)}>
                  <Paperclip size={12} /> {attachmentLabel(f)}
                </a>
              ))}
            </div>
          ) : null}
          {m.text && (m.kind === 'user' ? <UserText text={m.text} q={highlight} /> : <Markdown text={m.kind === 'error' || m.kind === 'update' ? tx(m.text) : m.text} />)}
          {m.commits?.length ? (
            <div class="commits">
              {m.commits.map((c) => (
                <button key={c} class="commit" title={t('Show what {commit} changed', { commit: c })} onClick={() => onCommit(c)}>
                  <GitBranch size={12} /> {c.slice(0, 7)}
                </button>
              ))}
            </div>
          ) : null}
          {preview && (
            <button class="preview-card" onClick={onPreview}>
              <span class="tile">
                <Globe size={16} />
              </span>
              <span>
                <b>{t('Preview')}</b>
                <small>{preview.replace(/^https?:\/\//, '')}</small>
              </span>
              <span class="preview-open">
                {t('Open browser')} <ArrowRight size={14} />
              </span>
            </button>
          )}
        </div>
      )}
      {queued && (
        <div class="queued-row">
          <b>{t('Queued')}</b> <span>{t('Sent after the current turn')}</span>
          {['claude', 'codex'].includes(provider) && <button onClick={() => api('POST', `${base}/messages/${m.id}/steer`)}>{t('Add to this turn')}</button>}
          <button onClick={() => api('POST', `${base}/send-now`)}>{t('Stop work and send now')}</button>
          <button class="danger" onClick={() => api('DELETE', `${base}/messages/${m.id}`)}>
            {t('Remove')}
          </button>
        </div>
      )}
      {decisions.length > 0 && <Questions decisions={decisions} active={active} answers={answers} setAnswer={setAnswer} send={send} />}
    </div>
  )
})

function AttachmentImage({ path }: { path: string }) {
  const [src, setSrc] = useState('')
  useEffect(() => {
    let url = ''
    transport.imageUrl(path).then((u) => setSrc((url = u)))
    return () => url.startsWith('blob:') && URL.revokeObjectURL(url)
  }, [path])
  return src ? (
    <a href={src} target="_blank" rel="noreferrer">
      <img src={src} alt="" />
    </a>
  ) : null
}

type Pick = { selected?: number; answer?: string }
const hasAnswer = (a?: Pick) => a?.selected !== undefined || !!a?.answer?.trim()
const growToFit = (el: HTMLTextAreaElement | null) => {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = el.scrollHeight + 'px'
}

// The answers are picked here and sent from the composer, together with an optional comment.
function Questions({ decisions, active, answers, setAnswer, send }: { decisions: Decision[]; active: boolean; answers: Record<string, Pick>; setAnswer: (id: string, a: Pick) => void; send: (next: boolean) => void }) {
  const open = active && decisions.some((d) => !d.resolved)
  const n = decisions.length

  return (
    <div
      class="questions"
      // A click on an option leaves the focus there, so Enter sends from the options like from the comment box, Alt+Enter also opens the next conversation.
      onKeyDown={(e) => {
        if (open && e.key === 'Enter' && !e.shiftKey && !e.isComposing && (returnSends ? ['INPUT', 'TEXTAREA'] : ['INPUT']).includes((e.target as HTMLElement).tagName)) {
          e.preventDefault()
          send(e.altKey)
        }
      }}
    >
      {decisions.map((d, i) => {
        const a = answers[d.id] ?? {}
        const other = a.selected === undefined && !!a.answer?.trim()
        return (
          <div class="question" key={d.id}>
            <div class="q-title">
              {n > 1 && <span class="q-num">{i + 1}</span>} {d.title}
            </div>
            {d.body && <Markdown text={d.body} />}
            {open ? (
              <div class="options">
                {d.options
                  .map((o, oi) => ({ o, oi }))
                  .sort((x, y) => Number(y.oi === d.recommended) - Number(x.oi === d.recommended))
                  .map(({ o, oi }) => (
                    <label key={oi} class={`option ${oi === d.recommended ? 'recommended' : ''} ${a.selected === oi ? 'selected' : ''}`}>
                      <input type="radio" name={d.id} checked={a.selected === oi} onChange={() => setAnswer(d.id, { ...a, selected: oi })} />
                      <span>{o}</span>
                      {oi === d.recommended && <span class="recommended-pill">{t('Recommended')}</span>}
                    </label>
                  ))}
                <label class={`option other ${other ? 'selected' : ''}`}>
                  <input type="radio" name={d.id} checked={other} onChange={(e) => (e.currentTarget.nextElementSibling as HTMLElement).focus()} />
                  <textarea
                    class="other-answer"
                    rows={1}
                    ref={growToFit}
                    placeholder={d.options.length ? t('Something else…') : t('Your answer…')}
                    value={a.answer ?? ''}
                    onFocus={() => a.answer?.trim() && setAnswer(d.id, { answer: a.answer })}
                    onInput={(e) => {
                      growToFit(e.currentTarget)
                      setAnswer(d.id, { answer: e.currentTarget.value })
                    }}
                  />
                </label>
              </div>
            ) : (
              <div class="answered">
                {d.resolved && (d.selected != null || d.answer != null) ? (
                  <>
                    <Check size={14} /> {d.selected != null ? d.options[d.selected] : d.answer}
                  </>
                ) : d.resolved ? (
                  <span class="muted">{t('Skipped')}</span>
                ) : (
                  <span class="muted">{t('Not answered')}</span>
                )}
              </div>
            )}
          </div>
        )
      })}
      {open && <div class="q-hint">{n === 1 ? t('Pick an answer and send from the box below. You can add a comment there.') : t('Pick an answer for each question and send from the box below. You can add a comment there.')}</div>}
    </div>
  )
}

const stepIcon = (status: PlanStep['status'] | PlanAgent['status']) =>
  status === 'done' ? <Check size={14} class="plan-done" /> : status === 'active' || status === 'running' ? <span class="spinner small" /> : status === 'failed' ? <CircleAlert size={14} class="plan-failed" /> : status === 'stopped' ? <X size={14} /> : <span class="ring" />

function StepRows({ steps }: { steps: PlanStep[] }) {
  return (
    <>
      {steps.map((s, i) => (
        <div key={i} class={`plan-step s-${s.status}`}>
          <span class="plan-icon">{stepIcon(s.status)}</span>
          <span>{s.status === 'active' && s.active ? `${s.active}…` : s.text}</span>
        </div>
      ))}
    </>
  )
}



// The agent's todo list and the subagents and background commands it runs. While the agent works it is a
// card with the open steps, done ones folded away; afterwards a single line that opens it again. What still
// runs after the conclusion can be stopped from there.
function PlanCard({ plan, live, stop }: { plan: Plan; live: boolean; stop: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const done = plan.steps.filter((s) => s.status === 'done')
  const subagents = plan.agents.filter((a) => a.kind === 'agent').length
  const commands = plan.agents.length - subagents
  const running = plan.agents.filter((a) => a.status === 'running').length
  const agentNote = [subagents && plural(subagents, '{n} agent', '{n} agents'), commands && plural(commands, '{n} background command', '{n} background commands'), running && t('{n} running', { n: running })].filter(Boolean).join(' · ')
  const agents = plan.agents.length > 0 && (
    <>
      {plan.steps.length > 0 && <div class="plan-sub">{t('Agents & background work')}</div>}
      {plan.agents.map((a) => {
        const what = [a.kind === 'command' ? t('Background command') : a.type || t('Agent'), a.status === 'running' ? a.doing !== a.name && a.doing : t(cap(a.status))].filter(Boolean).join(' · ')
        return (
          <div key={a.id} class={`plan-agent s-${a.status}`}>
            <span class="plan-icon">{stepIcon(a.status)}</span>
            <span class="plan-who">
              <b>{a.name}</b>
              <small title={what}>{what}</small>
            </span>
            <span class="plan-time">{a.finishedAt ? short(Date.parse(a.finishedAt) - Date.parse(a.startedAt)) : a.status === 'running' && <Elapsed since={a.startedAt} />}</span>
            {a.status === 'running' && a.stoppable && (
              <button class="plan-stop" title={t('Stop {name}', { name: a.name })} onClick={() => stop(a.id)}>
                {t('Stop')}
              </button>
            )}
          </div>
        )
      })}
    </>
  )
  if (!live) {
    const summary = plan.steps.length > 0 && (done.length === plan.steps.length ? plural(done.length, 'Plan · {n} step done', 'Plan · {n} steps done') : t('Plan · {done} of {n} steps done', { done: done.length, n: plan.steps.length }))
    return (
      <div class="plan-done-line">
        <button class="plan-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span class="plan-icon">{stepIcon(running ? 'running' : done.length === plan.steps.length ? 'done' : 'pending')}</span>
          <span>{[summary, agentNote].filter(Boolean).join(' · ')}</span>
          <ChevronRight size={13} />
        </button>
        {open && (
          <div class="plan-body">
            <StepRows steps={plan.steps} />
            {agents}
          </div>
        )}
      </div>
    )
  }
  return (
    <div class="plan-card">
      <div class="plan-head">
        <b>{plan.steps.length ? t('Plan') : t('Agents & background work')}</b>
        {plan.steps.length > 0 && <span>{t('{n} of {total}', { n: done.length, total: plan.steps.length })}</span>}
      </div>
      {plan.steps.length > 0 && (
        <div class="plan-bar">
          <i style={{ width: `${(done.length / plan.steps.length) * 100}%` }} />
        </div>
      )}
      {done.length > 0 && (
        <button class="plan-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span class="plan-icon">{!open && stepIcon('done')}</span>
          <span>{t('{n} done', { n: done.length })}</span>

          <ChevronRight size={13} />
        </button>
      )}
      <StepRows steps={open ? plan.steps : plan.steps.filter((s) => s.status !== 'done')} />
      {agents}
    </div>
  )
}
