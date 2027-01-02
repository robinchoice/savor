import { Fragment, type JSX } from 'preact'
import { useMemo, useState } from 'preact/hooks'
import { ArrowRight, Check, CheckCheck, ChevronDown, ListChecks, Plus, Clock, Pause, Play, Smartphone, SquareArrowOutUpRight, Trash2, TriangleAlert, X } from 'lucide-preact'
import { api, avatarStyle, formatStamp, go, initial, kindOf, noticeOf, NOTICES, RINGS, useApi, type NoticeType, type AgentConfig, type ApprovalOption, type Attachment, type Decision, type Project, type Thread, type Workflow } from './api'
import { Composer } from './Composer'
import { byUrgency, ContextActions, Elapsed, NextButton, plain, ThreadCard, ThreadView } from './Conversations'
import { Panel } from './Layout'
import { resultLabel, schedule, when } from './Workflows'
import { setPrefs, usePrefs } from './prefs'
import { offerUndo, UndoToast } from './Swipe'
import { plural, t } from './i18n'

type Of<T> = T & { projectId: string }
// Conversations that need you also bring what to answer.
type Listed = Of<Thread> & { approval?: { messageId: string; options: ApprovalOption[] } | null; decisions?: Decision[] }
interface Overview { threads: Listed[]; workflows: Of<Workflow>[] }
// Workflows that may do the same job twice: the same name, or prompts that share many words.
interface Group { key: string; workflows: Of<Workflow>[]; why: string; strong: boolean }

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])
// Share of the words in either prompt that are in both. Unrelated prompts in the same style stay under 0.2.
function overlap(x: Set<string>, y: Set<string>) {
  const both = [...x].filter((w) => y.has(w)).length
  return both / (x.size + y.size - both || 1)
}

// Each prompt's words are built once, not once per pair.
function duplicates(workflows: Of<Workflow>[]): Group[] {
  const groupKey = (list: Of<Workflow>[]) => list.map((w) => `${w.projectId}/${w.id}`).sort().join('+')
  const describe = (list: Of<Workflow>[], first: string) => {
    const crons = new Set(list.map((w) => w.cron ?? ''))
    const on = list.filter((w) => w.enabled).length
    return [first, crons.size === 1 && list[0].cron && t('same schedule ({schedule})', { schedule: schedule(list[0]) }), t('{on} of {n} on', { on, n: list.length })].filter(Boolean).join(' · ')
  }
  const byName = new Map<string, Of<Workflow>[]>()
  for (const w of workflows) {
    const group = byName.get(norm(w.name))
    if (group) group.push(w)
    else byName.set(norm(w.name), [w])
  }
  const groups: Group[] = [...byName.values()].filter((l) => l.length > 1).map((l) => ({ key: groupKey(l), workflows: l, why: describe(l, t('Same name')), strong: true }))
  const promptWords = new Map(workflows.map((w) => [w, words(w.prompt)]))
  workflows.forEach((a, i) =>
    workflows.slice(i + 1).forEach((b) => {
      const share = norm(a.name) !== norm(b.name) && overlap(promptWords.get(a)!, promptWords.get(b)!)
      if (share && share >= 0.2) groups.push({ key: groupKey([a, b]), workflows: [a, b], why: describe([a, b], t('Similar prompt ({n} % shared words)', { n: Math.round(share * 100) })), strong: false })
    }),
  )
  return groups
}

const Avatar = ({ project }: { project?: Project }) => (
  <span class="avatar small" style={avatarStyle(project?.tint ?? '#63636b')}>
    {initial(project?.name ?? '?')}
  </span>
)

// Routes: all[/inbox[/new | /:pid/:tid] | /board[/:pid] | /workflows]
export function AllProjects({ projects, section, rest, importText }: { projects: Project[]; section?: string; rest: string[]; importText?: string }) {
  const [data] = useApi<Overview>('/overview', (e) => ['projects', 'thread', 'status', 'workflows'].includes(e.type))
  const { boardProject } = usePrefs()
  const byId = new Map(projects.map((p) => [p.id, p]))
  if (section === 'inbox') return <AllInbox threads={data?.threads} projects={projects} byId={byId} rest={rest} />
  if (section === 'board')
    return (
      <div class="page">
        <AllBoard threads={data?.threads} projects={projects} byId={byId} only={byId.get(rest[0] ?? boardProject)} />
      </div>
    )
  return <div class="page">{section === 'workflows' ? <AllWorkflows workflows={data?.workflows} byId={byId} /> : <AllOverview data={data} projects={projects} byId={byId} importText={importText} />}</div>
}

const threadHref = (t: Of<Thread>) => `#/all/inbox/${t.projectId}/${t.id}`
// When each project's conversations last changed, in one walk of them all.
const lastActiveOf = (threads: Of<Thread>[]) => {
  const last = new Map<string, string>()
  for (const t of threads) {
    const was = last.get(t.projectId) ?? ''
    if (t.updatedAt > was) last.set(t.projectId, t.updatedAt)
  }
  return last
}
// Earlier conversations by how long ago they changed.
function dayOf(iso: string) {
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 86_400_000)
  return days <= 0 ? t('Today') : days === 1 ? t('Yesterday') : days < 7 ? t('This week') : t('Older')
}
const EARLIER = 12

// First what waits for you, then what runs and what is new, then the rest as a quieter archive.
function AllOverview({ data, projects, byId, importText }: { data?: Overview; projects: Project[]; byId: Map<string, Project>; importText?: string }) {
  const [only, setOnly] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const threads = data?.threads ?? []
  const shown = threads.filter((t) => !only || t.projectId === only)
  const open = shown.filter((t) => !t.completed)
  const blocking = (t: Thread) => ['approval', 'question', 'failed'].includes(t.waitsFor?.reason ?? '')
  const waiting = open.filter(blocking).sort((a, b) => a.waitsFor!.since.localeCompare(b.waitsFor!.since))
  const working = open.filter((t) => !t.waitsFor && (t.busy || t.waiting))
  const results = open.filter((t) => t.waitsFor?.reason === 'new').sort((a, b) => b.waitsFor!.since.localeCompare(a.waitsFor!.since))
  const listed = new Set([...waiting, ...working, ...results])
  const earlier = shown.filter((t) => !listed.has(t)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  const lastByPid = lastActiveOf(threads)
  const visible = more ? earlier : earlier.slice(0, EARLIER)
  const runs = (data?.workflows ?? []).filter((w) => w.enabled && w.nextRunAt && (!only || w.projectId === only)).sort((a, b) => a.nextRunAt!.localeCompare(b.nextRunAt!)).slice(0, 5)
  const avatar = (t: Of<Thread>) => !only && <Avatar project={byId.get(t.projectId)} />
  const pick = (pid: string | null) => setOnly(pid === only ? null : pid)

  return (
    <div class="all-overview">
      <div class="all-main">
        <div class="all-head">
          <h1>{only ? byId.get(only)?.name : t('Across your projects')}</h1>
          {only ? (
            <button class="muted" onClick={() => setOnly(null)}>{t('← All projects')}</button>
          ) : (
            <p class="muted">
              {t('{waiting} wait for you · {working} working', { waiting: waiting.length, working: working.length })} · {plural(results.length, '{n} new result', '{n} new results')}
            </p>
          )}
        </div>
        <div class="project-chips">
          <button class={`project-chip ${only ? '' : 'on'}`} onClick={() => setOnly(null)}>{t('All')}</button>
          {projects.map((p) => (
            <button key={p.id} class={`project-chip ${only === p.id ? 'on' : ''}`} onClick={() => pick(p.id)}>
              <Avatar project={p} /> {p.name}
              {p.counts.blocked > 0 && <span class="ring needs" />}
            </button>
          ))}
        </div>
        <StartAnywhere projects={projects} initial={only} importText={importText} />

        {data && (
          <>
            <div class={`all-sec ${waiting.length ? 'attn' : ''}`}>
              {waiting.length ? <>{t('Waiting for you')} <span>{waiting.length}</span></> : t('Nothing waits for you')}
            </div>
            {waiting.map((t) => <WaitCard key={t.id} t={t} project={byId.get(t.projectId)} />)}

            {working.length > 0 && <div class="all-sec">{t('Working')} <span>{working.length}</span></div>}
            {working.map((th) => (
              <a key={th.id} class="all-row" href={threadHref(th)}>
                <span class="ring busy" />
                <span class="all-row-text">
                  <span class="all-row-title">{th.summary ?? th.title}</span>
                  <span class="all-row-sub">{th.waiting && !th.busy ? t('Waiting for background work') : th.step ?? t('Working')}{th.workflow && t(' · workflow')}</span>
                </span>
                {avatar(th)}
                <span class="ov-meta">{th.startedAt && <Elapsed since={th.startedAt} />}</span>
              </a>
            ))}

            {results.length > 0 && <div class="all-sec">{t('New results')} <span>{results.length}</span></div>}
            {results.map((t) => (
              <a key={t.id} class="all-row" href={threadHref(t)}>
                <span class="ring unread" />
                <span class="all-row-text">
                  <span class="all-row-title">{t.summary ?? t.title}</span>
                  <span class="all-row-sub">{plain(t.waitsFor!.text)}</span>
                </span>
                {avatar(t)}
                <span class="ov-meta">{formatStamp(t.waitsFor!.since)}</span>
              </a>
            ))}

            {earlier.length > 0 && <div class="all-sec">{t('Earlier')}</div>}
            {visible.map((th, i) => (
              <Fragment key={th.id}>
                {dayOf(th.updatedAt) !== dayOf(visible[i - 1]?.updatedAt ?? '') && <div class="all-day">{dayOf(th.updatedAt)}</div>}
                <a class="ov-row quiet" href={threadHref(th)}>
                  <span class={`ring ${RINGS[kindOf(th)]}`} />
                  <span class="ov-title">{th.summary ?? th.title}</span>
                  {th.workflow && <span class="ov-tag">{t('workflow')}</span>}
                  {avatar(th)}
                  <span class="ov-meta">{formatStamp(th.updatedAt)}</span>
                </a>
              </Fragment>
            ))}
            {earlier.length > EARLIER && !more && (
              <button class="all-more" onClick={() => setMore(true)}>
                {plural(earlier.length - EARLIER, 'Show {n} older conversation', 'Show {n} older conversations')}
              </button>
            )}
            {!threads.length && <p class="muted center">{t('No conversations yet.')}</p>}
          </>
        )}
      </div>

      <aside class="all-rail">
        <div class="all-sec">{t('Projects')}</div>
        <div class="rail-box">
          {projects.map((p) => (
            <button key={p.id} class={`rail-project ${only === p.id ? 'on' : ''}`} onClick={() => pick(p.id)}>
              <Avatar project={p} />
              <span class="rail-name">{p.name}</span>
              {p.counts.blocked > 0 && <span class="dot-count">◉ {p.counts.blocked}</span>}
              {p.counts.working > 0 && <span class="ring busy" />}
              <span class="ov-meta">{lastByPid.get(p.id) && formatStamp(lastByPid.get(p.id)!)}</span>
            </button>
          ))}
        </div>
        {runs.length > 0 && (
          <>
            <div class="all-sec">{t('Next runs')}</div>
            <div class="rail-box">
              {runs.map((w) => (
                <a key={`${w.projectId}/${w.id}`} class="rail-run" href={`#/p/${w.projectId}/workflows/${w.id}`}>
                  <Avatar project={byId.get(w.projectId)} />
                  <span class="rail-name">{t(w.name)}</span>
                  <span class="ov-meta">{formatStamp(w.nextRunAt!)}</span>
                </a>
              ))}
            </div>
          </>
        )}
      </aside>
      <UndoToast />
    </div>
  )
}

// One approval or one question with options, answered in place. The answer reaches the agent only
// after a few seconds, so it can be taken back; "Why?" shows the agent's reasoning.
function QuickAnswer({ t: th, children }: { t: Listed; children?: JSX.Element }) {
  const [sent, setSent] = useState(false)
  const [why, setWhy] = useState(false)
  const decision = th.decisions?.length === 1 && th.decisions[0].options.length ? th.decisions[0] : null
  if (!th.approval && !decision) return children ? <div class="wait-actions">{children}</div> : null
  const base = `/projects/${th.projectId}/threads/${th.id}`
  const stop = (e: Event) => {
    e.preventDefault()
    e.stopPropagation()
  }
  const hold = (label: string, body: object) => (e: Event) => {
    stop(e)
    setSent(true)
    api<{ id: string; ms: number }>('POST', `${base}/held`, body)
      .then(({ id, ms }) => offerUndo(t('Answered: {label}', { label }), () => api('DELETE', `/held/${id}`).then(() => setSent(false)), ms))
      .catch(() => setSent(false))
  }
  if (sent)
    return (
      <div class="wait-actions">
        <span class="muted small">{t('Answered')}</span>
        {children}
      </div>
    )
  return (
    <div class="quick-answer" onClick={stop}>
      <div class="wait-actions">
        {th.approval
          ? th.approval.options.map((o, i) => (
              <button key={o.id} class={i === 0 ? 'primary small' : 'ghost small'} onClick={hold(o.label, { approval: th.approval!.messageId, choice: o.id })}>
                {o.label}
              </button>
            ))
          : decision!.options.map((o, i) => (
              <button key={o} class={i === decision!.recommended ? 'primary small' : 'ghost small'} onClick={hold(o, { decision: decision!.id, selected: i })}>
                {o}
              </button>
            ))}
        {decision?.body && (
          <button class="why-btn" onClick={(e) => (stop(e), setWhy(!why))}>
            {why ? t('Hide why') : t('Why?')}
          </button>
        )}
        {children}
      </div>
      {why && decision && <div class="why-text">{decision.body}</div>}
    </div>
  )
}

const REASONS: Record<string, string> = { approval: t('Approval'), question: t('Question'), failed: t('Failed') }

// The question itself, answerable in place when it is one approval or one question.
function WaitCard({ t: th, project }: { t: Listed; project?: Project }) {
  const w = th.waitsFor!
  const decision = th.decisions?.length === 1 ? th.decisions[0] : null
  return (
    <div class={`wait-card ${w.reason}`}>
      <div class="wait-top">
        <Avatar project={project} /> {project?.name}
        {th.worktree && <span class="ov-tag">{th.worktree.branch}</span>}
        {th.workflow && <span class="ov-tag">{t('workflow')}</span>}
        <span class="ov-meta">{formatStamp(w.since)}</span>
      </div>
      <a class="wait-title" href={threadHref(th)}>{th.summary ?? th.title}</a>
      <div class="wait-ask">
        <span class="wait-reason">{w.reason === 'question' && w.more ? t('{n} questions', { n: w.more + 1 }) : REASONS[w.reason]}</span>
        {w.reason === 'failed' ? plain(w.text) : w.text}
      </div>
      <QuickAnswer t={th}>
        <a class="wait-open" href={threadHref(th)}>
          {w.reason === 'question' && !decision ? t('Answer') : t('Open conversation')} <ArrowRight size={13} />
        </a>
      </QuickAnswer>
    </div>
  )
}

type InboxFilter = 'all' | NoticeType | 'working'

// The open conversations of every project in one list, the chosen one beside it. Filters by the type
// of the latest notice; several conversations or a whole filter can be marked read at once.
function AllInbox({ threads, projects, byId, rest }: { threads?: Listed[]; projects: Project[]; byId: Map<string, Project>; rest: string[] }) {
  const [filter, setFilter] = useState<InboxFilter>('all')
  const [picked, setPicked] = useState<Set<string> | null>(null)
  const [pid, tid] = rest
  const project = byId.get(pid)
  // Newest input or notice first: reading a conversation doesn't move it.
  const at = (t: Thread) => [t.inputAt ?? '', t.notice?.at ?? ''].sort().at(-1) || t.updatedAt
  const open = (threads ?? []).filter((t) => !t.completed && byId.has(t.projectId)).sort((a, b) => at(b).localeCompare(at(a)))
  const test = (f: InboxFilter) => (t: Thread) => (f === 'all' ? true : f === 'working' ? kindOf(t) === 'working' : noticeOf(t) === f)
  // Questions, approvals and errors stay until they are dealt with; read only takes the rest off the counts.
  const blocking = (t: Thread) => ['approval', 'question', 'failed'].includes(t.waitsFor?.reason ?? '')
  const fresh = (t: Thread) => t.unread || blocking(t)
  const readable = (t: Listed) => t.unread && !blocking(t)
  const shown = open.filter(test(filter))
  const forYou = byUrgency(open.filter((t) => !!t.waitsFor))
  const nextPaths = forYou.map((t) => `/all/inbox/${t.projectId}/${t.id}`)
  const tab = (id: InboxFilter, label: string) => {
    const n = open.filter(test(id)).filter(id === 'working' ? () => true : fresh).length
    return (
      <button class={`filter ${filter === id ? 'active' : ''} ${id === 'ask' && n ? 'attention' : ''}`} onClick={() => setFilter(id)}>
        {id !== 'all' && id !== 'working' && <span class={`notice notice-dot n-${id}`} />}
        {label} {n > 0 && <b>{n}</b>}
      </button>
    )
  }
  const key = (t: Listed) => `${t.projectId}/${t.id}`
  const markRead = (list: Listed[]) => {
    const unread = list.filter(readable).map((t) => ({ projectId: t.projectId, threadId: t.id }))
    setPicked(null)
    if (!unread.length) return
    api('POST', '/threads/read', { threads: unread, unread: false }).then(() =>
      offerUndo(t('{n} marked read', { n: unread.length }), () => api('POST', '/threads/read', { threads: unread, unread: true })),
    )
  }
  const toggle = (t: Listed) => (e: Event) => {
    e.preventDefault()
    const next = new Set(picked)
    if (!next.delete(key(t))) next.add(key(t))
    setPicked(next)
  }
  return (
    <div class={`conversations all-inbox ${tid || pid === 'new' ? 'has-detail' : ''}`}>
      <Panel id="list" title={t('Inbox')}>
        <aside class="conv-list">
          <div class="conv-head">
            <h2>{t('Inbox')}</h2>
            {picked ? (
              <button class="ghost small" onClick={() => setPicked(null)}>{t('Cancel')}</button>
            ) : (
              <>
                <button class="icon-btn" title={t('Select several')} onClick={() => setPicked(new Set())}>
                  <ListChecks size={17} />
                </button>
                <button class="icon-btn" title={filter === 'all' ? t('Mark everything in the inbox read') : t('Mark everything in this filter read')} disabled={!shown.some(readable)} onClick={() => markRead(shown)}>
                  <CheckCheck size={17} />
                </button>
                <NextButton paths={nextPaths} />
                <a class="new-btn" href="#/all/inbox/new" title={t('New conversation')}>
                  <Plus size={18} />
                </a>
              </>
            )}
          </div>
          <div class="filters wrap">
            {tab('all', t('All'))}
            {(Object.keys(NOTICES) as NoticeType[]).map((type) => tab(type, NOTICES[type].plural))}
            {tab('working', t('Working'))}
          </div>
          <div class="cards">
            {shown.map((t, i) => (
              <Fragment key={t.id}>
                {dayOf(at(t)) !== dayOf(shown[i - 1] ? at(shown[i - 1]) : '') && <div class="all-day">{dayOf(at(t))}</div>}
                {picked ? (
                  <div class="pick-row" onClickCapture={toggle(t)}>
                    <span class={`pick ${picked.has(key(t)) ? 'on' : ''}`}>{picked.has(key(t)) && <Check size={12} />}</span>
                    <ThreadCard project={byId.get(t.projectId)!} thread={t} active={false} href={threadHref(t)} badge />
                  </div>
                ) : (
                  <ThreadCard project={byId.get(t.projectId)!} thread={t} active={t.id === tid} href={threadHref(t)} badge>
                    {t.needsYou ? <QuickAnswer t={t} /> : null}
                  </ThreadCard>
                )}
              </Fragment>
            ))}
            {threads && !shown.length && <p class="muted center">{filter !== 'all' ? t('No open conversations in this filter.') : t('No open conversations.')}</p>}
          </div>
          {picked && (
            <div class="pick-bar">
              <span>{t('{n} selected', { n: picked.size })}</span>
              {picked.size < shown.length ? (
                <button class="ghost small" onClick={() => setPicked(new Set(shown.map(key)))}>{t('Select all {n}', { n: shown.length })}</button>
              ) : (
                <button class="ghost small" onClick={() => setPicked(new Set())}>{t('Select none')}</button>
              )}
              <button class="primary small" disabled={!picked.size} onClick={() => markRead(shown.filter((t) => picked.has(key(t))))}>
                {t('Mark read')}
              </button>
            </div>
          )}
        </aside>
      </Panel>
      <UndoToast />
      {project && tid ? (
        <>
          <ThreadView key={tid} project={project} threadId={tid} back="/all/inbox" next={nextPaths} />
          <ContextActions project={project} projects={projects} threadId={tid} inbox />
        </>
      ) : (
        <Panel id="main" title={t('New conversation')}>
          <section class="thread new-thread">
            <div class="new-hero">
              <h1>{t('What do you want to build?')}</h1>
              <p class="muted">{t('Start a conversation in any project, or pick one from the list.')}</p>
            </div>
            <StartAnywhere projects={projects} initial={null} autoFocus />
          </section>
        </Panel>
      )}
    </div>
  )
}

interface BacklogItem { id: string; title: string; createdAt: string; projectId: string; origin?: 'local' | 'remote' }

// What to start next and what agents work on now. Questions and results stay in Overview and Inbox.
function AllBoard({ threads, projects, byId, only }: { threads?: Listed[]; projects: Project[]; byId: Map<string, Project>; only?: Project }) {
  const [backlog] = useApi<{ items: BacklogItem[] }>('/backlog', (e) => ['backlog', 'projects'].includes(e.type))
  const [byProject, setByProject] = useState(false)
  const [dragged, setDragged] = useState<BacklogItem | null>(null)
  const [over, setOver] = useState(false)
  const [menu, setMenu] = useState(false)
  const choose = (pid: string | null) => {
    setPrefs({ boardProject: pid })
    setMenu(false)
    go(pid ? `/all/board/${pid}` : '/all/board')
  }
  const shown = (pid: string) => (only ? pid === only.id : byId.has(pid))
  const running = (threads ?? []).filter((t) => !t.completed && !t.waitsFor && (t.busy || t.waiting))
  const doing = running.filter((t) => shown(t.projectId))
  const items = (backlog?.items ?? []).filter((i) => shown(i.projectId))
  // Cards per project for the project menu, so it shows where anything is open without filtering each one.
  const cards = new Map<string, number>()
  for (const x of [...(backlog?.items ?? []), ...running])
    cards.set(x.projectId, (cards.get(x.projectId) ?? 0) + 1)
  const total = projects.reduce((n, p) => n + (cards.get(p.id) ?? 0), 0)
  // One project needs neither groups nor a name on every card.
  const named = !byProject && !only
  const remove = (item: BacklogItem) => api('DELETE', `/projects/${item.projectId}/backlog/${item.id}`)
  const start = async (item: BacklogItem) => {
    await api('POST', `/projects/${item.projectId}/threads`, { text: item.title })
    await remove(item)
  }
  // By project, each project's cards follow its name in the order of the tabs.
  const grouped = <T extends { projectId: string }>(list: T[], render: (x: T) => preact.JSX.Element) =>
    byProject && !only
      ? projects
          .filter((p) => list.some((x) => x.projectId === p.id))
          .map((p) => (
            <Fragment key={p.id}>
              <div class="board-group">
                <Avatar project={p} /> {p.name}
              </div>
              {list.filter((x) => x.projectId === p.id).map(render)}
            </Fragment>
          ))
      : list.map(render)
  const backlogCard = (item: BacklogItem) => (
    <div key={item.id} class="board-card" draggable onDragStart={(e) => (e.dataTransfer!.setData('text/plain', item.title), setDragged(item))} onDragEnd={() => (setDragged(null), setOver(false))}>
      <div class="board-card-top">
        {named && (
          <>
            <Avatar project={byId.get(item.projectId)} /> {byId.get(item.projectId)?.name}
          </>
        )}
        <span class="ov-meta">
          {item.origin === 'remote' && <span title={t('Added from a paired device')}><Smartphone size={12} /></span>} {formatStamp(item.createdAt)}
        </span>
      </div>
      <div class="board-title">{item.title}</div>
      <div class="board-actions">
        <button class="ghost small" onClick={() => start(item)}>
          <Play size={12} /> {t('Start')}
        </button>
        <button class="ghost small" onClick={() => remove(item)}>
          {t('Delete')}
        </button>
      </div>
    </div>
  )
  const drop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    if (dragged) start(dragged)
    setDragged(null)
  }
  return (
    <div class="board">
      <div class="board-head">
        <h1>{t('Board')}</h1>
        <span class="muted small wide-only">{t('What to start next and what runs now.')}</span>
        <div class="menu-anchor">
          <button class="pill" onClick={() => setMenu(!menu)}>
            {only ? (
              <>
                <Avatar project={only} /> {only.name}
              </>
            ) : (
              t('All projects')
            )}{' '}
            <ChevronDown size={14} />
          </button>
          {menu && (
            <div class="menu right">
              <button class={only ? '' : 'selected'} onClick={() => choose(null)}>
                {t('All projects')} <small class="board-menu-count">{total || ''}</small>
              </button>
              {projects.map((p) => (
                <button key={p.id} class={`${only?.id === p.id ? 'selected' : ''} ${cards.get(p.id) ? '' : 'board-menu-empty'}`} onClick={() => choose(p.id)}>
                  <Avatar project={p} /> {p.name} <small class="board-menu-count">{cards.get(p.id) || ''}</small>
                </button>
              ))}
            </div>
          )}
        </div>
        {!only && (
          <div class="filters">
            <button class={`filter ${byProject ? '' : 'active'}`} onClick={() => setByProject(false)}>{t('Flat')}</button>
            <button class={`filter ${byProject ? 'active' : ''}`} onClick={() => setByProject(true)}>{t('By project')}</button>
          </div>
        )}
      </div>
      <div class="board-cols">
        <section class="board-col">
          <div class="board-col-head">
            {t('Backlog')} <span>{items.length}</span>
          </div>
          <div class="board-col-body">
            <AddToBacklog key={only?.id} projects={projects} initial={only?.id ?? null} />
            {grouped(items, backlogCard)}
          </div>
        </section>
        <section class={`board-col ${over ? 'over' : ''}`} onDragOver={(e) => dragged && (e.preventDefault(), setOver(true))} onDragLeave={() => setOver(false)} onDrop={drop}>
          <div class="board-col-head">
            <span class="ring busy" /> {t('Doing')} <span>{doing.length}</span>
          </div>
          <div class="board-col-body">
            {grouped(doing, (th) => (
              <a key={th.id} class="board-card" href={threadHref(th)}>
                <div class="board-card-top">
                  {named && (
                    <>
                      <Avatar project={byId.get(th.projectId)} /> {byId.get(th.projectId)?.name}
                    </>
                  )}
                  {th.workflow && <span class="ov-tag">{t('workflow')}</span>}
                  <span class="ov-meta">{th.startedAt && <Elapsed since={th.startedAt} />}</span>
                </div>
                <div class="board-title">{th.summary ?? th.title}</div>
                <div class="all-row-sub">{th.waiting && !th.busy ? t('Waiting for background work') : th.step ?? t('Working')}</div>
              </a>
            ))}
            <p class="muted small center">{dragged ? t('Drop here to start it') : doing.length ? '' : t('No agent works right now. Start something from the backlog.')}</p>
          </div>
        </section>
      </div>
    </div>
  )
}

// A line to do later, or to start right away, in any project.
function AddToBacklog({ projects, initial }: { projects: Project[]; initial: string | null }) {
  const [text, setText] = useState('')
  const [chosen, setChosen] = useState<string | null>(null)
  const [menu, setMenu] = useState(false)
  const project = projects.find((p) => p.id === (chosen ?? initial)) ?? projects.find((p) => p.pinned) ?? projects[0]
  if (!project) return null
  const add = async (now: boolean) => {
    const title = text.trim()
    if (!title) return
    setText('')
    await (now ? api('POST', `/projects/${project.id}/threads`, { text: title }) : api('POST', `/projects/${project.id}/backlog`, { title }))
  }
  return (
    <div class="board-add">
      <textarea
        rows={2}
        maxLength={300}
        placeholder={t('Add something to do later…')}
        value={text}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), add(false))}
      />
      <div class="board-add-row">
        <div class="menu-anchor">
          <button class="pill" onClick={() => setMenu(!menu)}>
            <Avatar project={project} /> {project.name} <ChevronDown size={14} />
          </button>
          {menu && (
            <div class="menu">
              {projects.map((p) => (
                <button key={p.id} onClick={() => (setChosen(p.id), setMenu(false))}>
                  <Avatar project={p} /> {p.name}
                </button>
              ))}
            </div>
          )}
        </div>
        <span class="spacer" />
        <button class="ghost small" disabled={!text.trim()} onClick={() => add(false)}>
          {t('Add')}
        </button>
        <button class="primary small" disabled={!text.trim()} title={t('Start a conversation with it now')} onClick={() => add(true)}>
          {t('Start now')}
        </button>
      </div>
    </div>
  )
}

// A new conversation in any project, without opening it first.
function StartAnywhere({ projects, initial, autoFocus, importText }: { projects: Project[]; initial: string | null; autoFocus?: boolean; importText?: string }) {
  const [chosen, setChosen] = useState<string | null>(null)
  const [menu, setMenu] = useState(false)
  const kontor = projects.find((p) => p.type === 'kontor')
  const automatic = !!kontor && (importText !== undefined || (chosen ?? initial ?? 'auto') === 'auto')
  const project = automatic ? kontor : projects.find((p) => p.id === (chosen ?? initial)) ?? projects.find((p) => p.pinned) ?? projects[0]
  const [agent, setAgent] = useState<AgentConfig | null>(null)
  const [imported, setImported] = useState(false)
  if (!project) return null
  const consumeImport = () => {
    setChosen(automatic ? 'auto' : project.id)
    setAgent(null)
    setImported(true)
    const [route, query] = location.hash.split('?')
    const params = new URLSearchParams(query)
    params.delete('text')
    history.replaceState(null, '', `${location.pathname}${location.search}${route}${params.size ? `?${params}` : ''}`)
    dispatchEvent(new HashChangeEvent('hashchange'))
  }
  const send = async (text: string, attachments: Attachment[], opts?: { fast: true; astra?: boolean }) => {
    const autoQuick = !opts && !agent && !imported && importText === undefined
    const t = await api<Thread>('POST', `/projects/${project.id}/threads`, { text, attachments, agent: agent ?? project.agent, inbox: automatic, autoQuick, ...opts })
    return `/all/inbox/${project.id}/${t.id}`
  }
  const choose = (pid: string) => {
    setChosen(pid)
    setAgent(null)
    setMenu(false)
  }
  return (
    <div class="start-anywhere">
      <div class="menu-anchor">
        <button class="pill" onClick={() => setMenu(!menu)}>
          {t('Start in')} {automatic ? t('Automatic · via {name}', { name: project.name }) : <><Avatar project={project} /> {project.name}</>} <ChevronDown size={14} />
        </button>
        {menu && (
          <div class="menu">
            {kontor && <button onClick={() => choose('auto')}>{t('Automatic · via {name}', { name: kontor.name })}</button>}
            {projects.map((p) => (
              <button key={p.id} onClick={() => choose(p.id)}>
                <Avatar project={p} /> {p.name}
              </button>
            ))}
          </div>
        )}
      </div>
      {imported && <p class="muted">{t('From your shortcut · review and send')}</p>}
      <Composer automatic={automatic} key={project.id} project={project} agent={agent ?? project.agent} setAgent={setAgent} onSend={send} quick placeholder={automatic ? t('What needs doing? Projects are chosen automatically…') : t('Start a conversation in {name}…', { name: project.name })} autoFocus={autoFocus} importText={importText} onImport={consumeImport} />
    </div>
  )
}

type WorkflowFilter = 'all' | 'on' | 'scheduled' | 'needs'

function AllWorkflows({ workflows, byId }: { workflows?: Of<Workflow>[]; byId: Map<string, Project> }) {
  const { notDuplicates } = usePrefs()
  const [filter, setFilter] = useState<WorkflowFilter>('all')
  const [comparing, setComparing] = useState<string | null>(null)
  const all = workflows ?? []
  // Grouped once per workflow list: this runs on every render of the page.
  const groups = useMemo(() => duplicates(all).filter((g) => !notDuplicates.includes(g.key)), [all, notDuplicates])
  const flagBy = useMemo(() => {
    const flagBy = new Map<Of<Workflow>, Group>()
    for (const g of groups) for (const w of g.workflows) if (!flagBy.has(w)) flagBy.set(w, g)
    return flagBy
  }, [groups])
  const flag = (w: Of<Workflow>) => flagBy.get(w)
  const test: Record<WorkflowFilter, (w: Workflow) => boolean> = { all: () => true, on: (w) => w.enabled, scheduled: (w) => !!w.cron, needs: (w) => w.lastRun?.status === 'needs' }
  const tab = (id: WorkflowFilter, label: string) => (
    <button class={`filter ${filter === id ? 'active' : ''}`} onClick={() => setFilter(id)}>
      {label} <b>{all.filter(test[id]).length}</b>
    </button>
  )
  const shown = all.filter(test[filter])
  const projectIds = [...new Set(shown.map((w) => w.projectId))].sort((a, b) => (byId.get(a)?.name ?? '').localeCompare(byId.get(b)?.name ?? ''))
  const shownByPid = new Map<string, Of<Workflow>[]>()
  for (const w of shown) {
    const group = shownByPid.get(w.projectId)
    if (group) group.push(w)
    else shownByPid.set(w.projectId, [w])
  }
  const compared = groups.find((g) => g.key === comparing)

  return (
    <div class="overview">
      <h1>{t('Workflows in all projects')}</h1>
      {groups.length > 0 && (
        <div class="dup-box">
          <div class="dup-head">
            <TriangleAlert size={15} /> {plural(groups.length, '{n} possible duplicate', '{n} possible duplicates')}
          </div>
          {groups.map((g) => (
            <div key={g.key} class={`dup ${g.strong ? '' : 'soft'}`}>
              {g.workflows.map((w, i) => (
                <span key={w.id} class="dup-item">
                  {i > 0 && <span class="muted">{g.strong ? '+' : '≈'}</span>}
                  {(!g.strong || i === 0) && <b>{w.name}</b>}
                  <Avatar project={byId.get(w.projectId)} /> {byId.get(w.projectId)?.name}
                </span>
              ))}
              <span class="muted small">{g.why}</span>
              <span class="dup-actions">
                <button class="ghost small" onClick={() => setComparing(g.key)}>
                  {t('Compare')}
                </button>
                <button class="ghost small" onClick={() => setPrefs({ notDuplicates: [...notDuplicates, g.key] })}>
                  {t('Not a duplicate')}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
      <div class="filters">
        {tab('all', t('All'))}
        {tab('on', t('On'))}
        {tab('scheduled', t('Scheduled'))}
        {tab('needs', t('Your turn'))}
      </div>
      <div>
        {projectIds.map((pid) => (
          <div key={pid}>
            <div class="menu-label ov-group">
              <Avatar project={byId.get(pid)} /> {byId.get(pid)?.name}
            </div>
            {shownByPid.get(pid)!.map((w) => {
              const g = flag(w)
              return (
                <a key={w.id} class="ov-row" href={`#/p/${pid}/workflows/${w.id}`}>
                  <span class="ov-title">{t(w.name)}</span>
                  {g && <span class={`ov-flag ${g.strong ? '' : 'soft'}`}>{g.strong ? t('duplicate') : t('similar')}</span>}
                  <span class="ov-meta wide-only">
                    <Clock size={12} /> {schedule(w)}
                  </span>
                  <span class="ov-meta wide-only">{w.lastRun ? `${resultLabel(w.lastRun)} · ${when(w.lastRun.at)}` : t('Never ran')}</span>
                  <span class={w.enabled ? 'on-badge' : 'off-badge'}>{w.enabled ? t('On') : t('Off')}</span>
                </a>
              )
            })}
          </div>
        ))}
        {workflows && !shown.length && <p class="muted center">{filter !== 'all' ? t('No workflows in this filter.') : t('No workflows in any project yet.')}</p>}
      </div>
      {compared && <Compare group={compared} byId={byId} onClose={() => setComparing(null)} />}
    </div>
  )
}

// The copies side by side. Words a prompt shares with every other copy are marked.
function Compare({ group, byId, onClose }: { group: Group; byId: Map<string, Project>; onClose: () => void }) {
  const base = (w: Of<Workflow>) => `/projects/${w.projectId}/workflows/${w.id}`
  const toggle = (w: Of<Workflow>) => api('PUT', base(w), { ...w, enabled: !w.enabled })
  const remove = (w: Of<Workflow>) => {
    // Once a pair loses a copy it is no longer a group, and the dialog closes by itself.
    if (confirm(t('Delete “{name}” in {project}?', { name: w.name, project: byId.get(w.projectId)?.name ?? '' }))) api('DELETE', base(w))
  }
  const marked = (w: Of<Workflow>) => {
    const others = group.workflows.filter((o) => o !== w).map((o) => words(o.prompt))
    return w.prompt.split(/([\p{L}\p{N}]{4,})/gu).map((part, i) => (i % 2 && others.every((o) => o.has(part.toLowerCase())) ? <mark key={i}>{part}</mark> : part))
  }
  return (
    <div class="overlay" onClick={onClose}>
      <div class="dialog compare-dialog" onClick={(e) => e.stopPropagation()}>
        <header class="dialog-head">
          <TriangleAlert size={18} />
          <div class="dialog-title">
            <b>{group.workflows.map((w) => t(w.name)).filter((n, i, l) => l.indexOf(n) === i).join(' ≈ ')}</b>
            <small class="muted">{group.why}</small>
          </div>
          <button class="icon-btn" title={t('Close')} onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <div class="compare">
          {group.workflows.map((w) => (
            <div key={`${w.projectId}/${w.id}`} class="compare-side">
              <div class="row">
                <Avatar project={byId.get(w.projectId)} /> <b>{byId.get(w.projectId)?.name}</b>
                <span class={w.enabled ? 'on-badge' : 'off-badge'}>{w.enabled ? t('On') : t('Off')}</span>
              </div>
              <small class="muted">
                {schedule(w)} · {w.lastRun ? t('last run {when}', { when: when(w.lastRun.at) })
 : t('never ran')}
              </small>
              <pre class="compare-prompt">{marked(w)}</pre>
              <div class="row">
                <button class="ghost small" onClick={() => go(`/p/${w.projectId}/workflows/${w.id}`)}>
                  <SquareArrowOutUpRight size={13} /> {t('Open')}
                </button>
                <button class="ghost small" onClick={() => toggle(w)}>
                  {w.enabled ? <Pause size={13} /> : <Play size={13} />} {w.enabled ? t('Pause') : t('Enable')}
                </button>
                <button class="ghost small danger" onClick={() => remove(w)}>
                  <Trash2 size={13} /> {t('Delete')}
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
