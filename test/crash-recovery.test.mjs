// A hard reset can leave zeros, blank and cut-off lines in a conversation's activity (22 Oct 2026): the
// daemon starts anyway, continues the conversation the reset cut off and keeps what was in it. A request
// that keeps getting cut off by restarts is continued only a few times.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-crash-'))
const HOME = path.join(TMP, 'home')
const AGENT_LOG = path.join(TMP, 'agents.jsonl')
let server
let output = ''
after(() => {
  server?.kill('SIGKILL')
  fs.rmSync(TMP, { recursive: true, force: true })
})

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

async function until(fn, ms = 20_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out; daemon output:\n${output}`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

let port
async function start() {
  const entry = fs.existsSync(path.join(ROOT, 'dist/server/index.mjs')) ? 'dist/server/index.mjs' : 'bin/savor.js'
  server = spawn(process.execPath, [path.join(ROOT, entry)], {
    env: {
      PATH: process.env.PATH, HOME: TMP, SAVOR_HOME: HOME, SAVOR_PORT: String(port),
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: '1',
      SAVOR_CLAUDE_BIN: path.join(ROOT, 'test/fake-claude.mjs'), CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'),
      SAVOR_CODEX_BIN: path.join(ROOT, 'test/fake-codex.mjs'), CODEX_HOME: fs.mkdtempSync(path.join(TMP, 'codex-')),
      SAVOR_PI_BIN: path.join(TMP, 'pi'), SAVOR_OPENCODE_BIN: path.join(TMP, 'opencode'),
      SAVOR_AGY_BIN: path.join(TMP, 'agy'), SAVOR_FX_BIN: path.join(TMP, 'fx'),
      SAVOR_GH_BIN: path.join(ROOT, 'test/fake-gh.mjs'), FAKE_AGENT_LOG: AGENT_LOG, FAKE_CODEX_EPHEMERAL: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  server.stderr.on('data', (d) => (output += d))
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => ((output += d), String(d).includes('Savor running') && resolve()))
    server.on('exit', (code) => reject(new Error(`daemon exited with ${code}:\n${output}`)))
  })
}

// Like the hard reset: no shutdown, the agents are cut off.
async function crash() {
  const exited = new Promise((resolve) => server.on('exit', resolve))
  server.kill('SIGKILL')
  await exited
}

const api = async (method, p, body) => {
  const { token } = JSON.parse(fs.readFileSync(path.join(HOME, 'state.json'), 'utf8'))
  const r = await fetch(`http://127.0.0.1:${port}/api${p}`, { method, headers: { cookie: `savor_token=${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  return r.json()
}
const launches = () => fs.readFileSync(AGENT_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.argv?.includes('--mcp-config'))

before(async () => {
  port = await freePort()
  await start()
})

test('a damaged activity log neither stops the daemon nor loses the conversation', { timeout: 120_000 }, async () => {
  const project = await api('POST', '/projects', { path: path.join(TMP, 'app'), create: true })
  const thread = await api('POST', `/projects/${project.id}/threads`, { text: 'slow: build it' })
  const read = () => api('GET', `/projects/${project.id}/threads/${thread.id}`)
  await until(async () => (await read()).messages.some((m) => m.kind === 'ack'))
  await crash()

  const file = path.join(project.path, '.savor/threads', thread.id, 'activity.jsonl')
  const before = { id: 41, type: 'note', label: 'Before the reset', time: new Date().toISOString() }
  fs.appendFileSync(file, `${JSON.stringify(before)}\n${'\0'.repeat(380)}\n   \n{"id":42,"type":"note","lab`)
  const damaged = fs.readFileSync(file, 'utf8')
  const messages = fs.readFileSync(path.join(project.path, '.savor/threads', thread.id, 'messages.jsonl'), 'utf8')

  fs.writeFileSync(AGENT_LOG + '.release', 'slow: build it')
  await start()
  await until(async () => (await read()).messages.some((m) => m.text === 'Echo: build it (after a restart)'))
  const activity = await api('GET', `/projects/${project.id}/threads/${thread.id}/activity`)
  assert.ok(activity.some((e) => e.id === 41 && e.label === 'Before the reset'))
  const text = fs.readFileSync(file, 'utf8')
  assert.ok(text.startsWith(damaged), 'the activity log keeps what was in it')
  assert.ok(fs.readFileSync(path.join(project.path, '.savor/threads', thread.id, 'messages.jsonl'), 'utf8').startsWith(messages))
  // What comes after the cut-off line starts on a line of its own.
  for (const line of text.slice(damaged.length).split('\n').filter(Boolean)) JSON.parse(line)

  // The conversation goes on as usual.
  await api('POST', `/projects/${project.id}/threads/${thread.id}/messages`, { text: 'and on' })
  await until(async () => (await read()).messages.some((m) => m.text === 'Echo: and on'))
  const r = await read()
  assert.equal(r.thread.error, null)
  assert.equal(server.exitCode, null)
  assert.ok(!output.includes('Uncaught error'), output)
})

test('a request that restarts keep cutting off waits for the user after three', { timeout: 120_000 }, async () => {
  const project = await api('POST', '/projects', { path: path.join(TMP, 'loop'), create: true })
  const thread = await api('POST', `/projects/${project.id}/threads`, { text: 'slow: never done' })
  const read = () => api('GET', `/projects/${project.id}/threads/${thread.id}`)
  await until(async () => (await read()).messages.some((m) => m.kind === 'ack'))
  const runs = () => launches().filter((l) => l.cwd === project.path).length
  for (let i = 1; i <= 3; i++) {
    await crash()
    await start()
    await until(() => runs() === i + 1)
  }
  await crash()
  await start()
  const r = await until(async () => {
    const r = await read()
    return r.thread.error && r
  })
  assert.match(r.thread.error, /restarted 3 times/)
  assert.equal(r.thread.workingSince, null)
  await new Promise((resolve) => setTimeout(resolve, 1000))
  assert.equal(runs(), 4)
})

for (const mode of ['blind', 'check']) {
  test(`a fresh Codex thread retries one Savor update after a crash, push attempts depend on the agent (${mode})`, { timeout: 60_000 }, async () => {
    const cwd = fs.mkdtempSync(path.join(TMP, 'publish-'))
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'Publish')
    git('init', '-q', '--bare', 'target.git')
    const sha = git('rev-parse', 'HEAD')
    // A second push of the same commit leaves the ref unchanged. Count Git's actual invocations.
    const attempts = () => fs.readFileSync(path.join(cwd, 'git.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line)).filter((e) => e.event === 'start').map((e) => e.argv[1])
      .filter((command) => command === 'push' || command === 'ls-remote')
    const project = await api('POST', '/projects', { path: cwd })
    const threads = `/projects/${project.id}/threads`
    const thread = await api('POST', threads, { text: `publish: ${mode}`, agent: { provider: 'codex' } })
    const read = () => api('GET', `${threads}/${thread.id}`)
    const first = await until(async () => {
      const r = await read()
      return r.messages.some((m) => m.kind === 'update') && r
    })
    assert.ok(first.busy)
    assert.ok(!first.messages.some((m) => m.kind === 'conclusion'))
    const { key, sha: saved } = JSON.parse(fs.readFileSync(path.join(cwd, 'publication.json'), 'utf8'))
    assert.equal(saved, sha)
    assert.equal(git('--git-dir=target.git', 'rev-parse', 'refs/heads/main'), sha)
    assert.deepEqual(attempts(), mode === 'blind' ? ['push'] : ['ls-remote', 'push'])
    const update = first.messages.find((m) => m.kind === 'update')
    assert.equal(update.text, `Published ${sha}`)
    await crash()
    await start()

    const last = await until(async () => {
      const r = await read()
      return !r.busy && r
    })
    assert.equal(last.thread.error, null)
    assert.notEqual(last.thread.agentSessions[0].sessionId, first.thread.agentSessions[0].sessionId)
    assert.deepEqual(last.messages.filter((m) => m.kind === 'update').map((m) => m.id), [update.id])
    assert.deepEqual(last.messages.filter((m) => m.kind === 'conclusion').map((m) => m.text), [`Confirmed ${key}: ${update.id}`])
    assert.deepEqual(attempts(), mode === 'blind' ? ['push', 'push'] : ['ls-remote', 'push', 'ls-remote'])
    assert.equal(git('--git-dir=target.git', 'rev-parse', 'refs/heads/main'), sha)
  })
}
