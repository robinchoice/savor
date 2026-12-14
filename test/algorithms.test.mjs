// The algorithms whose complexity was reduced give the same results as the straightforward variant
// each one replaced, on generated data: the input of a request, the turns of the activity panel, the
// anchors of diff comments, and the order of the @-mention file search.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// The web modules read these at import time; the components themselves never run here.
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.window = globalThis

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-algo-'))
process.env.SAVOR_HOME = path.join(TMP, 'home')
const store = await import('../server/store.ts')
const agents = await import('../server/agents.ts')
const files = await import('../server/files.ts')
const { month } = await import('../server/scheduler.ts')
const { turns } = await import('../web/Activity.tsx')
const { anchorIndex, rows } = await import('../web/Changes.tsx')

test('the request holds the input its tools read the origin from', () => {
  const p = { id: 'algo', path: TMP, agent: store.defaultAgent() }
  const t = store.createThread(p, { title: 'Algorithms' })
  store.appendMessage(p, t.id, { kind: 'user', text: 'from the phone', origin: 'remote', device: 'pixel', chained: true, delivered: true })
  store.appendMessage(p, t.id, { kind: 'ack', text: 'ok' })
  // After a restart the request is read back from the messages; the input comes with it.
  assert.equal(agents.originOf(p, t.id), 'remote')
  assert.equal(agents.deviceOf(p, t.id), 'pixel')
  assert.equal(agents.chainedOf(p, t.id), true)

  const local = store.createThread(p, { title: 'Local' })
  store.appendMessage(p, local.id, { kind: 'user', text: 'typed here', delivered: true })
  assert.equal(agents.originOf(p, local.id), 'local')
  assert.equal(agents.deviceOf(p, local.id), undefined)

  const none = store.createThread(p, { title: 'No input' })
  assert.equal(agents.originOf(p, none.id), 'remote')
})

test('regression: turns of the activity panel match the scan they replaced', () => {
  // The straightforward variant: for every event, scan all inputs for the latest one before it.
  const reference = (events, messages, now) => {
    const inputs = messages.filter((m) => m.kind === 'user' && m.delivered !== false)
    const out = []
    for (const e of events) {
      const end = e.finishedAt ? Date.parse(e.finishedAt) : now
      const logged = e.type === 'thinking' || e.type === 'note' ? (e.finishedAt ?? e.time) : e.time
      const input = inputs.filter((m) => m.ts <= logged).at(-1)
      let turn = out.at(-1)
      if (!turn || turn.input !== input) out.push((turn = { input, steps: [], start: Infinity, end: 0 }))
      const start = Math.min(end, Math.max(Date.parse(e.time), input ? Date.parse(input.ts) : 0))
      turn.steps.push({ e, start, end })
      turn.start = Math.min(turn.start, start)
      turn.end = Math.max(turn.end, end)
    }
    return out
  }
  const stamp = (ms) => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, ms)).toISOString()
  const shape = (out) => out.map((t) => ({ input: t.input?.id ?? null, steps: t.steps.map((s) => s.e.id), start: t.start, end: t.end }))
  const messages = (times) => times.flatMap((ts, i) => [
    { id: `u${i}`, ts, kind: 'user', delivered: true },
    { id: `e${i}`, ts: stamp(i), kind: 'error' }, // never an input
  ])

  // Two inputs swap places: the scan is the fallback and must run all the same.
  const swapped = messages([stamp(0), stamp(10_000)])
  ;[swapped[0], swapped[2]] = [swapped[2], swapped[0]]
  const withSwapped = [stamp(5_000), stamp(15_000)].map((time, i) => ({ id: i, type: 'command', time, label: `step ${i}` }))
  assert.deepEqual(shape(turns(withSwapped, swapped, 0)), shape(reference(withSwapped, swapped, 0)))

  // Thinking and notes count from their finishedAt, which can lie before another step's time.
  const deep = [
    { id: 0, type: 'command', time: stamp(20_000) },
    { id: 1, type: 'thinking', time: stamp(10_000), finishedAt: stamp(25_000) },
    { id: 2, type: 'note', time: stamp(30_000), finishedAt: stamp(35_000) },
  ]
  assert.deepEqual(shape(turns(deep, messages([stamp(0)]), 99), ), shape(reference(deep, messages([stamp(0)]), 99)))

  // Randomized: timestamps mostly in order, some equal, some swapped, some inputs undelivered.
  let seed = 1234
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  for (let round = 0; round < 200; round++) {
    const count = 1 + Math.floor(rnd() * 40)
    const times = Array.from({ length: count }, (_, i) => stamp(Math.floor(rnd() * 20) * 1_000 + (rnd() < 0.2 ? 0 : i * 10_000)))
    const msgs = messages(times).map((m, i) => (m.kind === 'user' && rnd() < 0.2 ? { ...m, delivered: false } : m))
    const events = Array.from({ length: 1 + Math.floor(rnd() * 60) }, (_, i) => {
      const type = ['command', 'edit', 'thinking', 'note'][Math.floor(rnd() * 4)]
      return { id: i, type, time: stamp(Math.floor(rnd() * count * 10_000)), ...(rnd() < 0.3 && { finishedAt: stamp(Math.floor(rnd() * count * 10_000)) }) }
    })
    assert.deepEqual(shape(turns(events, msgs, 0)), shape(reference(events, msgs, 0)))
  }
})

test('regression: diff anchors match the findIndex they replaced', () => {
  const anchor = (r) => (r.kind === 'del' ? { side: 'old', line: r.old } : { side: 'new', line: r.new })
  const same = (a, b) => a.side === b.side && a.line === b.line
  const reference = (list, a) => list.findIndex((r) => r.kind !== 'hunk' && same(anchor(r), a))

  // A patch that restarts its line numbers, so the same anchor can name two rows: the first one wins,
  // like the search through the list did.
  const doubled = rows('@@ -1,3 +1,3 @@\n one\n-two\n three\n@@ -1,3 +1,3 @@\n one\n-two\n three\n')
  const atDoubled = anchorIndex(doubled)
  assert.equal(atDoubled.get('old:2'), 2)
  assert.equal(atDoubled.get('new:1'), 1)
  for (const side of ['old', 'new']) for (const line of [1, 2, 3]) assert.equal(atDoubled.get(`${side}:${line}`) ?? -1, reference(doubled, { side, line }))

  let seed = 99
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  for (let round = 0; round < 100; round++) {
    const list = rows(Array.from({ length: 1 + Math.floor(rnd() * 300) }, (_, i) => {
      const kind = [' ', '+', '-'][Math.floor(rnd() * 3)]
      return (i % 30 === 29 ? `@@ -${i} +${i}\n` : `${kind}line ${i}\n`)
    }).join(''))
    const at = anchorIndex(list)
    for (const r of list) {
      if (r.kind === 'hunk') continue
      const a = anchor(r)
      assert.equal(at.get(`${a.side}:${a.line}`), reference(list, a), `${a.side}:${a.line} in a ${list.length}-row patch`)
    }
    // Anchors that name no row stay unfound.
    const stray = { side: 'old', line: 999_999 }
    assert.equal(at.get(`${stray.side}:${stray.line}`) ?? -1, -1)
  }
})

test('regression: the @-mention search keeps its order and its caps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-algo-files-'))
  const p = { id: 'algo', path: dir, agent: store.defaultAgent() }
  fs.mkdirSync(path.join(dir, 'd2', 'inner'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'd1'))
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b')
  fs.writeFileSync(path.join(dir, 'notes root.md'), 'r')
  fs.writeFileSync(path.join(dir, 'd2', 'notes deep.md'), 'd')
  fs.writeFileSync(path.join(dir, 'd2', 'inner', 'notes deepest.md'), 'i')
  fs.writeFileSync(path.join(dir, 'd1', 'other.md'), 'o')
  // Files before folders, names in order, breadth-first: the walk must keep that order.
  assert.deepEqual(files.search(p, 'notes'), ['notes root.md', 'd2/notes deep.md', 'd2/inner/notes deepest.md'])
  assert.deepEqual(files.search(p, 'NOTES'), ['notes root.md', 'd2/notes deep.md', 'd2/inner/notes deepest.md'])
  assert.deepEqual(files.search(p, 'zzz'), [])

  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `notes ${i}.md`), 'x')
  // The caps apply between folders, as before: one folder's hits all count, and with 30 of them
  // already found, no further folder is walked.
  const many = files.search(p, 'notes')
  assert.equal(many.length, 41)
  assert.ok(!many.includes('d2/notes deep.md'))
  assert.ok(!many.includes('d2/inner/notes deepest.md'))
  fs.rmSync(dir, { recursive: true, force: true })
})

test("regression: a workflow's month is summed over its own runs, group or scan", () => {
  let seed = 7
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
  for (let round = 0; round < 50; round++) {
    const threads = Array.from({ length: 1 + Math.floor(rnd() * 60) }, (_, i) => ({
      id: `t${i}`,
      workflow: rnd() < 0.7 ? { id: `w${Math.floor(rnd() * 5)}` } : undefined,
      createdAt: new Date(Date.now() - Math.floor(rnd() * 60) * 86_400_000).toISOString(),
      ...(rnd() < 0.6 && { spent: [{ provider: 'claude', usd: 0.25 }] }),
    }))
    for (let w = 0; w < 5; w++) {
      const group = threads.filter((t) => t.workflow?.id === `w${w}`)
      assert.deepEqual(month(null, { id: `w${w}` }, threads), month(null, { id: `w${w}` }, group))
    }
  }
})
