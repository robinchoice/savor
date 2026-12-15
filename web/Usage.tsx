import { Fragment } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { api, type Usage } from './api'
import { ProviderIcon } from './Conversations'
import { t, tx } from './i18n'

// The last answer, so a menu shows the limits as soon as it opens.
let last: Usage[] = []

// How much of the subscription limits is used, refreshed every minute. Stale values
// are asked for again every few seconds until the agents have answered.
export function useUsage() {
  const [usage, setUsage] = useState(last)
  useEffect(() => {
    let retry: ReturnType<typeof setTimeout>
    const load = () => {
      clearTimeout(retry)
      if (document.visibilityState !== 'visible') return
      api<Usage[]>('GET', '/usage').then((u) => {
        setUsage((last = u))
        if (u.some((x) => x.stale)) retry = setTimeout(load, 3000)
      }, () => {})
    }
    load()
    const timer = setInterval(load, 60_000)
    addEventListener('visibilitychange', load)
    return () => (clearInterval(timer), clearTimeout(retry), removeEventListener('visibilitychange', load))
  }, [])
  return usage
}

const UPDATING = t('Updating, the values shown are from earlier')

// What is left of a limit, in percent.
const left = (w: Usage['windows'][number]) => Math.max(0, 100 - w.percent)

// What is left of each limit, as segmented bars, and when it resets.
export function UsageBars({ usage }: { usage: Usage }) {
  return (
    <div class={`usage-bars ${usage.stale ? 'stale' : ''}`} title={usage.stale ? UPDATING : undefined}>
      {usage.stale && (
        <div class="row muted">
          <span class="spinner small" /> {t('Updating…')}
        </div>
      )}
      {usage.windows.map((w) => (
        <div key={w.label}>
          <div class="row">
            <span>{tx(w.label)}</span>
            <span class="spacer" />
            <span class="muted">{t('{n}% left', { n: left(w) })}</span>
          </div>
          <div class={`segments ${left(w) <= 10 ? 'low' : ''}`}>
            {Array.from({ length: 20 }, (_, i) => (
              <i key={i} class={i < Math.round(left(w) / 5) ? 'on' : ''} />
            ))}
          </div>
          {w.resets && <small class="muted">{t('Resets {when}', { when: w.resets })}</small>}
        </div>
      ))}
    </div>
  )
}

// "Weekly · Fable" → "Fable", "5 hours" → "5h": short enough for the status bar.
const short = (label: string) =>
  label.replace(/^Weekly · /, '').replace(/^Weekly$/, t('week')).replace(/^Monthly$/, t('month')).replace(/^(\d+) (h|d|m)\w*$/, '$1$2')

// The limits in the status bar: per agent the least that is left as a bar, then what is left of each limit.
// A click shows when they reset.
export function UsageStatus() {
  const usage = useUsage()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const on = (e: MouseEvent) => !e.composedPath().includes(ref.current!) && setOpen(false)
    setTimeout(() => addEventListener('click', on))
    return () => removeEventListener('click', on)
  }, [open])
  if (!usage.length) return null
  const stale = usage.some((u) => u.stale)
  const least = (u: Usage) => Math.min(...u.windows.map(left))
  return (
    <div class="menu-anchor" ref={ref}>
      <button class={`status-usage ${stale ? 'stale' : ''}`} title={stale ? UPDATING : t('What is left of the subscription limits: when they reset')} onClick={() => setOpen(!open)}>
        {stale && <span class="spinner small" />}
        {usage.map((u) => (
          <span key={u.provider} class="status-agent">
            <ProviderIcon provider={u.provider} size={13} />
            {u.provider === 'opencode' && 'Go'}
            <span class="mini-bar">
              <i class={least(u) <= 10 ? 'low' : ''} style={{ width: `${least(u)}%` }} />
            </span>
            {u.windows.map((w, i) => (
              <span key={w.label}>
                {i > 0 && <span class="muted"> · </span>}
                <b class={left(w) <= 10 ? 'low' : ''}>{left(w)}%</b> <span class="muted">{short(w.label)}</span>
              </span>
            ))}
          </span>
        ))}
      </button>
      {open && (
        <div class="menu up usage">
          {usage.map((u) => (
            <Fragment key={u.provider}>
              <div class="menu-label">
                {u.name}
                {u.stale && <span class="muted"> {t('· Updating…')}</span>}
              </div>
              {u.windows.map((w) => (
                <div key={w.label} class={`usage-row ${u.stale ? 'stale' : ''}`}>
                  <div class="row">
                    <span>{tx(w.label)}</span>
                    <span class="spacer" />
                    <b>{t('{n}% left', { n: left(w) })}</b>
                  </div>
                  <div class="usage-bar">
                    <i class={left(w) <= 10 ? 'low' : ''} style={{ width: `${left(w)}%` }} />
                  </div>
                  {w.resets && <small>{t('Resets {when}', { when: w.resets })}</small>}

                </div>
              ))}
            </Fragment>
          ))}
        </div>
      )}
    </div>
  )
}
