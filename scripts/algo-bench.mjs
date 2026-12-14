// Synthetic before/after comparison for the algorithms whose complexity this repo reduced: each section
// runs the straightforward variant the code used before against the current implementation on generated
// data, asserts both give the same result and prints the median per call for several sizes. Nothing here
// touches real work or live services; it is a measurement harness, not part of the checks.
// Usage: node --import tsx scripts/algo-bench.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.window = globalThis

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-algo-'))
process.env.SAVOR_HOME = HOME
const store = await import('../server/store.ts')
const { month } = await import('../server/scheduler.ts')
const { turns } = await import('../web/Activity.tsx')
const { anchorIndex, rows } = await import('../web/Changes.tsx')
// A small deterministic generator, so every run measures and compares the same data.
let seed = 42
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
const pick = (arr) => arr[Math.floor(rnd() * arr.length)]

const med = (name, fn, reps) => {
  fn() // warm-up: caches and JIT paths don't belong in the measurement
  const times = []
  for (let i = 0; i < reps; i++) {
    const at = performance.now()
    fn()
    times.push(performance.now() - at)
  }
  times.sort((a, b) => a - b)
  const median = times[Math.floor(times.length / 2)]
  console.log(`  ${name}: ${median.toFixed(3)} ms/call`)
  return median
}

// Reps that keep a quadratic variant's total time in bounds; medians need only a few samples.
const repsFor = (n, per) => Math.max(3, Math.min(per, Math.floor(3000 / Math.max(1, n / 10))))

const section = (title, results) => {
  console.log(`\n${title}`)
  for (const [size, oldMedian, newMedian] of results) {
    const speedup = oldMedian / newMedian
    console.log(`  n=${size}: ${oldMedian.toFixed(3)} -> ${newMedian.toFixed(3)} ms (${speedup.toFixed(1)}x)`)
  }
}

const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const assertSame = (what, a, b) => {
  if (!deepEqual(a, b)) throw new Error(`${what}: results differ`)
  console.log(`  ${what}: same result`)
}

// ---- one message of a conversation ----
// Old: every tool call copied the whole message list to find the input's origin and device
// (readMessages().find). New: the request keeps the input message, so a tool call reads one property.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-algo-msgs-'))
  const project = { id: 'bench', path: dir, agent: store.defaultAgent() }
  const thread = store.createThread(project, { title: 'bench' })
  const results = []
  for (const n of [1_000, 5_000, 20_000]) {
    fs.writeFileSync(path.join(dir, '.savor', 'threads', thread.id, 'messages.jsonl'),
      Array.from({ length: n }, (_, i) => JSON.stringify({ id: `m${i}`, ts: store.now(), kind: 'user', text: `m${i}` })).join('\n') + '\n')
    // The mtime is set back so the read cache is warm for both variants, as it is on a running daemon.
    fs.utimesSync(path.join(dir, '.savor', 'threads', thread.id, 'messages.jsonl'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const id = `m${n - 3}`
    const old = () => store.readMessages(project, thread.id).find((m) => m.id === id)
    // What a request holds after `deliver`: the input message, found once.
    const requests = new Map([[thread.id, { input: old() }]])
    assertSame(`find m${n - 3} of ${n}`, old(), requests.get(thread.id).input)
    const now = () => requests.get(thread.id)?.input
    results.push([n, med('old', old, 300), med('new', now, 300)])
  }
  section('the request\'s input (per tool call)', results)
  fs.rmSync(dir, { recursive: true, force: true })
}

// ---- activity turns ----
// Old: for every activity event, scan all user inputs for the latest one before it. New: a binary
// search over inputs that arrive in timestamp order, with a scan as the fallback when they don't.
{
  const results = []
  for (const [events_n, inputs_n] of [[200, 20], [2_000, 100], [10_000, 400]]) {
    const at = (i) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
    const messages = Array.from({ length: inputs_n }, (_, i) => ({ id: `u${i}`, ts: at(i * 10), kind: 'user', delivered: true }))
      .concat(Array.from({ length: inputs_n }, (_, i) => ({ id: `x${i}`, ts: at(i * 10 + 5), kind: 'error' })))
    const events = Array.from({ length: events_n }, (_, i) => ({ id: i, type: pick(['thinking', 'command', 'edit', 'note']), time: at(i), label: `step ${i}` }))
    const old = (msgs, now) => {
      const inputs = msgs.filter((m) => m.kind === 'user' && m.delivered !== false)
      const out = []
      for (const e of events) {
        const logged = e.type === 'thinking' || e.type === 'note' ? (e.finishedAt ?? e.time) : e.time
        const input = inputs.filter((m) => m.ts <= logged).at(-1)
        let turn = out.at(-1)
        if (!turn || turn.input !== input) out.push((turn = { input, steps: [] }))
        turn.steps.push({ e, start: 0, end: 0 })
      }
      return out.map((t) => ({ input: t.input?.id ?? null, steps: t.steps.map((s) => s.e.id) }))
    }
    const now = (msgs, now) => turns(events, msgs, now).map((t) => ({ input: t.input?.id ?? null, steps: t.steps.map((s) => s.e.id) }))
    assertSame(`turns of ${events_n} events / ${inputs_n} inputs`, old(messages, 0), now(messages, 0))
    // Inputs out of order take the fallback; the result must be what the scan would give on the same list.
    const shuffled = [...messages]
    ;[shuffled[0], shuffled[1]] = [shuffled[1], shuffled[0]]
    assertSame('turns with two inputs out of order', old(shuffled, 0), now(shuffled, 0))
    const reps = repsFor(events_n, 30)
    results.push([events_n, med('old', () => old(messages, 0), reps), med('new', () => now(messages, 0), reps)])
  }
  section('activity turns (per render of the activity panel)', results)
}

// ---- diff anchors ----
// Old: every rendered row looked its comments up with findIndex over all rows. New: an anchor map built
// once per patch, plus the comments grouped per row.
{
  const results = []
  for (const n of [500, 2_000, 8_000]) {
    const line = (i) => `line ${i} of the file`
    const patch = Array.from({ length: n }, (_, i) => (i % 10 === 9 ? `@@ -${i} +${i}\n` : i % 3 === 0 ? `-${line(i)}\n` : i % 3 === 1 ? `+${line(i)}\n` : ` ${line(i)}\n`)).join('')
    const list = rows(patch)
    const comments = Array.from({ length: 30 }, (_, i) => {
      const row = list[Math.floor(rnd() * list.length)]
      const side = row.kind === 'del' ? 'old' : 'new'
      return { id: `c${i}`, source: 'uncommitted', path: 'f', from: { side, line: row[side] }, to: { side, line: row[side] }, lines: '', code: '', text: 'x' }
    })
    const anchor = (r) => (r.kind === 'del' ? { side: 'old', line: r.old } : { side: 'new', line: r.new })
    const old = () => {
      const at = (a) => list.findIndex((r) => r.kind !== 'hunk' && ((x, y) => x.side === y.side && x.line === y.line)(anchor(r), a))
      const mine = comments.filter((c) => c.source === 'uncommitted' && c.path === 'f')
      const lost = mine.filter((c) => at(c.to) < 0)
      const grouped = list.map((_, i) => mine.filter((c) => at(c.to) === i).map((c) => c.id))
      return { lost: lost.map((c) => c.id), grouped }
    }
    const now = () => {
      const indexed = anchorIndex(list)
      const at = (a) => indexed.get(`${a.side}:${a.line}`) ?? -1
      const mine = comments.filter((c) => c.source === 'uncommitted' && c.path === 'f')
      const lost = mine.filter((c) => at(c.to) < 0)
      const byRow = new Map()
      for (const c of mine) {
        const i = at(c.to)
        if (i < 0) continue
        const group = byRow.get(i)
        if (group) group.push(c)
        else byRow.set(i, [c])
      }
      return { lost: lost.map((c) => c.id), grouped: list.map((_, i) => (byRow.get(i) ?? []).map((c) => c.id)) }
    }
    assertSame(`anchors of a ${n}-row diff with 30 comments`, old(), now())
    const reps = repsFor(n, 30)
    results.push([n, med('old', old, reps), med('new', now, reps)])
  }
  section('diff comments (per render, per keystroke in the box)', results)
  // All comments on one row: the group grows per comment, which is where copying it per comment hurts.
  {
    const n = 2_000
    const line = (i) => `line ${i} of the file`
    const patch = Array.from({ length: n }, (_, i) => (i % 10 === 9 ? `@@ -${i} +${i}\n` : ` ${line(i)}\n`)).join('')
    const list = rows(patch)
    const anchor = (r) => (r.kind === 'del' ? { side: 'old', line: r.old } : { side: 'new', line: r.new })
    const indexed = anchorIndex(list)
    const at = (a) => indexed.get(`${a.side}:${a.line}`) ?? -1
    const comments = Array.from({ length: 500 }, (_, i) => ({ id: `c${i}`, from: anchor(list[1]), to: anchor(list[1]) }))
    const spread = () => {
      const byRow = new Map()
      for (const c of comments) byRow.set(at(c.to), [...(byRow.get(at(c.to)) ?? []), c])
      return byRow
    }
    const push = () => {
      const byRow = new Map()
      for (const c of comments) {
        const i = at(c.to)
        const group = byRow.get(i)
        if (group) group.push(c)
        else byRow.set(i, [c])
      }
      return byRow
    }
    assertSame('500 comments on one row', spread(), push())
    console.log('\ngrouping by row (one row, 500 comments)')
    med('spread', spread, 100)
    med('push', push, 100)
  }
}

// ---- file name search ----
// Old: shift() moved the whole pending queue per visited folder. New: a pointer walks it.
{
  const results = []
  for (const n of [500, 2_000, 5_000]) {
    const tree = new Map([['', Array.from({ length: 20 }, (_, i) => ({ name: `dir${i}`, dir: true, path: `dir${i}` }))]])
    for (let i = 0; i < n; i++) {
      const parent = `dir${i % 20}`
      const entries = tree.get(parent) ?? []
      entries.push({ name: i % 50 === 0 ? `notes ${i}.md` : `file${i}.txt`, dir: i % 25 === 0, path: `${parent}/e${i}` })
      tree.set(parent, entries)
      if (i % 25 === 0) tree.set(`${parent}/e${i}`, [])
    }
    const list = (_p, rel) => tree.get(rel) ?? []
    const project = { id: 'bench', path: '', agent: store.defaultAgent() }
    const old = (needle) => {
      const hits = []
      const queue = ['']
      let seen = 0
      while (queue.length && hits.length < 30 && seen < 5000) {
        const rel = queue.shift()
        for (const e of list(project, rel)) {
          seen++
          if (e.name.toLowerCase().includes(needle)) hits.push(e.dir ? e.path + '/' : e.path)
          if (e.dir) queue.push(e.path)
        }
      }
      return hits
    }
    const now = (needle) => {
      const hits = []
      const queue = ['']
      let at = 0
      let seen = 0
      while (at < queue.length && hits.length < 30 && seen < 5000) {
        const rel = queue[at++]
        for (const e of list(project, rel)) {
          seen++
          if (e.name.toLowerCase().includes(needle)) hits.push(e.dir ? e.path + '/' : e.path)
          if (e.dir) queue.push(e.path)
        }
      }
      return hits
    }
    // 'notes' matches a few, spread over the tree: the order of the hits must not change.
    assertSame(`search of ~${n} entries`, old('notes'), now('notes'))
    // A needle that matches nothing, so the walk really covers every entry instead of stopping at 30 hits.
    const reps = repsFor(n, 50)
    results.push([n, med('old', () => old('nomatch'), reps), med('new', () => now('nomatch'), reps)])
  }
  section('file name search (per @-mention typed)', results)
}

// ---- the latest run of each workflow ----
// Old: the workflows list scanned and sorted all threads per workflow, and grouped them by copying the
// group per thread. New: threads are grouped once with push, and the latest run is the newest thread
// of that group. The skewed case has all threads on one workflow, the shape that made the copies quadratic.
{
  const results = []
  const cases = [
    [20, 500, false],
    [50, 2_000, false],
    [1, 5_000, true],
  ]
  for (const [workflows_n, threads_n, skew] of cases) {
    const threads = Array.from({ length: threads_n }, (_, i) => ({
      id: `t${i}`,
      workflow: { id: skew ? 'w0' : `w${i % workflows_n}` },
      createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
    }))
    const latestOld = () => {
      const out = []
      for (let w = 0; w < workflows_n; w++) {
        const entries = threads.filter((t) => t.workflow?.id === `w${w}`).map((thread) => ({ at: thread.createdAt, thread }))
        out.push(entries.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 1).map(({ thread }) => thread.id)[0] ?? null)
      }
      return out
    }
    const latestNew = (copy) => {
      const ran = new Map()
      for (const t of threads) {
        const id = t.workflow?.id
        if (!id) continue
        const group = ran.get(id)
        if (group) copy ? ran.set(id, [...group, t]) : group.push(t)
        else ran.set(id, [t])
      }
      const out = []
      for (let w = 0; w < workflows_n; w++)
        out.push([...(ran.get(`w${w}`) ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 1).map((t) => t.id)[0] ?? null)
      return out
    }
    assertSame(`latest run of ${workflows_n} workflows among ${threads_n} threads`, latestOld(), latestNew(false))
    // The month of a workflow is summed over its own runs; the group must give what the scan did.
    // Threads without a workflow and runs from before this month make the filter earn its keep.
    for (let i = 0; i < threads_n; i += 7) delete threads[i].workflow
    threads[0].createdAt = '2025-06-01T00:00:00.000Z'
    threads[1].spent = [{ provider: 'claude', usd: 1.5 }]
    for (const t of threads) if (t.spent === undefined && Math.floor(rnd() * 3) === 0) t.spent = [{ provider: 'claude', usd: 0.25 }]
    const groups = new Map()
    for (const t of threads) {
      const id = t.workflow?.id
      if (!id) continue
      const group = groups.get(id)
      if (group) group.push(t)
      else groups.set(id, [t])
    }
    for (let w = 0; w < workflows_n; w++) assertSame(`month of w${w}`, month(null, { id: `w${w}` }, threads), month(null, { id: `w${w}` }, groups.get(`w${w}`) ?? []))
    const reps = repsFor(skew ? 1 : threads_n, 30)
    results.push([skew ? `1 workflow, ${threads_n} runs` : threads_n, med('old (scan)', latestOld, reps), med('new (push)', () => latestNew(false), reps)])
    if (skew) med('spread instead of push', () => latestNew(true), reps)
  }
  section('workflow runs (per workflows list request)', results)
}

// ---- micro patterns: a linear find per item, replaced by one index ----
// The message decisions, the skipped runs' blocker and the answers to decisions all had this shape.
{
  for (const n of [100, 1_000, 10_000]) {
    const items = Array.from({ length: n }, (_, i) => ({ id: `i${i % n}`, group: i }))
    const wanted = Array.from({ length: Math.min(50, n) }, () => `i${Math.floor(rnd() * n)}`)
    const old = () => wanted.map((id) => items.find((x) => x.id === id)?.group)
    const index = new Map(items.map((x, i) => [x.id, i]))
    const now = () => wanted.map((id) => (index.has(id) ? items[index.get(id)].group : undefined))
    assertSame(`group lookups among ${n} items`, old(), now())
    med(`  old (${n} items)`, old, 200)
    med(`  new (${n} items)`, now, 200)
  }
  console.log('\nmicro patterns (find per item vs one index)')
}

console.log('\nAll results equal, all medians above.')
fs.rmSync(HOME, { recursive: true, force: true })
