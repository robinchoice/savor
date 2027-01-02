import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { ArrowRight, ArrowUp, AtSign, CornerDownRight, Bookmark, Check, ChevronDown, Download, FileText, FolderGit2, GitBranch, ListPlus, MessageSquare, Mic, Paperclip, Plus, RotateCw, ShieldAlert, Sparkles, Split, Square, Workflow as WorkflowIcon, X, Zap, Crosshair, BookOpen, Rabbit } from 'lucide-preact'
import { agentFor, api, go, returnSends, agentSummary, attachmentFromFile, describeModel, effortLabel, modelName, manualOnly, PROVIDER_NAMES, useAgents, useApi, DEFAULT_PROVIDERS, type ModelInfo, type AgentConfig, type Attachment, type Doc, type Project, type ProviderInfo, type Preset, type Skill, type Workflow } from './api'
import { ProviderIcon } from './Conversations'
import { useShortcut } from './Shortcuts'
import { megabytes, ModelMissing, NothingHeard, record, type Recording, type VoiceModels } from './voice'
import { UsageBars, useUsage } from './Usage'
import { reviewMessage, type ReviewComment } from './Changes'
import { fanoutBranches } from '../shared/fanout'
import { plural, t, tx } from './i18n'
import { focusContext, shortName, StudyContext } from './cite'

export interface Picked { selector: string; text: string; html: string; styles: Record<string, string>; url: string }

interface Props {
  project: Project
  agent: AgentConfig
  setAgent: (a: AgentConfig) => Promise<unknown> | void
  // `fast`: the fast lane answers, without waiting for the agent (quick).
  onSend: (text: string, attachments: Attachment[], opts?: { fast: true; astra?: boolean }) => Promise<string | void>
  // Offers the fast lane: a quick answer from a fast model without tools, which passes on what needs the agent.
  quick?: boolean
  automatic?: boolean
  // While the agent works: send into its running turn instead of queueing.
  onSteer?: (text: string, attachments: Attachment[]) => Promise<void>
  busy?: boolean
  // Set while there is an agent to stop: in a turn, or with background work between turns.
  onStop?: () => void
  placeholder: string
  draft?: string
  importText?: string
  onImport?: () => void
  picked?: Picked[]
  clearPicked?: (items: Picked[]) => void
  // Line comments from the changes view go along with the next message.
  review?: ReviewComment[]
  removeReview?: (comments: ReviewComment[]) => void
  autoFocus?: boolean
  // Git runs in this conversation's worktree when it has one.
  threadId?: string
  // New conversations can ask for a worktree of a new branch.
  worktree?: string | null
  setWorktree?: (branch: string | null) => void
  // New conversations can send the prompt to several agents at once, each in a new worktree.
  fanout?: AgentConfig[] | null
  setFanout?: (agents: AgentConfig[] | null) => void
  // Above 0: a large microphone button that records on arrival and again whenever the number goes up.
  voice?: number
  // Beside the preview with the chat out of sight: just the text, what was picked, and send.
  compact?: boolean
  // Open questions in the conversation: the text goes along with the answers as a comment. A comment
  // can also be sent before every question is picked; the rest then count as not answered.
  answering?: { picked: number; total: number; send: (comment: string, attachments: Attachment[]) => Promise<unknown> }
  // Set while another conversation needs you: a second button sends and opens it.
  onNext?: () => void
  // Filled with submit(next) once rendered: the questions card sends through it like Enter in the comment box.
  submitRef?: { current?: (next: boolean) => void }
}

const MAX_FILES = 20
// Characters of base64 per message: sealed for the relay it still fits into one frame, and the daemon takes up to 30 MB.
const MAX_ATTACHMENTS = 22 * 1024 * 1024

const pickedContext = (picked: Picked[]) =>
  picked
    .map(
      (p) =>
        `\n\n[Selected element in the preview]\nURL: ${p.url}\nSelector: ${p.selector}\nText: ${p.text}\nStyles: ${JSON.stringify(p.styles)}\nHTML: ${p.html}`,
    )
    .join('')

// The composer on screen for each draft.
const composers = new Map<string, { insert: (text: string) => void; setText: (text: string) => void }>()
const newDraftKey = (pid: string) => `savor-draft:new:${pid}`

export function openDraft(pid: string, text: string) {
  const key = newDraftKey(pid)
  localStorage.setItem(key, [localStorage.getItem(key)?.trimEnd(), text].filter(Boolean).join('\n\n'))
  go(`/p/${pid}/new`)
}
const append = (text: string, s: string) => (text && !text.endsWith(' ') ? text + ' ' : text) + s + ' '

// Text quoted from the context menu goes to the composer on screen, or waits until one shows.
let quoteInto: ((text: string) => void) | null = null
let queuedQuote: string | null = null
export function quoteInComposer(text: string, show: () => void) {
  if (quoteInto) return quoteInto(text)
  queuedQuote = text
  show()
}

export function Composer(props: Props) {
  // What was typed but not sent stays with its conversation.
  const draftKey = props.threadId ? `savor-draft:${props.threadId}` : newDraftKey(props.project.id)
  const [text, setText] = useState(() => localStorage.getItem(draftKey) ?? '')
  // Saved in the same tick as the keystroke: leaving the conversation right away must not lose it.
  useLayoutEffect(() => (text ? localStorage.setItem(draftKey, text) : localStorage.removeItem(draftKey)), [text])
  const importedText = useRef<string>()
  useLayoutEffect(() => {
    if (props.importText === undefined) { importedText.current = undefined; return }
    if (importedText.current === props.importText) return
    importedText.current = props.importText
    const merged = [text.trimEnd(), props.importText].filter(Boolean).join('\n\n')
    localStorage.setItem(draftKey, merged)
    setText(merged)
    props.onImport?.()
  }, [props.importText])
  const [files, setFiles] = useState<(Attachment & { image: boolean })[]>([])
  // Files still being read: sending before they are in would send the text without them.
  const [reading, setReading] = useState(0)
  const [error, setError] = useState('')
  const [voiceSetup, setVoiceSetup] = useState(false)
  const [voice, setVoice] = useState<VoiceAction>(null)
  // What the running recording said so far.
  const [heard, setHeard] = useState('')
  // 'fan-add' adds an agent to a fan-out, `fan-<i>` changes its i-th agent.
  const [popover, setPopover] = useState<string | null>(null)
  const ref = useRef<HTMLTextAreaElement>(null)
  const study = useContext(StudyContext)
  useShortcut('composer', () => ref.current?.focus())
  const fileRef = useRef<HTMLInputElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const manual = manualOnly(props.agent.provider)
  const agents = useAgents(popover, !props.automatic && !props.fanout)
  const info = agents?.find((a) => a.id === props.agent.provider)

  // The skills of the chosen agent are fetched up front, so "/" opens the list right away.
  const [skills, setSkills] = useState<Skill[]>()
  const [slashOpen, setSlashOpen] = useState(false)
  const [chosen, setChosen] = useState(0)
  useEffect(() => {
    let current = true
    setSkills(undefined)
    api<Skill[]>('GET', `/projects/${props.project.id}/skills?provider=${props.agent.provider}`).then((s) => current && setSkills(s))
    return () => void (current = false)
  }, [props.project.id, props.agent.provider])
  // Agents read a slash command only as the first word of a message: the list is open while that word is typed.
  const slash = slashOpen && !popover && /^\/\S*$/.test(text) ? text.slice(1).toLowerCase() : null
  const rank = (s: Skill) => (s.name.toLowerCase().startsWith(slash!) ? 0 : 1)
  // /btw asks about a conversation, so a new one doesn't offer it.
  const matches = slash === null ? [] : (skills ?? []).filter((s) => s.name.toLowerCase().includes(slash) && (props.threadId || s.name !== 'btw')).sort((a, b) => rank(a) - rank(b))
  const pickSkill = (s: Skill) => {
    setText(`/${s.name} `)
    ref.current?.focus()
  }

  // A layout effect, so Escape works from the first frame the popover shows.
  useLayoutEffect(() => {
    if (!popover) return
    // Each popover shares a .menu-anchor with its button; a click anywhere else, the text field included, closes it.
    const outside = (e: PointerEvent) => {
      const anchor = (e.target as Element).closest('.menu-anchor')
      if (!anchor || !composerRef.current?.contains(anchor)) setPopover(null)
    }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setPopover(null) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [popover])

  // Ready to type on arrival, except in a conversation on touch screens, where the keyboard would cover it.
  useEffect(() => {
    if (props.autoFocus && (!props.threadId || matchMedia('(pointer: fine)').matches)) ref.current?.focus()
  }, [])
  useEffect(() => {
    const into = (quote: string) => {
      setText((t) => (t.trim() ? `${t.trimEnd()}\n\n` : '') + quote.split('\n').map((l) => `> ${l}`).join('\n') + '\n\n')
      // The caret goes below the quote once it is rendered.
      requestAnimationFrame(() => {
        const el = ref.current!
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
        el.scrollTop = el.scrollHeight
      })
    }
    quoteInto = into
    if (queuedQuote) into(queuedQuote)
    queuedQuote = null
    return () => void (quoteInto === into && (quoteInto = null))
  }, [])
  useEffect(() => {
    if (props.draft !== undefined) {
      setText(props.draft)
      ref.current?.focus()
    }
  }, [props.draft])
  useEffect(() => {
    const el = ref.current!
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 320) + 'px'
  }, [text])

  const review = props.review ?? []
  const fanout = props.fanout
  const setFanout = props.setFanout!
  const answers = props.answering
  const recording = voice === 'busy' ? null : voice
  const hasInput = !!(text.trim() || files.length || review.length || recording)
  const allPicked = !!answers && answers.picked === answers.total
  const canSend = !reading && voice !== 'busy' && (answers ? allPicked || hasInput : hasInput && (!fanout || fanout.length > 1))
  // The fast lane stays chosen on this device, until it is switched off again.
  const [quickOn, setQuickState] = useState(() => localStorage.getItem('savor-quick') === '1')
  const setQuick = (on: boolean) => (on ? localStorage.setItem('savor-quick', '1') : localStorage.removeItem('savor-quick'), setQuickState(on))
  const quick = !manual && !!props.quick && quickOn && !fanout && !answers
  const [astra, selectAstra] = useState(() => localStorage.getItem('savor-quick-astra') === '1')
  const queues = props.busy && !quick
  // A side question (/btw) is answered next to the conversation, also while the agent works, and stays out of it.
  const [aside, setAside] = useState<{ question: string; answer?: string; error?: string } | null>(null)
  const ask = (question: string) => {
    setAside({ question })
    const settle = (r: { answer?: string; error?: string }) => setAside((a) => (a?.question === question ? { question, ...r } : a))
    api<{ text: string }>('POST', `/projects/${props.project.id}/threads/${props.threadId}/btw`, { text: question }).then(
      (r) => settle({ answer: r.text }),
      (e: Error) => settle({ error: e.message }),
    )
  }
  const updateDraft = (value: string) => {
    const current = composers.get(draftKey)
    if (current) current.setText(value)
    else if (value) localStorage.setItem(draftKey, value)
    else localStorage.removeItem(draftKey)
  }
  const submit = (steer = false, next = false) => {
    if (!canSend) return
    const size = files.reduce((sum, f) => sum + f.dataUrl.length, 0)
    if (size > MAX_ATTACHMENTS) return setError(t('The attachments are too large to send together ({size} MB, at most {max} MB). Send them in several messages.', { size: Math.ceil(size / 1024 ** 2), max: MAX_ATTACHMENTS / 1024 ** 2 }))
    // Stop and send belongs to the conversation and input at the time of the click.
    if (recording) return recording.finish((transcript) => send(steer, next, transcript))
    void send(steer, next)
  }
  const send = async (steer: boolean, next: boolean, transcript?: string) => {
    const message = transcript ? append(text, transcript) : text
    const btw = props.threadId && !answers && message.match(/^\/btw\s+(\S[\s\S]*)$/)?.[1].trim()
    // A side answer is visible only in this composer.
    if (btw && transcript && !composerRef.current) return insertVoice(transcript)
    if ((localStorage.getItem(draftKey) ?? '') === text) updateDraft('')
    if (btw) return ask(btw)
    // Picked sources narrow a question, not an answer to the agent's own question.
    const full = (message + pickedContext(props.picked ?? []) + reviewMessage(review) + (answers ? '' : focusContext(study?.focus ?? []))).trimStart()
    setFiles((current) => current.filter((f) => !files.includes(f)))
    if (props.picked?.length) props.clearPicked?.(props.picked)
    try {
      const attachments = files.map(({ name, dataUrl }) => ({ name, dataUrl }))
      const path = await (answers ? answers.send(full, attachments) : steer && props.onSteer ? props.onSteer(full, attachments) : props.onSend(full, attachments, quick && (!astra || full === message.trimStart()) ? { fast: true, astra } : undefined))
      // Kept until the message is accepted, so a refused one doesn't lose them.
      if (review.length) props.removeReview?.(review)
      setError('')
      if (!composerRef.current) return
      if (typeof path === 'string') go(path)
      if (next) props.onNext?.()
    } catch (e) {
      // Give the input back when the server refuses it, even after leaving the conversation.
      updateDraft([message, localStorage.getItem(draftKey)].filter(Boolean).join('\n\n'))
      setFiles((current) => [...files, ...current])
      setError((e as Error).message)
    }
  }
  // Starting the microphone can leave focus on the page when its button is disabled.
  useLayoutEffect(() => {
    if (!recording) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.repeat || e.defaultPrevented) return
      if (e.target !== document.body && e.target !== composerRef.current?.querySelector('.voice button.recording')) return
      if (document.querySelector('.overlay')) return
      e.preventDefault()
      submit(e.ctrlKey || e.metaKey, e.altKey)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  })
  if (props.submitRef) props.submitRef.current = (next) => submit(false, next)
  const setAgent = (a: AgentConfig) => Promise.resolve(props.setAgent(a)).then(() => setError(''), (e: Error) => setError(e.message))
  // One step along the efforts the model offers, from the next turn on.
  const stepEffort = (by: number) => {
    const efforts = effortsOf(props.agent, info)
    const next = efforts[efforts.indexOf(props.agent.reasoning) + by]
    if (!fanout && next) setAgent({ ...props.agent, reasoning: next })
  }
  useShortcut('effortUp', () => stepEffort(1))
  useShortcut('effortDown', () => stepEffort(-1))
  // Dropped files also get their name in the text, so the agent knows which attachment is meant.
  const addFiles = async (list: FileList | File[], mention = false) => {
    const picked = [...list].slice(0, MAX_FILES - files.length)
    if (picked.length < list.length) setError(t('Attach up to {n} files per message.', { n: MAX_FILES }))
    // One at a time: a phone has no memory for eight decoded photos at once.
    const added: Awaited<ReturnType<typeof attachmentFromFile>>[] = []
    setReading((n) => n + 1)
    try {
      for (const f of picked) added.push(await attachmentFromFile(f))
    } finally {
      setReading((n) => n - 1)
    }
    setFiles((prev) => [...prev, ...added])
    if (mention) setText((t) => (t && !/\s$/.test(t) ? t + ' ' : t) + added.map((f) => `[${f.name}]`).join(' ') + ' ')
  }
  const insert = (s: string) => {
    setText((t) => append(t, s))
    setPopover(null)
    ref.current?.focus()
  }
  useLayoutEffect(() => {
    const current = { insert, setText }
    composers.set(draftKey, current)
    return () => void (composers.get(draftKey) === current && composers.delete(draftKey))
  }, [draftKey])
  const insertVoice = (s: string) => {
    const current = composers.get(draftKey)
    if (current) current.insert(s)
    else localStorage.setItem(draftKey, append(localStorage.getItem(draftKey) ?? '', s))
  }

  const sendButtons = (
    <>
      {props.onStop && (
        <button class="send stop" title={t('Stop')} onClick={props.onStop}>
          <Square size={13} />
        </button>
      )}
      {!answers && queues && props.onSteer && (
        <button class="send" title={t('Add to this turn (Ctrl+Enter): the agent reads it at its next step')} disabled={!canSend} onClick={() => submit(true)}>
          <CornerDownRight size={16} />
        </button>
      )}
      {props.onNext && (
        <button class="send next" title={t('Send and open the next conversation that needs you (Alt+Enter)')} disabled={!canSend} onClick={() => submit(false, true)}>
          <ArrowRight size={16} />
        </button>
      )}
      {answers ? (
        <button class="send wide" title={recording ? t('Stop and send') : allPicked ? t('Send your answers and the comment') : canSend ? t('Send the comment; open questions stay unanswered') : t('Pick an answer for each question or write a comment')} disabled={!canSend} onClick={() => submit()}>
          {allPicked || !hasInput ? t('Send answers') : t('Send comment')} <ArrowUp size={16} />
        </button>
      ) : (
        <button class={`send ${fanout ? 'wide' : ''}`} title={recording ? t('Stop and send') : queues ? t('Queue (Enter): sent after the current turn') : fanout ? t('Start one conversation per agent') : quick ? t('Ask the fast lane') : t('Send')} disabled={!canSend} onClick={() => submit()}>
          {queues ? <ListPlus size={16} /> : <ArrowUp size={16} />}
          {fanout && t('Start {n}', { n: fanout.length })}
        </button>
      )}
    </>
  )

  return (
    <div class={`composer ${props.compact ? 'compact' : ''} ${props.answering ? 'answering' : ''}`} ref={composerRef} onDragOver={(e) => e.preventDefault()} onDrop={(e) => (e.preventDefault(), addFiles(e.dataTransfer?.files ?? [], true))}>
      {(files.length > 0 || (props.picked?.length ?? 0) > 0 || review.length > 0 || !!study?.focus.length) && (
        <div class="attachments">
          {files.map((f, i) =>
            f.image ? (
              <span key={i} class="thumb" title={f.name}>
                <img src={f.dataUrl} alt="" />
                <button onClick={() => setFiles(files.filter((_, j) => j !== i))} aria-label={t('Remove')}>
                  <X size={12} />
                </button>
              </span>
            ) : (
              <span key={i} class="chip-ctx" title={f.name}>
                <FileText size={13} /> {f.name}
                <button onClick={() => setFiles(files.filter((_, j) => j !== i))} aria-label={t('Remove')}>
                  <X size={12} />
                </button>
              </span>
            ),
          )}
          {props.picked?.map((p, i) => (
            <span key={i} class="chip-ctx" title={p.html}>
              <Crosshair size={13} /> {p.selector.split(' > ').slice(-1)[0]}
              <button onClick={() => props.clearPicked?.([p])} aria-label={t('Remove')}>
                <X size={12} />
              </button>
            </span>
          ))}
          {!!study?.focus.length && (
            <span class="chip-ctx focus" title={study.focus.map((s) => s.title).join('\n')}>
              <BookOpen size={13} /> {study.focus.length === 1 ? shortName(study.focus[0]) : plural(study.focus.length, '{n} source', '{n} sources')}
              <button onClick={() => study.setFocus([])} aria-label={t('Answer from all sources')}>
                <X size={12} />
              </button>
            </span>
          )}
          {review.map((c) => (
            <span key={c.id} class="chip-ctx" title={c.text}>
              <MessageSquare size={13} /> {c.path.split('/').pop()}:{c.lines.replace(' (removed)', '')}
              <button onClick={() => props.removeReview?.([c])} aria-label={t('Remove')}>
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      {error && <div class="error-text pad">{error}</div>}
      {!!props.voice && <VoiceButton key={props.voice} onAction={setVoice} onText={insertVoice} onHeard={setHeard} onError={setError} onSetup={setVoiceSetup} big />}
      {heard && (
        // The key keeps Preact from matching it with a later sibling, which would remount the recording button.
        <div key="heard" class="voice-heard pad">
          <p>{heard}</p>
        </div>
      )}
      {voiceSetup && <VoiceSetup close={() => setVoiceSetup(false)} />}
      {slash !== null && (!skills || matches.length > 0) && (
        <div class="menu up slash">
          {!skills && <div class="menu-label">{t('Loading commands…')}</div>}
          {matches.map((s, i) => (
            <button
              key={s.name}
              class={i === chosen ? 'selected' : ''}
              title={s.description}
              ref={(el) => {
                if (i === chosen) el?.scrollIntoView({ block: 'nearest' })
              }}
              // The textarea keeps the focus.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pickSkill(s)}
            >
              <b>/{s.name}</b>
              <small>{s.description}</small>
            </button>
          ))}
        </div>
      )}
      {aside && (
        <div class="aside">
          <div class="aside-head">
            <b>/btw</b> <span>{aside.question}</span>
            <button class="icon-btn" aria-label={t('Close')} onClick={() => setAside(null)}>
              <X size={13} />
            </button>
          </div>
          {aside.error ? <div class="error-text">{aside.error}</div> : <div class="aside-answer">{aside.answer ?? t('Thinking…')}</div>}
        </div>
      )}
      {props.answering && (
        <div class="answering-row">
          {props.answering.total === 1 ? t('Answering the question') : t('Answering {n} questions', { n: props.answering.total })}{' '}
          <span>· {t('{picked}/{total} picked', { picked: props.answering.picked, total: props.answering.total })}</span>
        </div>
      )}
      {quick && <QuickModels astra={astra} choose={on => {
        localStorage.setItem('savor-quick-astra', on ? '1' : '0')
        selectAstra(on)
      }} />}
      <div class="composer-top">
        <textarea
          ref={ref}
          rows={1}
          value={text}
          placeholder={props.answering ? t('Add a comment (optional)…') : quick ? t('Ask a quick question…') : props.placeholder}
          onInput={(e) => {
            setText(e.currentTarget.value)
            setSlashOpen(true)
            setChosen(0)
          }}
          onBlur={() => setSlashOpen(false)}
          onPaste={(e) => {
            const pasted = [...(e.clipboardData?.files ?? [])]
            if (pasted.length) {
              e.preventDefault()
              addFiles(pasted)
            }
          }}
          onKeyDown={(e) => {
            if (e.isComposing) return
            const pick = matches[chosen]
            if (pick && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
              e.preventDefault()
              setChosen((chosen + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length)
            } else if (pick && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && text !== `/${pick.name}`))) {
              // Enter completes the name; once it is written out, Enter sends.
              e.preventDefault()
              pickSkill(pick)
            } else if (slash !== null && e.key === 'Escape') {
              setSlashOpen(false)
            } else if (e.key === 'Enter' && !e.shiftKey && (recording || returnSends || e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              submit(e.ctrlKey || e.metaKey, e.altKey)
            }
          }}
        />
        {props.compact && sendButtons}
      </div>
      {fanout && (
        <div class="fan-row">
          <div class="fan-label">
            <Split size={13} />
            {fanout.length > 1 ? (
              <span>
                {t('Same prompt, one new worktree each:')} <span class="mono">{fanoutBranches(text, fanout).join(', ')}</span>
              </span>
            ) : (
              t('Add a second agent to compare.')
            )}
          </div>
          {fanout.map((a, i) => (
            <div class="menu-anchor" key={i}>
              <span class="fan-chip">
                <button title={t('Change agent, model and effort')} onClick={() => setPopover(popover === `fan-${i}` ? null : `fan-${i}`)}>
                  <ProviderIcon provider={a.provider} size={15} /> {PROVIDER_NAMES[a.provider] ?? a.provider} <small>{agentSummary(a, agents?.find((x) => x.id === a.provider))}</small>
                </button>
                {fanout.length > 1 && (
                  <button class="icon-btn" title={t('Remove')} onClick={() => setFanout(fanout.filter((_, j) => j !== i))}>
                    <X size={13} />
                  </button>
                )}
              </span>
              {popover === `fan-${i}` && <AgentMenu agent={a} agents={agents ?? []} setAgent={(next) => setFanout(fanout.map((x, j) => (j === i ? next : x)))} close={() => setPopover(null)} />}
            </div>
          ))}
          <div class="menu-anchor">
            <button class="branch-btn" onClick={() => setPopover(popover === 'fan-add' ? null : 'fan-add')}>
              <Plus size={14} /> {t('Add agent')}
            </button>
            {popover === 'fan-add' && (
              <AddAgentMenu
                agents={agents ?? []}
                onPick={(a) => {
                  setFanout([...fanout, a])
                  setPopover(null)
                }}
              />
            )}
          </div>
        </div>
      )}
      {/* The key keeps Preact from rebuilding the bar, and the recording button in it, when an error shows. */}
      {!props.compact && (
        <div key="bottom" class="composer-bottom">
          <div class="menu-anchor">
            <button class={`icon-btn ${popover === 'plus' ? 'on' : ''}`} title={t('Attach, mention or compare agents')} onClick={() => setPopover(popover === 'plus' ? null : 'plus')}>
              <Plus size={18} />
            </button>
            {popover === 'plus' && (
              <div class="menu up plus-menu">
                <button onClick={() => (setPopover(null), fileRef.current?.click())}>
                  <Paperclip size={15} /> <span>{t('Attach files')}</span>
                </button>
                <button onClick={() => setPopover('mention')}>
                  <AtSign size={15} />
                  <span>
                    {t('Mention')}
                    <small>{t('Documents, workflows and files')}</small>
                  </span>
                </button>
                {props.setFanout && !manual && (
                  <button class={fanout ? 'selected' : ''} onClick={() => (setFanout(fanout ? null : [props.agent]), setPopover(null))}>
                    <Split size={15} />
                    <span>
                      {t('Compare agents')}
                      <small>{t('The same prompt, one new worktree each')}</small>
                    </span>
                    {fanout && <Check size={15} />}
                  </button>
                )}
              </div>
            )}
            {popover === 'mention' && <MentionMenu project={props.project} onPick={insert} />}
          </div>
          <input ref={fileRef} type="file" multiple hidden onChange={(e) => (addFiles(e.currentTarget.files ?? []), (e.currentTarget.value = ''))} />
          {!fanout && (
            <div class="menu-anchor">
              <AgentButton agent={props.agent} info={info} open={popover === 'agent'} toggle={() => setPopover(popover === 'agent' ? null : 'agent')} />
              {popover === 'agent' && <AgentMenu agent={props.agent} agents={agents ?? []} setAgent={setAgent} close={() => setPopover(null)} />}
            </div>
          )}
          {!fanout && <BranchPicker project={props.project} threadId={props.threadId} worktree={props.worktree} setWorktree={props.setWorktree} open={popover === 'branch'} toggle={() => setPopover(popover === 'branch' ? null : 'branch')} />}
          {!manual && props.quick && !fanout && !answers && (
            <button class={`quick-btn ${quick ? 'on' : ''}`} aria-pressed={quick} title={t('Quick answer: a fast model without tools answers right away and passes the question to the agent when it needs the project')} onClick={() => setQuick(!quickOn)}>
              <Rabbit size={15} /> <span>{t('Quick')}</span>
            </button>
          )}
          <div class="spacer" />
          {!props.voice && <VoiceButton onAction={setVoice} onText={insertVoice} onHeard={setHeard} onError={setError} onSetup={setVoiceSetup} />}
          {sendButtons}
        </div>
      )}
    </div>
  )
}

type VoiceAction = { finish: (send: (text: string) => void) => void } | 'busy' | null

function VoiceButton({ onAction, onText, onHeard, onError, onSetup, big }: { onAction: (action: VoiceAction) => void; onText: (s: string) => void; onHeard: (s: string) => void; onError: (e: string) => void; onSetup: (open: boolean) => void; big?: boolean }) {
  // 'failed': turning the recording into text failed, and it waits to be tried again or discarded.
  const [state, setState] = useState<'idle' | 'starting' | 'recording' | 'transcribing' | 'failed'>('idle')
  const [seconds, setSeconds] = useState(0)
  const rec = useRef<Recording | null>(null)
  const mounted = useRef(true)
  useEffect(() => () => {
    mounted.current = false
    onAction(null)
    // A recording this button can no longer show still turns into text, in its conversation's draft.
    rec.current?.stop().then(onText, () => {})
    onHeard('')
  }, [])
  useEffect(() => {
    if (state !== 'recording') return
    setSeconds(0)
    const t = setInterval(() => setSeconds((s) => s + 1), 1000)
    return () => clearInterval(t)
  }, [state])

  const start = async () => {
    onAction('busy')
    setState('starting')
    try {
      const recording = await record(onHeard)
      if (!mounted.current) {
        recording.cancel()
        return
      }
      rec.current = recording
      onError('')
      onSetup(false)
      onAction({ finish: stop })
      setState('recording')
    } catch (e) {
      if (!mounted.current) return
      if (e instanceof ModelMissing) onSetup(true)
      else onError((e as Error).message)
      onAction(null)
      setState('idle')
    }
  }
  const stop = async (deliver = onText) => {
    // While it turns into text, the recording is nobody else's to stop.
    const recording = rec.current
    if (!recording) return
    rec.current = null
    onAction('busy')
    setState('transcribing')
    onError('')
    let failed = false
    try {
      const text = await recording.stop()
      if (text) deliver(text)
    } catch (e) {
      failed = !(e instanceof NothingHeard)
      if (mounted.current) onError((e as Error)?.message || t('Voice input failed.'))
    }
    if (!mounted.current) return
    onAction(null)
    if (failed) rec.current = recording
    onHeard('')
    setState(failed ? 'failed' : 'idle')
  }
  const cancel = () => {
    onAction(null)
    rec.current?.cancel()
    rec.current = null
    onHeard('')
    onError('')
    setState('idle')
  }
  const insert = () => stop()
  useShortcut('voice', state === 'recording' || state === 'failed' ? insert : state === 'idle' && start)
  // The big button starts on arrival, once the page shows: browsers give the microphone only to a visible page.
  // Where they also want a tap first, as Safari on iOS may, the error shows and the big button takes the tap.
  useEffect(() => {
    if (!big) return
    const go = () => {
      if (document.hidden) return
      document.removeEventListener('visibilitychange', go)
      void start()
    }
    document.addEventListener('visibilitychange', go)
    go()
    return () => document.removeEventListener('visibilitychange', go)
  }, [])

  if (big)
    return (
      <div class="voice big">
        <button class={`icon-btn${state === 'recording' ? ' recording' : ''}`} title={state === 'recording' ? t('Stop and insert the text') : state === 'failed' ? t('Transcribe the recording again') : t('Voice input')} disabled={state === 'starting' || state === 'transcribing'} onClick={state === 'recording' || state === 'failed' ? insert : start}>
          {state === 'transcribing' || state === 'starting' ? <span class="spinner" /> : state === 'failed' ? <RotateCw size={40} /> : <Mic size={40} />}
        </button>
        {state === 'failed' ? (
          <span>
            {t('Tap to try again')} ·{' '}
            <button class="link" title={t('Discard the recording')} onClick={cancel}>
              {t('Discard')}
            </button>
          </span>
        ) : state === 'recording' ? (
          <span>
            <span class="voice-time">
              {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
            </span>{' '}
            · {t('Tap to stop')} ·{' '}
            <button class="link" title={t('Discard the recording')} onClick={cancel}>
              {t('Discard')}
            </button>
          </span>
        ) : (
          <span>{state === 'transcribing' ? t('Transcribing…') : state === 'starting' ? t('Starting the microphone…') : t('Tap to record')}</span>
        )}
      </div>
    )
  return (
    <span class="voice">
      {state === 'failed' && (
        <button class="icon-btn" title={t('Discard the recording')} onClick={cancel}>
          <X size={15} />
        </button>
      )}
      {state === 'recording' && (
        <>
          <span class="voice-time">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
          </span>
          <button class="icon-btn" title={t('Discard the recording')} onClick={cancel}>
            <X size={15} />
          </button>
        </>
      )}
      {state === 'transcribing' && <small>{t('Transcribing…')}</small>}
      <button class={`icon-btn${state === 'recording' ? ' recording' : ''}`} title={state === 'recording' ? t('Stop and insert the text') : state === 'failed' ? t('Transcribe the recording again') : t('Voice input')} disabled={state === 'starting' || state === 'transcribing'} onClick={state === 'recording' || state === 'failed' ? insert : start}>
        {state === 'transcribing' ? <span class="spinner small" /> : state === 'failed' ? <RotateCw size={17} /> : <Mic size={17} />}
      </button>
    </span>
  )
}

// The speech model voice input runs on this computer is downloaded once, here or in the settings.
function VoiceSetup({ close }: { close: () => void }) {
  const [voice] = useApi<VoiceModels>('/voice/models', (e) => e.type === 'voice')
  const model = voice?.models.find((m) => m.id === voice.selected)
  if (!model) return null
  return (
    <div class="voice-setup pad">
      <button class="icon-btn" title={t('Close')} onClick={close}>
        <X size={14} />
      </button>
      {model.installed ? (
        <p>{t('{name} is ready: click the microphone and speak.', { name: model.name })}</p>
      ) : (
        <>
          <p>
            {t('Voice input turns speech into text on this computer, with the speech model {name} ({size}). Savor downloads it once. Other models are in the settings of this computer under Voice input.', { name: model.name, size: megabytes(model.size) })}
          </p>
          {model.downloaded !== null ? (
            <div class="voice-progress">
              <progress max={model.size} value={model.downloaded} />
              <small class="muted">
                {t('{done} of {total}', { done: megabytes(model.downloaded), total: megabytes(model.size) })}
              </small>
            </div>
          ) : (
            <button class="primary small" onClick={() => api('POST', `/voice/models/${model.id}/download`)}>
              <Download size={13} /> {t('Download {name}', { name: model.name })}
            </button>
          )}
          {model.error && <p class="error-text">{model.error}</p>}
        </>
      )}
    </div>
  )
}

function MentionMenu({ project, onPick }: { project: Project; onPick: (s: string) => void }) {
  const [q, setQ] = useState('')
  const [files, setFiles] = useState<string[]>([])
  const [workflows, setWorkflows] = useState<Workflow[]>([])
  const [docs, setDocs] = useState<Doc[]>([])
  useEffect(() => void api<Workflow[]>('GET', `/projects/${project.id}/workflows`).then(setWorkflows), [])
  useEffect(() => void api<Doc[]>('GET', `/projects/${project.id}/docs`).then(setDocs), [])
  useEffect(() => {
    const t = setTimeout(() => api<string[]>('GET', `/projects/${project.id}/files/search?q=${encodeURIComponent(q)}`).then(setFiles), 120)
    return () => clearTimeout(t)
  }, [q])
  const wfs = workflows.filter((w) => w.name.toLowerCase().includes(q.toLowerCase()))
  const matching = docs.filter((d) => d.title.toLowerCase().includes(q.toLowerCase()))
  return (
    <div class="menu up mention">
      <input autoFocus placeholder={t('Search documents, workflows and files…')} value={q} onInput={(e) => setQ(e.currentTarget.value)} />
      {matching.length > 0 && <div class="menu-label">{t('Documents')}</div>}
      {matching.slice(0, 8).map((d) => (
        <button key={d.id} onClick={() => onPick(`@document:"${d.title}" (id ${d.id})`)}>
          <FileText size={14} /> {d.title}
        </button>
      ))}
      {wfs.length > 0 && <div class="menu-label">{t('Workflows')}</div>}
      {wfs.map((w) => (
        <button key={w.id} onClick={() => onPick(`@workflow:"${w.name}" (id ${w.id})`)}>
          <WorkflowIcon size={14} /> {w.name}
        </button>
      ))}
      <div class="menu-label">{t('Files')}</div>
      {files.slice(0, 12).map((f) => (
        <button key={f} onClick={() => onPick(`@${f}`)}>
          <FileText size={14} /> <span class="mono">{f}</span>
        </button>
      ))}
    </div>
  )
}

const EFFORT_DETAIL: Record<string, string> = {
  low: t('Quick answers with little thinking'),
  medium: t('Balanced speed and depth'),
  high: t('Thorough, for most changes'),
  xhigh: t('Extra thinking for tricky changes'),
  max: t('Longest thinking, uses the limits fastest'),
  ultra: t('The deepest reasoning Codex offers'),
}

export const effortsOf = (agent: AgentConfig, info?: ProviderInfo) => info?.models.find((m) => m.id === agent.model)?.efforts ?? info?.efforts ?? []
const ultracodeOf = (agent: AgentConfig, info?: ProviderInfo) => info?.models.find((m) => m.id === agent.model)?.ultracode ?? info?.ultracode

// Rising bars, filled up to the chosen effort.
function EffortMeter({ effort, efforts }: { effort: string; efforts: string[] }) {
  const n = efforts.indexOf(effort) + 1
  return (
    <span class="effort-meter" aria-hidden="true">
      {efforts.map((_, i) => (
        <i key={i} class={i < n ? 'on' : ''} style={{ height: `${4 + (i * 8) / Math.max(1, efforts.length - 1)}px` }} />
      ))}
    </span>
  )
}

export function AgentButton({ agent, info, open, toggle }: { agent: AgentConfig; info?: ProviderInfo; open: boolean; toggle: () => void }) {
  const efforts = effortsOf(agent, info)
  const mode = info?.modes.find((m) => m.id === agent.permissionMode)
  return (
    <button class={`agent-btn ${open ? 'on' : ''}`} title={`${PROVIDER_NAMES[agent.provider] ?? agent.provider}: ${t('change the model, effort and permissions')}`} onClick={toggle}>
      <ProviderIcon provider={agent.provider} size={16} />
      <b>{modelName(agent, info)}</b>
      {efforts.includes(agent.reasoning) && (
        <span class="agent-effort">
          <EffortMeter effort={agent.reasoning} efforts={efforts} /> {effortLabel(agent.reasoning)}
        </span>
      )}
      {agent.fast && <Zap size={13} class="agent-fast" />}
      {agent.ultracode && <Sparkles size={13} class="agent-fast" />}
      {mode?.unsafe && <ShieldAlert size={14} class="agent-unsafe" />}
      <ChevronDown size={14} class="chevron" />
    </button>
  )
}

// Agents on the left, the chosen agent's model, effort and permissions on the right. Changes apply right away.
export function AgentMenu({ agent, agents, setAgent, close, settings }: { settings?: 'local' | 'remote'; agent: AgentConfig; agents: ProviderInfo[]; setAgent: (a: AgentConfig) => void; close: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // As wide as the composer above or below it. Narrow screens get a bottom sheet from the stylesheet.
    const place = () => {
      const menu = ref.current!
      if (matchMedia('(max-width: 600px)').matches) return menu.removeAttribute('style')
      const anchor = (menu.closest('.composer') ?? menu.parentElement!).getBoundingClientRect()
      const width = Math.min(680, anchor.width, innerWidth - 24)
      menu.style.width = `${width}px`
      menu.style.maxHeight = `${Math.min(560, innerHeight - 24)}px`
      menu.style.left = `${Math.max(12, Math.min(anchor.left, innerWidth - width - 12))}px`
      const top = anchor.top - menu.offsetHeight - 8 >= 12 ? anchor.top - menu.offsetHeight - 8 : anchor.bottom + 8
      menu.style.top = `${Math.max(12, Math.min(top, innerHeight - menu.offsetHeight - 12))}px`
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(ref.current!)
    addEventListener('resize', place)
    return () => { observer.disconnect(); removeEventListener('resize', place) }
  }, [])
  const [browsing, browse] = useState('')
  const provider = browsing || agent.provider
  const manual = manualOnly(provider)
  const [available, setAvailable] = useState<ModelInfo[]>()
  const [failure, setFailure] = useState('')
  useLayoutEffect(() => {
    if (!manual) return
    let current = true
    setAvailable(undefined)
    setFailure('')
    api<ModelInfo[]>('POST', '/agents/' + provider, {}).then(models => current && setAvailable(models), e => current && setFailure(e.message))
    return () => { current = false }
  }, [provider])
  const info = agents.find((a) => a.id === provider)
  const usage = useUsage()
  const modelOnly = settings === 'remote'
  const [presets] = useApi<Preset[]>(modelOnly ? null : '/presets', (e) => e.type === 'presets')
  const [presetName, setPresetName] = useState<string | null>(null)
  const [error, setError] = useState('')
  const set = (patch: Partial<AgentConfig>) => setAgent({ ...agent, ...patch })
  const automaticMode = settings ? agent.permissionMode : info?.modes.find((m) => m.id === 'auto' || m.id === 'auto-review')?.id ?? agent.permissionMode
  const pickModel = (model: string) => {
    if (manual) {
      browse('')
      return setAgent({ ...agentFor(provider, info), model })
    }
    set({ model, permissionMode: automaticMode })
    if (settings) close()
  }
  const choose = (p: ProviderInfo) => {
    browse(manualOnly(p.id) && agent.provider !== p.id ? p.id : '')
    if (!manualOnly(p.id) && agent.provider !== p.id) set(agentFor(p.id, p))
  }
  const efforts = effortsOf(agent, info)
  const models = manual ? available ?? [] : info?.models ?? []
  const listed = manual ? models : [...(models.some((m) => m.id === '') ? [] : [{ id: '', label: t('Default'), detail: t('{name}’s own default', { name: info?.name ?? t('The agent') }) }]), ...(agent.model && !models.some((m) => m.id === agent.model) ? [{ id: agent.model, label: agent.model }] : []), ...models]
  const savePreset = async () => {
    try {
      await api('POST', '/presets', { name: presetName, agent })
      setPresetName(null)
      setError('')
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const status = (p: ProviderInfo) => (!p.installed ? t('Not installed') : p.signedIn === false ? `${t('Sign in:')} ${p.signIn}` : p.account ?? p.version ?? '')
  // Phones have no status bar and no tooltips: the pane lists every limit of the chosen agent there.
  const selectedUsage = usage.find((u) => u.provider === info?.id)
  // The weekly limit says the most about what is left, the others show in the tooltip.
  const limit = (id: string) => {
    const u = usage.find((u) => u.provider === id)
    const w = u?.windows.find((w) => w.label === 'Weekly') ?? u?.windows[0]
    return w && { left: Math.max(0, 100 - w.percent), label: w.label, all: u!.windows.map((w) => `${tx(w.label)}: ${t('{n}% left', { n: Math.max(0, 100 - w.percent) })}${w.resets ? `, ${t('resets {when}', { when: w.resets })}` : ''}`).join('\n') }
  }

  return (
    <>
      <div class="sheet-scrim" onClick={close} />
      <div class="menu agent-menu" ref={ref}>
        <div class="panel-head sheet-head">
          <b>{t('Agent')}</b>
          <button class="icon-btn" title={t('Close')} onClick={close}>
            <X size={16} />
          </button>
        </div>
        <div class="ap-rail">
          {(agents.length ? agents : DEFAULT_PROVIDERS.map(([id, name]) => ({ id, name }) as ProviderInfo)).map((p) => {
            const l = limit(p.id)
            return (
              <button key={p.id} class={`ap-agent ${info?.id === p.id ? 'selected' : ''} ${p.modes && (!p.installed || p.signedIn === false) ? 'off' : ''}`} title={l?.all ?? status(p)} onClick={() => p.modes ? choose(p) : agent.provider !== p.id && set({ provider: p.id, model: '' })}>
                <ProviderIcon provider={p.id} size={16} />
                <span>
                  {p.name}
                  {l ? <small>{p.id === 'opencode' && 'Go · '}{t('{n}% left', { n: l.left })} · {tx(l.label)}</small> : p.modes && <small>{status(p)}</small>}
                  {l && (
                    <span class={`ap-limit ${l.left <= 10 ? 'low' : ''}`}>
                      <i style={{ width: `${l.left}%` }} />
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
        <div class="ap-pane">
          {selectedUsage && (
            <div class="ap-usage">
              <div class="menu-label">{selectedUsage.provider === 'opencode' && 'Go · '}{t('Limits')}</div>
              <UsageBars usage={selectedUsage} />
            </div>
          )}
          <div class="menu-label">{t('Model')}</div>
          {manual && !models.length ? <p class="muted">{failure ? tx(failure) : t('Loading models…')}</p> : models.length ? (
            <div class="ap-models">
              {listed.map((m) => {
                const { name, detail } = describeModel(m)
                return (
                  <button key={m.id} class={`ap-model ${!browsing && agent.model === m.id ? 'selected' : ''}`} onClick={() => pickModel(m.id)}>
                    <b>
                      {m.id === '' ? t('Default') : name}
                      {m.id === '' && name !== m.label && <span class="ap-tag">{name}</span>}
                      {m.id.includes('[1m]') && <span class="ap-tag">{t('1M context')}</span>}
                    </b>
                    {detail && <small>{detail}</small>}
                  </button>
                )
              })}
            </div>
          ) : settings ? null : (
            <input placeholder={t('Default')} value={agent.model} onInput={(e) => set({ model: e.currentTarget.value, permissionMode: automaticMode })} />
          )}
          {settings && (
            <form class="row" onSubmit={(e) => {
              e.preventDefault()
              pickModel(String(new FormData(e.currentTarget).get('model')).trim())
            }}>
              <input key={agent.provider} name="model" placeholder={t('Custom model ID')} aria-label={t('Custom model ID')} />
              <button class="ghost">{t('Save')}</button>
            </form>
          )}
          {!modelOnly && efforts.length > 0 && (
            <>
              <div class="menu-label">
                {t('Effort')} <span>{EFFORT_DETAIL[agent.reasoning]}</span>
              </div>
              <div class="ap-effort" role="radiogroup" aria-label={t('Reasoning effort')}>
                {efforts.map((e) => (
                  <button key={e} role="radio" aria-checked={agent.reasoning === e} class={agent.reasoning === e ? 'selected' : ''} title={EFFORT_DETAIL[e]} onClick={() => set({ reasoning: e })}>
                    {effortLabel(e)}
                  </button>
                ))}
              </div>
            </>
          )}
          {!modelOnly && info?.fast && (
            <button class="ap-row" role="switch" aria-checked={agent.fast} onClick={() => set({ fast: !agent.fast })}>
              <Zap size={15} class="agent-fast" />
              <span>
                {t('Fast mode')}
                <small>{t('Faster output from the same model, uses the limits faster')}</small>
              </span>
              <span class={`switch ${agent.fast ? 'on' : ''}`}>
                <i />
              </span>
            </button>
          )}
          {!modelOnly && ultracodeOf(agent, info) && (
            <button class="ap-row" role="switch" aria-checked={agent.ultracode} onClick={() => set({ ultracode: !agent.ultracode })}>
              <Sparkles size={15} class="agent-fast" />
              <span>
                Ultracode
                <small>{t('Plans larger tasks as workflows of parallel agents, at any effort')}</small>
              </span>
              <span class={`switch ${agent.ultracode ? 'on' : ''}`}>
                <i />
              </span>
            </button>
          )}
          {!browsing && !modelOnly && info?.modes.length ? (
            <>
              <div class="menu-label">{t('Permissions')}</div>
              <div role="radiogroup" aria-label={t('Permissions')}>
                {info.modes.map((m) => (
                  <button key={m.id} role="radio" aria-checked={agent.permissionMode === m.id} class={`ap-row ${agent.permissionMode === m.id ? 'selected' : ''} ${m.unsafe ? 'unsafe' : ''}`} onClick={() => set({ permissionMode: m.id })}>
                    <span class="ap-radio" />
                    <span>
                      {t(m.label)}
                      <small>{t(m.detail)}</small>
                    </span>
                    {m.unsafe && <ShieldAlert size={15} />}
                  </button>
                ))}
              </div>
            </>
          ) : null}
        </div>
        {!modelOnly && !manual && <div class="ap-foot">
          {presets?.map((p) => (
            <span key={p.id} class={`ap-preset ${JSON.stringify(p.agent) === JSON.stringify(agent) ? 'selected' : ''}`}>
              <button title={`${PROVIDER_NAMES[p.agent.provider] ?? p.agent.provider} · ${agentSummary(p.agent, agents.find((a) => a.id === p.agent.provider))}`} onClick={() => setAgent(p.agent)}>
                <Bookmark size={13} /> {p.name}
              </button>
              <button class="ap-remove" title={t('Remove preset')} onClick={() => api('DELETE', `/presets/${p.id}`).catch((e: Error) => setError(e.message))}>
                <X size={12} />
              </button>
            </span>
          ))}
          <span class="spacer" />
          {presetName === null ? (
            <button class="ap-preset ghost" onClick={() => setPresetName('')}>
              <Plus size={13} /> {t('Save as preset')}
            </button>
          ) : (
            <form
              class="ap-save"
              onSubmit={(e) => {
                e.preventDefault()
                savePreset()
              }}
            >
              <input autoFocus placeholder={t('Preset name')} value={presetName} onInput={(e) => setPresetName(e.currentTarget.value)} />
              <button class="primary small" disabled={!presetName.trim()}>
                {t('Save')}
              </button>
            </form>
          )}
          {error && <div class="error-text">{error}</div>}
        </div>}
      </div>
    </>
  )
}

// What a fan-out can add: a saved preset or an installed agent with its defaults.
function AddAgentMenu({ agents, onPick }: { agents: ProviderInfo[]; onPick: (a: AgentConfig) => void }) {
  const [presets] = useApi<Preset[]>('/presets', (e) => e.type === 'presets')
  return (
    <div class="menu up">
      {!!presets?.length && <div class="menu-label">{t('Presets')}</div>}
      {presets?.map((p) => (
        <button key={p.id} onClick={() => onPick(p.agent)}>
          <Bookmark size={14} />
          <span>
            {p.name}
            <small>
              {PROVIDER_NAMES[p.agent.provider] ?? p.agent.provider} · {agentSummary(p.agent, agents.find((a) => a.id === p.agent.provider))}
            </small>
          </span>
        </button>
      ))}
      <div class="menu-label">{t('Agents')}</div>
      {agents
        .filter((a) => a.installed)
        .map((p) => (
          <button key={p.id} onClick={() => onPick(agentFor(p.id, p))}>
            <ProviderIcon provider={p.id} /> {p.name}
          </button>
        ))}
    </div>
  )
}

function BranchPicker({ project, threadId, worktree, setWorktree, open, toggle }: { project: Project; threadId?: string; worktree?: string | null; setWorktree?: (b: string | null) => void; open: boolean; toggle: () => void }) {
  const [git, setGit] = useState<{ branch: string | null; branches: string[] }>({ branch: null, branches: [] })
  const [error, setError] = useState('')
  const load = () => api('GET', `/projects/${project.id}/git${threadId ? `?thread=${threadId}` : ''}`).then(setGit)
  useEffect(() => void load(), [project.id, threadId, open])
  if (!git.branch) return null
  if (worktree)
    return (
      <span class="branch-btn worktree" title={t('This conversation will work in its own git worktree of this branch')}>
        <FolderGit2 size={14} /> {worktree} <small>{t('new worktree')}</small>
        <button class="icon-btn" title={t('Work in the project folder instead')} onClick={() => setWorktree?.(null)}>
          <X size={13} />
        </button>
      </span>
    )
  const change = async (branch: string) => {
    try {
      await api('POST', `/projects/${project.id}/git/switch`, { branch, thread: threadId })
      setError('')
      toggle()
      load()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const newWorktree = () => {
    const name = prompt(t('Branch name for the new worktree'), '')
?.trim()
    if (!name) return
    setWorktree?.(name)
    toggle()
  }
  return (
    <div class="menu-anchor">
      <button class="branch-btn" onClick={toggle}>
        <GitBranch size={14} /> <span class="branch-name">{git.branch}</span> <ChevronDown size={13} />
      </button>
      {open && (
        <div class="menu up">
          <div class="menu-label">{t('Switch branch')}</div>
          {git.branches.map((b) => (
            <button key={b} class={b === git.branch ? 'selected' : ''} onClick={() => change(b)}>
              <GitBranch size={14} /> {b}
            </button>
          ))}
          {setWorktree && (
            <button onClick={newWorktree}>
              <FolderGit2 size={14} /> {t('New worktree…')}
            </button>
          )}
          {error && <div class="error-text">{error}</div>}
        </div>
      )}
    </div>
  )
}

function QuickModels({ astra, choose }: { astra: boolean; choose: (value: boolean) => void }) {
  const [data, reload] = useApi<{
    connected: boolean; host?: boolean; pending?: boolean; limited: boolean
    stats?: { count: number; direct: number; handed: number; errors: number; limits: number; stopped: number; first: number | null; duration: number | null; input: number; output: number; cached: number }
  }>(astra ? '/astra' : null, e => e.type === 'status' && e.threadId !== undefined)
  const [link, setLink] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    if (!data?.pending) {
      setLink('')
      return
    }
    const timer = setInterval(reload, 2000)
    return () => clearInterval(timer)
  }, [data?.pending, reload])
  const connect = async () => {
    setError('')
    try {
      if (data?.connected) {
        const { revoked } = await api('DELETE', '/astra')
        if (!revoked) setError(t('Signed out here. Check access in ChatGPT settings.'))
      } else {
        const { url } = await api('POST', '/astra')
        if (!url.startsWith('https://auth.openai.com/api/accounts/authorize?')) throw new Error()
        setLink(url)
        window.open(url, '_blank', 'noopener,noreferrer')
      }
    } catch {
      setError(t('Could not change ChatGPT access.'))
    }
    await reload()
  }
  const stats = data?.stats
  return (
    <div class="quick-models">
      <div>
        <button aria-pressed={!astra} onClick={() => choose(false)}>Sonnet</button>
        <button aria-pressed={astra} onClick={() => choose(true)}>Astra 6.3 · ChatGPT</button>
        {astra && data?.host && (data.pending
          ? link && <a href={link} target="_blank" rel="noreferrer">{t('Open sign-in')}</a>
          : <button onClick={connect}>{data.connected ? t('Sign out') : t('Continue with ChatGPT')}</button>)}
      </div>
      {astra && data && <>
        {data.limited ? t('ChatGPT limit reached. Questions go to the agent until resumed on the host.') : data.connected ? t('Uses the host’s ChatGPT plan without tools. Usage limits apply.') : t('Sign in on the host. Until then, questions go to the agent.')}
        {data.host && data.limited && <button onClick={() => api('POST', '/astra/resume').then(reload)}>{t('Resume Astra')}</button>}
        {data.host && data.connected && <> <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">{t('Manage usage')}</a></>}
        {error && <div class="error-text">{error}</div>}
        {stats && <details>
          <summary>{t('Local pilot · {count}/50 · Direct answers {direct}', { count: stats.count, direct: stats.direct })}</summary>
          {t('Direct answers are not checked for accuracy.')}<br />
          {t('Handed off {n} · Errors {e} (limits {l}) · Stopped {s}', { n: stats.handed, e: stats.errors, l: stats.limits, s: stats.stopped })}<br />
          {t('Median in ms · First text {first} · Total {duration}', { first: stats.first ?? '–', duration: stats.duration ?? '–' })}<br />
          {t('Reported tokens · Input {n} (cached {c}) · Output {o}', { n: stats.input, c: stats.cached, o: stats.output })}
        </details>}
      </>}
    </div>
  )
}
