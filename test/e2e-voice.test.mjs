import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { PROJECT, page, token, base, api, until, newConversation, setupProject } from './e2e.mjs'

before(setupProject)

test('files can be attached to a message', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const dataUrl = `data:text/plain;base64,${Buffer.from('hello from a file').toString('base64')}`
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'read this', attachments: [{ name: 'notes.txt', dataUrl }] })).body
  const t = `/projects/${project.id}/threads/${thread.id}`
  const first = (await api('GET', t)).body.messages[0]
  assert.equal(first.files.length, 1)
  assert.match(first.files[0], /^[0-9a-f]{16}-notes\.txt$/)
  // The agent gets the path and can read the file.
  await until(async () => (await api('GET', t)).body.messages.some((m) => m.text?.includes('Echo: read this') && m.text.includes(first.files[0])))
  const r = await fetch(`${base}/api${t}/attachments/${first.files[0]}`, { headers: { cookie: `savor_token=${token}` } })
  assert.equal(r.headers.get('content-disposition'), 'attachment; filename="notes.txt"')
  assert.equal(await r.text(), 'hello from a file')
  const tooMany = (await api('POST', `${t}/messages`, { text: 'x', attachments: Array(21).fill({ name: 'a.txt', dataUrl }) })).status
  assert.equal(tooMany, 400)
})

test('voice input turns a recording into text in the composer', async () => {
  await newConversation()
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  // What was understood shows while the recording runs.
  await page.waitForSelector('.voice-heard >> text=Heard')
  await page.waitForTimeout(1500)
  await page.click('.voice button.recording')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  await page.waitForSelector('.voice-heard', { state: 'detached' })
  // The browser sent 16 kHz PCM, and the engine got it as float samples for the default model.
  const text = await page.inputValue('.composer textarea')
  const [, seconds] = text.match(/^Heard (\d+\.\d) seconds of Float32Array with parakeet-tdt-0\.6b-v3-Q8_0\.gguf\. $/) ?? []
  assert.ok(seconds >= 1.4 && seconds < 3, text)
  await page.fill('.composer textarea', '')
})

test('regression: send stays disabled while dictating into an empty composer', async () => {
  await newConversation()
  await page.fill('.composer textarea', '')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-heard >> text=Heard')
  const send = page.locator('.composer .send[title="Stop and send"]')
  assert.equal(await send.count(), 1)
  await send.click()
  await page.waitForSelector('.msg.conclusion >> text=Echo: Heard')
  assert.equal(await page.locator('.msg.user').count(), 1)
  assert.equal(await page.inputValue('.composer textarea'), '')
})

async function stopAndSendBeforeTranscript() {
  await page.fill('.composer textarea', 'Before')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-heard >> text=Heard')
  const gate = Promise.withResolvers()
  await page.route('**/api/voice/transcribe', async (route) => {
    await gate.promise
    await route.fulfill({ json: { text: 'after' } })
  })
  await page.click('.composer .send[title="Stop and send"]')
  return gate.resolve
}

test('regression: stop and send leaves a draft when switching conversations during transcription', async () => {
  await newConversation()
  const [, pid] = page.url().match(/#\/p\/([^/]+)/)
  const thread = (await api('POST', `/projects/${pid}/threads`, { text: 'Other conversation' })).body
  const finish = await stopAndSendBeforeTranscript()
  await page.goto(`${base}/#/p/${pid}/t/${thread.id}`)
  await page.waitForSelector('.thread-layout .composer textarea')
  const other = page.url()
  await page.fill('.composer textarea', 'Unrelated')
  const sent = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${pid}/threads`) && r.request().method() === 'POST', { timeout: 5000 })
  finish()
  const { id } = await (await sent).json()
  await page.unroute('**/api/voice/transcribe')
  const { messages } = (await api('GET', `/projects/${pid}/threads/${id}`)).body
  assert.deepEqual(messages.filter((m) => m.kind === 'user').map((m) => m.text.trim()), ['Before after'])
  assert.equal(page.url(), other)
  assert.equal(await page.inputValue('.composer textarea'), 'Unrelated')
  await page.fill('.composer textarea', '')
  await newConversation()
  assert.equal(await page.inputValue('.composer textarea'), '')
})

test('regression: returning during stop and send mixes a new draft into the recording', async () => {
  const [, pid] = page.url().match(/#\/p\/([^/]+)/)
  const thread = (await api('POST', `/projects/${pid}/threads`, { text: 'Original conversation' })).body
  const url = `${base}/#/p/${pid}/t/${thread.id}`
  const review = `/projects/${pid}/threads/${thread.id}/review`
  const comment = { id: 'one', path: 'file.txt', lines: '1', text: 'First note' }
  await api('PUT', review, { comments: [comment] })
  await page.goto(url)
  await page.waitForSelector('.msg.conclusion >> text=Echo: Original conversation')
  await page.waitForSelector('.chip-ctx[title="First note"]')
  const finish = await stopAndSendBeforeTranscript()
  await newConversation()
  await page.goto(url)
  await page.waitForSelector('.thread-layout .composer textarea')
  await page.fill('.composer textarea', 'Next thought')
  await api('PUT', review, { comments: [{ ...comment, text: 'Edited note' }] })
  finish()
  await page.waitForSelector('.msg.conclusion >> text=Echo: Before after')
  await page.unroute('**/api/voice/transcribe')
  assert.equal(await page.locator('.msg.user').count(), 2)
  assert.equal(await page.inputValue('.composer textarea'), 'Next thought')
  await page.waitForSelector('.chip-ctx[title="Edited note"]')
  assert.equal((await api('GET', review)).body[0].text, 'Edited note')
})

test('regression: Enter after clicking the microphone stops and sends the recording', async () => {
  await newConversation()
  await page.fill('.composer textarea', 'Draft')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-heard >> text=Heard')
  await page.keyboard.press('Shift+Enter')
  assert.equal(await page.locator('.voice-time').count(), 1)
  await page.keyboard.press('Enter')
  await page.waitForSelector('.msg.conclusion >> text=Echo: Draft Heard')
  assert.equal(await page.locator('.msg.user').count(), 1)
})

test('a long recording is transcribed in parts, settled at its quietest moment', async () => {
  await newConversation()
  await page.fill('.composer textarea', '')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForTimeout(15_000)
  await page.click('.voice button.recording')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  const text = await page.inputValue('.composer textarea')
  const parts = [...text.matchAll(/Heard (\d+\.\d) seconds/g)].map((m) => Number(m[1]))
  assert.equal(parts.length, 2, text)
  assert.ok(parts[0] >= 6 && parts[0] <= 12.5 && parts[0] + parts[1] > 12, text)
  await page.fill('.composer textarea', '')
})

test('a link with voice=1 opens a new conversation that records right away', async () => {
  const [, projectId] = page.url().match(/#\/p\/([^/]+)/)
  await page.goto(`${page.url().split('#')[0]}#/p/${projectId}/new?voice=1`)
  await page.waitForSelector('.voice.big .voice-time')
  // Back after sending must not record again.
  assert.equal(new URL(page.url()).hash, `#/p/${projectId}/new`)
  await page.waitForTimeout(1000)
  await page.click('.voice.big button.recording')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  await page.waitForSelector('.voice.big >> text=Tap to record')
  await page.fill('.composer textarea', '')
})

test('a failed transcription keeps the recording to try again', async () => {
  await newConversation()
  await page.fill('.composer textarea', 'Draft')
  await page.route('**/api/voice/transcribe', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The speech engine crashed (SIGSEGV)."}' }))
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForTimeout(2000)
  await page.click('.composer .send[title="Stop and send"]')
  await page.waitForSelector('.error-text >> text=The speech engine crashed (SIGSEGV).')
  assert.equal(await page.inputValue('.composer textarea'), 'Draft')
  await page.unroute('**/api/voice/transcribe')
  await page.click('.voice button[title="Transcribe the recording again"]')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  assert.equal(await page.locator('.error-text').count(), 0)
  const [, seconds] = (await page.inputValue('.composer textarea')).match(/^Draft Heard (\d+\.\d) seconds/) ?? []
  assert.ok(seconds >= 1.9, seconds)
  await page.fill('.composer textarea', '')
})

test('a recording without speech or sound says so instead of leaving the composer empty', async () => {
  await newConversation()
  await page.fill('.composer textarea', '')
  await page.route('**/api/voice/transcribe', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"text":""}' }))
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForTimeout(1500)
  await page.click('.voice button.recording')
  await page.waitForSelector('.error-text >> text=No speech was recognized in the recording.')
  // The recording stays, and trying again transcribes all of it.
  await page.unroute('**/api/voice/transcribe')
  await page.click('.voice button[title="Transcribe the recording again"]')
  await page.waitForFunction(() => document.querySelector('.composer textarea').value.includes('Heard'))
  const [, seconds] = (await page.inputValue('.composer textarea')).match(/^Heard (\d+\.\d) seconds/) ?? []
  assert.ok(seconds >= 1.4, seconds)
  await page.fill('.composer textarea', '')
  // A muted microphone delivers zeros.
  await page.evaluate(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await original(constraints)
      for (const track of stream.getAudioTracks()) track.enabled = false
      return stream
    }
  })
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForTimeout(1500)
  await page.click('.voice button.recording')
  await page.waitForSelector('.error-text >> text=The microphone delivered only silence.')
  assert.equal(await page.inputValue('.composer textarea'), '')
  await page.reload()
})

test('voice input offers to download a speech model that is missing', async () => {
  const { models } = (await api('PUT', '/voice/model', { id: 'whisper-small' })).body
  assert.deepEqual(models.map((m) => [m.id, m.installed]), [
    ['parakeet-v3', true],
    ['cohere-transcribe-2-nano', false],
    ['cohere-transcribe-2', false],
    ['whisper-small', false],
    ['whisper-turbo', false],
  ])
  assert.equal((await api('PUT', '/voice/model', { id: 'no-such-model' })).status, 404)
  await newConversation()
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-setup >> text=Download Whisper Small')
  assert.equal(await page.locator('.voice-time').count(), 0)
  // Back on a downloaded model, the microphone records again.
  await api('PUT', '/voice/model', { id: 'parakeet-v3' })
  await page.waitForSelector('.voice-setup >> text=Parakeet V3 is ready')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.waitForSelector('.voice-setup', { state: 'detached' })
  await page.click('.voice button[title="Discard the recording"]')
})

test('voice input discards recordings and releases a microphone granted after navigation', async () => {
  await newConversation()
  await page.fill('.composer textarea', 'Keep this draft')
  await page.click('.voice button[title="Voice input"]')
  await page.waitForSelector('.voice-time')
  await page.press('.voice button[title="Discard the recording"]', 'Enter')
  await page.waitForSelector('.voice-time', { state: 'detached' })
  assert.equal(await page.inputValue('.composer textarea'), 'Keep this draft')
  await page.evaluate(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    window.voiceTracks = null
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await original(constraints)
      window.voiceTracks = stream.getTracks()
      await new Promise((resolve) => { window.allowVoice = resolve })
      return stream
    }
  })
  await page.click('.voice button[title="Voice input"]')
  await page.waitForFunction(() => window.allowVoice)
  await page.locator('a.card').first().click()
  await page.waitForSelector('text=What do you want to build?', { state: 'detached' })
  await page.evaluate(() => window.allowVoice())
  await page.waitForFunction(() => window.voiceTracks.every((track) => track.readyState === 'ended'))
  await page.reload()
})

test('voice input rejects missing or incomplete PCM', async () => {
  for (const audio of [undefined, '', 'AQ==']) {
    assert.equal((await api('POST', '/voice/transcribe', { audio })).status, 400)
  }
})
