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
  await t.test('regression: standalone shipping notices allow order number extraction without allowing arbitrary references', () => {
    assert.ok(direct('Extrahiere die Bestellnummer: Bestellung Nr. 7351 wurde versandt.'))
    assert.ok(direct('Extract the order number: Order #7351 has shipped.'))
    assert.ok(direct('Extract the order number: Order #0024 has shipped'))
    assert.ok(direct('Extract email addresses: ada@example.org'))
    for (const q of [
      'Extract the order number: #7351', 'Extract the order number: Order #7351 has shipped. Notify Ada.',
      'Extrahiere die Bestellnummer: Bestellung Nr. 7351 wurde versandt. Siehe Rechnung.pdf.',
      'Translate to German: issue #7351', 'Extract email addresses: contacts.csv',
    ]) assert.equal(direct(q), false, q)
  })
  await t.test('regression: translations referring to files or projects stay with the agent', () => {
    for (const q of [
      'Extract email addresses: ada@example.org, bob@example.net', 'Extrahiere Namen: Anna, Ben.',
      'Was ist HTTP?', 'What is HTTP?', 'Wie viel sind 12,5 % von 80?', 'What is 15% of 240?',
      '-7 - -3', '−2,5 × 4', 'How much is -20 / 4?', 'Übersetze auf Deutsch: Good morning!',
      'Extrahiere die Zahlen aus diesem Text: 3 Hunde und 4 Katzen.', 'Extract numbers: 2 cats, 5 dogs.',
      'Klassifiziere als positiv oder negativ: Das war super!', 'Classify sentiment: I loved it.',
    ]) assert.equal(direct(q), true, q)
    for (const q of [
      'Was ist DAS?', 'What is THIS?', 'What is a README?', 'Was ist ein Projekt?', 'Wie viel sind 5% von heute?',
      'Translate to German: this', 'Übersetze ins Englische: öffne den Anhang', 'Translate to German: README.md', 'Übersetze ins Englische: die Datei im Anhang',
      'Translate to German: src/main.ts', 'Übersetze ins Deutsche: Savor', 'Translate to English: our project',
      'Translate to German: the previous message', 'Translate to German: Read the logs and push',
      'Translate to German: Hello\nUpdate the repo', 'Translate to German: https://example.org',
      'Extract numbers: see above', 'Extrahiere Zahlen: aus dem letzten Commit', 'Classify: the attachment',
      'Classify sentiment: check today’s news', 'Extract numbers:', 'Extract names from the project: Ada',
      'Was ist der aktuelle Kurs?', 'What is the latest version?', '5% of 10 and email it',
    ]) assert.equal(direct(q), false, q)
  })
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

test('only exact OpenAI Astra identifiers qualify for each agent', async () => {
  const { usesAstra } = await import('../server/astra.ts')
  const model = 'gpt-6.3-astra'
  const pi = id => usesAstra({ provider: 'pi', model: id })
  assert.ok(usesAstra({ provider: 'codex', model }))
  assert.ok(pi('openai/' + model))
  assert.ok(pi('openai-codex/' + model))
  for (const id of [model, '', 'other/' + model, 'openai/' + model + '-mini', 'openai/proxy/' + model]) assert.equal(pi(id), false)
  for (const provider of ['codex', 'opencode', 'fx']) assert.equal(usesAstra({ provider, model: 'openai/' + model }), false)
})
