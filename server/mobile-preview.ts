import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

const point = z.number().min(0).max(1)
const gesture = z.object({ x: point, y: point, endX: point, endY: point, ms: z.number().int().min(0).max(1500) })
const input = z.union([gesture, z.object({ text: z.string().min(1).max(160).regex(/^[\x20-\x7e]+$/) })])
const update = z.object({
  host: z.uuid(), run: z.string().max(36), status: z.enum(['idle', 'building', 'live', 'failed', 'missing', 'stopping']),
  frame: z.string().max(1_500_000).regex(/^[A-Za-z0-9+/]+=*$/).optional(),
  files: z.array(z.string().max(240)).max(128).optional(),
})

interface Session {
  host: string
  device: string
  timer: NodeJS.Timeout
  files: string[]
  run: string
  status: string
  revision: number
  frame?: string
  sources?: string[]
  inputs: z.infer<typeof input>[]
  viewed: number
}

const sessions = new Map<string, Session>()

export function snapshot(key: string, after: string | null) {
  const s = sessions.get(key)
  if (!s) return { status: 'offline' }
  s.viewed = Date.now()
  return { run: s.run, status: s.status, revision: s.revision, frame: String(s.revision) === after ? undefined : s.frame }
}

function reset(s: Session, run: string) {
  s.run = run
  s.status = run ? 'building' : 'stopping'
  s.frame = undefined
  s.inputs = []
  s.revision++
}

function readSources(cwd: string, files: string[]) {
  let bytes = 0
  return files.map((file) => {
    if (!/^[\w./-]+\.(java|kt|swift|m|h|xml)$/.test(file) || file.split('/').some(part => !part || part.startsWith('.'))) throw new Error('Invalid source path.')
    const source = path.join(cwd, file)
    const stat = fs.lstatSync(source)
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(source) !== path.join(fs.realpathSync(cwd), file) || (bytes += stat.size) > 2_000_000)
      throw new Error('Invalid source file.')
    return fs.readFileSync(source, 'utf8')
  })
}

export function control(key: string, cwd: string, body: unknown) {
  const action = z.object({ run: z.string(), type: z.enum(['build', 'stop', 'input']), input: input.optional() }).parse(body)
  const s = sessions.get(key)
  if (!s || s.run !== action.run) throw new Error('Preview disconnected.')
  if (action.type === 'input') {
    if (s.status !== 'live' || !action.input || s.inputs.length >= 16) throw new Error('Preview busy.')
    s.inputs.push(action.input)
  } else {
    s.sources = action.type === 'build' ? readSources(cwd, s.files) : undefined
    reset(s, s.sources ? randomUUID() : '')
  }
  s.viewed = Date.now()
}

export function exchange(key: string, device: string, body: unknown) {
  const msg = update.parse(body)
  let s = sessions.get(key)
  if (s && (s.host !== msg.host || s.device !== device)) throw new Error('Preview busy.')
  if (s) s.timer.refresh()
  else {
    if (!msg.files || msg.run) throw new Error('Preview disconnected.')
    const timer = setTimeout(() => sessions.delete(key), 45_000).unref()
    s = { host: msg.host, device, timer, files: msg.files, status: 'idle', run: '', revision: 0, inputs: [], viewed: Date.now() }
    sessions.set(key, s)
  }
  if (s.run && Date.now() - s.viewed > (s.status === 'building' ? 600_000 : 120_000)) reset(s, '')
  if (s.run !== msg.run) return { run: s.run, sources: s.run ? s.sources : undefined }
  s.sources = undefined
  s.status = msg.status
  if (s.run && msg.status === 'live' && msg.frame) {
    s.frame = msg.frame
    s.revision++
  } else if (msg.status !== 'live') s.frame = undefined
  return { run: s.run, inputs: s.inputs.splice(0) }
}
