import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-opencode-usage-'))
process.env.SAVOR_HOME = process.env.XDG_DATA_HOME = home
process.env.SAVOR_OPENCODE_BIN = path.join(home, 'opencode-cli')
fs.writeFileSync(process.env.SAVOR_OPENCODE_BIN, '#!/bin/sh\necho opencode-go/model\necho "{}"\n', { mode: 0o700 })
for (const provider of ['CLAUDE', 'CODEX']) process.env[`SAVOR_${provider}_BIN`] = path.join(home, 'missing')
const { listUsage } = await import('../server/providers.ts')
after(() => fs.rmSync(home, { recursive: true, force: true }))

test('OpenCode Go reports all three limits and drops them on sign-out', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const auth = path.join(home, 'opencode', 'auth.json')
  fs.mkdirSync(path.dirname(auth))
  const meter = (percent) => ({ percent, resetsAt: '2030-01-02T03:04:00Z' })
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({
    usage: { rolling: meter(30), weekly: meter(100), monthly: meter(0) },
  }))
  fs.writeFileSync(auth, JSON.stringify({ 'opencode-go': { type: 'api', key: 'test-only' } }))
  const [go] = await listUsage(true)
  const [url, options] = request.mock.calls[0].arguments
  assert.equal(url, 'https://opencode.ai/inference/go/v1/usage')
  assert.equal(options.headers.Authorization, 'Bearer test-only')
  assert.equal(options.redirect, 'error')
  assert.equal(go.name, 'OpenCode Go')
  assert.deepEqual(go.windows.map((w) => [w.label, w.percent]), [['5 hours', 30], ['Weekly', 100], ['Monthly', 0]])
  assert.ok(go.windows.every((w) => w.resets && w.limitId === 'opencode-go'))
  request.mock.mockImplementation(async () => new Response(null, { status: 503 }))
  t.mock.timers.tick(60000)
  assert.deepEqual(await listUsage(true), [{ ...go, stale: true }])
  fs.writeFileSync(auth, '{}')
  t.mock.timers.tick(60000)
  assert.deepEqual(await listUsage(true), [])
  assert.equal(request.mock.callCount(), 2)
})
