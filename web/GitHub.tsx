import { useState } from 'preact/hooks'
import { ArrowLeft, ArrowUpRight, CircleDot, GitPullRequest, LockKeyhole, MessageSquare, RefreshCw } from 'lucide-preact'
import type { githubItems } from '../server/ci'
import { formatStamp, useApi, type Project } from './api'
import { openDraft } from './Composer'
import { t } from './i18n'
import { useNarrow } from './Layout'

type Items = Awaited<ReturnType<typeof githubItems>>

export function GitHub({ project }: { project: Project }) {
  const [data, reload, error] = useApi<Items>(`/projects/${project.id}/github`, () => false)
  const [filter, setFilter] = useState('all')
  const [search, setSearch] = useState('')
  const narrow = useNarrow()
  const [selected, setSelected] = useState<number | null>()
  const [refreshing, setRefreshing] = useState(false)
  const items = data?.items ?? []
  const pulls = items.filter((item) => item.headRefName).length
  const tabs = [['all', t('All'), items.length], ['issue', t('Issues'), items.length - pulls], ['pr', t('Pull requests'), pulls]] as const
  const shown = items.filter((item) => (filter === 'all' || (filter === 'pr') === !!item.headRefName)
    && `#${item.number} ${item.title}`.toLowerCase().includes(search.trim().toLowerCase()))
  const active = shown.find((item) => item.number === selected) ?? shown[0]
  const expanded = !narrow || selected !== null
  const repo = data?.repo
  const url = active && `https://github.com/${repo}/${active.headRefName ? 'pull' : 'issues'}/${active.number}`
  const discuss = () => {
    const prompt = active.headRefName ? t('Review the changes for risks and missing tests.') : t('Reproduce the problem and suggest a fix.')
    openDraft(project.id, `${url}\n${prompt}`)
  }
  return (
    <div class="page github-page">
      <div class="github-content">
        <div class="row">
          <h1>{t('GitHub')}</h1>
          <span class="row small muted"><LockKeyhole size={14} />{t('Read only')}</span>
          <span class="spacer" />
          <button class="icon-btn" title={t('Refresh')} disabled={refreshing || (!data && !error)} onClick={async () => {
            setRefreshing(true)
            await reload()
            setRefreshing(false)
          }}><RefreshCw size={16} /></button>
        </div>
        {error ? <p class="error-text" role="alert">{t(error.message)}</p>
          : !data ? <p class="muted">{t('Looking…')}</p>
          : !repo ? <p class="muted">{t('This project has no GitHub repository as its origin.')}</p>
          : <>
            <div class="muted">{repo} · {t('Up to 30 open issues and 30 open pull requests')}</div>
            <div class="row github-tools">
              <div class="segmented">
                {tabs.map(([id, name, count]) => <button key={id} class={filter === id ? 'selected' : ''} aria-pressed={filter === id} onClick={() => { setFilter(id); setSelected(undefined) }}>{name} {count}</button>)}
              </div>
              <input type="search" placeholder={t('Find by title or number')} value={search} onInput={(e) => setSearch(e.currentTarget.value)} />
            </div>
            {!active && <p class="muted">{items.length ? t('No matches') : t('No open issues or pull requests.')}</p>}
            {active && <div class="github-list" style={{ gridTemplateRows: `repeat(${shown.length}, max-content) auto` }}>
              {shown.map((item) => (
                <div class="github-entry" key={item.number}>
                  <button class="row-item" aria-pressed={expanded && active === item} onClick={() => setSelected(narrow && expanded && active === item ? null : item.number)}>
                    {item.headRefName ? <GitPullRequest size={17} color="var(--link)" /> : <CircleDot size={17} color="var(--green)" />}
                    <div><b>{item.title}</b><small class="muted">#{item.number} · {item.author?.login && `@${item.author.login} · `}{formatStamp(item.updatedAt)}</small></div>
                  </button>
                  {expanded && active === item && (
                    <section class="box github-detail">
                      <a class="row small" href={url} target="_blank" rel="noreferrer">{item.isDraft && t('Draft') + ' · '}{item.headRefName ? t('Pull request') : t('Issue')} #{item.number} <ArrowUpRight size={14} /></a>
                      <h2>{item.title}</h2>
                      {item.headRefName && <small class="row muted">{item.baseRefName} <ArrowLeft size={14} /> {item.headRefName}</small>}
                      {item.checks && <small class={item.checks === 'SUCCESS' ? 'ok' : 'warn'}>
                        {item.checks === 'SUCCESS' ? t('CI passed') : ['ERROR', 'FAILURE'].includes(item.checks) ? t('CI failed') : t('CI pending')}
                      </small>}
                      <p dir="auto">{item.body}{item.body.length === 4000 && '…'}</p>
                      <button class="primary" onClick={discuss}><MessageSquare size={16} />{t('Open in conversation')}</button>
                    </section>
                  )}
                </div>
              ))}
            </div>}
          </>}
      </div>
    </div>
  )
}
