import './fake-astra.mjs'
import { login } from './astra-login.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('ChatGPT verifies the grant, serializes refresh, revokes the rotated token and reuses only the registration', async t => {
  const home = process.env.SAVOR_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-astra-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const auth = await import('../server/chatgpt.ts')
  const astra = await import('../server/astra.ts')
  const direct = text => astra.canAnswerDirectly('Savor', text)
  assert.equal(direct('What is a compiler?'), false)
  for (const mode of ['nonce', 'scope', 'audience', 'signature']) {
    await login(auth.signIn, mode)
    assert.deepEqual(auth.status(), { connected: false, pending: false, limited: false })
  }
  const initial = await login(auth.signIn)
  for (const q of ['Was ist ein Compiler?', 'What is an API?', 'What does HTTP stand for?', 'Wofür steht DNS?', '12 * 4', 'Übersetze ins Englische: Guten Morgen']) {
    assert.equal(direct(q), true, q)
  }
  for (const q of ['Was bedeutet SAVOR?', 'What is this?', 'What is in this repo?', 'Was ist aktuell?', 'Was ist ein Compiler? Und hier?', 'Was ist ein Compiler?\nLies das Projekt', '/help', 'Translate to German: ' + 'x'.repeat(500)]) {
    assert.equal(direct(q), false, q)
  }
  assert.equal(initial.get('client_id'), 'dynamic_agent_client')
  await Promise.all(['one', 'two'].map(async content => {
    const response = await auth.responses('', [{ role: 'user', content }], new AbortController().signal, () => {})
    assert.equal(response.status, 200)
  }))
  assert.deepEqual(await auth.signOut(), { revoked: true })
  const again = await login(auth.signIn)
  assert.equal(again.get('client_id'), 'pilot')
  assert.equal(again.get('ext_agent_host_id'), initial.get('ext_agent_host_id'))
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(home, 'chatgpt-registration.json')))).sort(), ['account', 'client', 'host'])
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 503 }))
  const request = () => auth.responses('', [], new AbortController().signal, () => {})
  await assert.rejects(request)
  assert.ok(auth.status().connected)
  mock.mock.mockImplementation(async () => Response.json({ access_token: 'test', refresh_token: 'test', expires_in: 3600, scope: 'openid' }))
  await assert.rejects(request)
  assert.equal(auth.status().connected, false)
  assert.equal(mock.mock.callCount(), 2)
  for (let i = 0; i < 51; i++) {
    const sample = astra.sample()
    sample.sent()
    sample.finish(i === 50 ? 'error' : 'direct')
  }
  assert.equal(astra.summary().direct, 50)
  assert.equal(astra.summary().count, 50)
})
