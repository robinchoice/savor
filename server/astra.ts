import path from 'node:path'
import { EventSourceParserStream } from 'eventsource-parser/stream'
import { HOME, readJson, writeJson } from './store.js'
import { responses } from './chatgpt.js'

const file = path.join(HOME, 'astra-pilot.json')
type Sample = {
  outcome: 'running' | 'direct' | 'handoff' | 'error' | 'limit' | 'stopped'
  first?: number
  duration?: number
  input?: number
  cached?: number
  output?: number
}
let samples: Sample[] | undefined
const history = () => samples ??= readJson<Sample[]>(file, [])

export function summary() {
  const rows = history()
  const count = (outcome: Sample['outcome']) => rows.filter(r => r.outcome === outcome).length
  const sum = (key: 'input' | 'cached' | 'output') => rows.reduce((n, row) => n + (row[key] ?? 0), 0)
  const median = (key: 'first' | 'duration') => {
    const values = rows.map(r => r[key]).filter(n => n !== undefined).sort((a, b) => a - b)
    const mid = (values.length - 1) / 2
    return values.length ? Math.round((values[Math.floor(mid)] + values[Math.ceil(mid)]) / 2) : null
  }
  const errors = count('error') + count('limit')
  return {
    count: rows.length, direct: count('direct'), errors, limits: count('limit'), handed: count('handoff') + errors, stopped: count('stopped'),
    first: median('first'), duration: median('duration'), input: sum('input'), cached: sum('cached'), output: sum('output'),
  }
}

export function sample() {
  const rows = history()
  const row: Sample = { outcome: 'running' }
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  return {
    sent() { if (rows.length < 50) rows.push(row) },
    first() { row.first ??= elapsed() },
    usage(usage: any) {
      const number = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
      row.input = number(usage?.input_tokens)
      row.cached = number(usage?.input_tokens_details?.cached_tokens)
      row.output = number(usage?.output_tokens)
    },
    finish(outcome: Sample['outcome']) {
      if (!rows.includes(row)) return
      row.outcome = outcome
      row.duration = elapsed()
      try {
        writeJson(file, rows.filter(r => r.outcome !== 'running'))
      } catch {
        console.warn('Cannot save Astra statistics.')
      }
    },
  }
}

export async function stream(prompt: string, input: { role: string; content: string }[], signal: AbortSignal, delta: (text: string) => void, stats: ReturnType<typeof sample>) {
  const response = await responses(prompt, input, signal, stats.sent)
  if (response.status === 429) return 'limit'
  if (!response.ok || !response.body) return 'error'
  const events = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 2_000_000 }))
  for await (const event of events) {
    signal.throwIfAborted()
    const ev = JSON.parse(event.data)
    if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') delta(ev.delta)
    if (ev.type === 'response.completed') {
      stats.usage(ev.response?.usage)
      return ev.response?.status === 'completed' ? 'complete' : 'error'
    }
    if (ev.type === 'response.failed' || ev.type === 'response.incomplete' || ev.type === 'error') {
      stats.usage(ev.response?.usage)
      return 'error'
    }
  }
  return 'error'
}
