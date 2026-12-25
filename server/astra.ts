import path from 'node:path'
import { EventSourceParserStream } from 'eventsource-parser/stream'
import { HOME, readJson, writeJson, type AgentConfig } from './store.js'
import { MODEL, responses, status } from './chatgpt.js'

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

export function usesAstra({ provider, model }: AgentConfig) {
  return (provider === 'codex' && model === MODEL) ||
    (provider === 'pi' && (model === 'openai/' + MODEL || model === 'openai-codex/' + MODEL))
}

const arithmetic = /^(?:(?:wie viel (?:ist|sind)|was (?:ist|sind)|how much is|what is) )?[+−-]?\d+(?:[.,]\d+)? *(?:[+*/×÷−-]|% *(?:von|of) ) *[+−-]?\d+(?:[.,]\d+)?\??$/i
const translation = /^(?:übersetze (?:ins|auf) (?:englisch|deutsch)e?|translate (?:in)?to (?:english|german))$/i
const extraction = /^(?:extrahiere (?:alle |die )?(?:zahlen|namen|daten|e-?mail(?:-adressen|s))(?: aus (?:diesem|dem folgenden) text)?|extract (?:all |the )?(?:numbers|names|dates|email(?: addresses|s))(?: from (?:this|the following) text)?)$/i
const classification = /^(?:klassifiziere (?:(?:die )?stimmung|als positiv(?:, neutral)? oder negativ)|classify (?:(?:the )?sentiment|as positive(?:, neutral,?)? or negative))$/i

export function canAnswerDirectly(projectName: string, text: string) {
  const { connected, limited } = status()
  if (!connected || limited || text.length > 500) return false
  const q = text.trim()
  if (arithmetic.test(q)) return true
  if (q.toLowerCase().includes(projectName.toLowerCase())) return false
  if (/[/\\\r\n]/.test(q)) return false
  if (/\b(?:readme|changelog|repo(?:sitory)?|projekt\w*|project\w*|datei\w*|files?|anhang|angehängt\w*|attached|attachments?|worktree|commit|branch|logs?|diff|codebase|ordner|folder|verzeichnis|quellcode|source|docs?|git)\b/i.test(q)) return false
  if (/\b(?:hier|oben|vorige\w*|letzte\w*|aktuell\w*|heute|gestern|jetzt|unser\w*|here|above|previous|last|latest|current|today|yesterday|now|that|our|context|kontext|chat)\b/i.test(q)) return false
  if (/^Extrahiere die Bestellnummer: Bestellung Nr\. \d+ wurde versandt\.?$/i.test(q) ||
      /^Extract the order number: Order #\d+ has shipped\.?$/i.test(q)) return true
  const colon = q.indexOf(':')
  if (colon >= 0) {
    const task = q.slice(0, colon)
    const data = q.slice(colon + 1).trim()
    if (!/[\p{L}\d]/u.test(data) || /^(?:this|das|it|es|diesen text|this text)[.!?]?$/i.test(data)) return false
    const plain = data.replace(/[\w.+-]+@[\w.-]+\.[a-z]+/gi, 'email')
    if (/\.[\p{L}_]|[<>#@]/u.test(plain)) return false
    if (/(?:^|\s)(?:read|open|check|update|send|run|save|write|push|deploy|lies|öffne|prüfe|sende|speichere|schreibe|suche)\b/i.test(data)) return false
    return translation.test(task) || extraction.test(task) || classification.test(task)
  }
  if (/\b(?:this|das)\?$/i.test(q)) return false
  return /^(?:was ist eine?|what is an?) [\p{L}][\p{L}\d-]{1,39}\?$/iu.test(q) ||
    /^(?:(?:[Ww]as ist|[Ww]as bedeutet|[Ww]ofür steht|[Ww]hat is) [A-Z]{2,10}|[Ww]hat does [A-Z]{2,10} (?:stand for|mean))\?$/.test(q)
}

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
