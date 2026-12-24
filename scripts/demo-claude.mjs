#!/usr/bin/env node
// Stand-in for Claude Code that plays the scripted demo conversations of scripts/screenshots.mjs. It speaks
// the same stream-json protocol as test/fake-claude.mjs and answers through Savor's MCP tools.
// DEMO_SITE_URL is the page the demo opens in the preview: Savor's landing page for the screenshots, the
// bakery page for the video. DEMO_PAUSE_MS slows the turns down for
// scripts/demo-video.mjs, so the video shows the agent at work.
import readline from 'node:readline'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const MODEL = 'sonnet'
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('2.1.0 (Claude Code)')
  process.exit(0)
}
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, email: 'demo@savor.dev' }))
  process.exit(0)
}
// Savor's probe: models and commands for the composer.
if (!args.includes('--mcp-config')) {
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line)
    const answer = (response) => console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } }))
    if (msg.request?.subtype === 'get_context_usage') return answer({ skills: { skillFrontmatter: [] } })
    if (msg.request?.subtype !== 'initialize') return
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max']
    answer({
      models: [
        { value: 'default', displayName: 'Default (recommended)', supportedEffortLevels: efforts },
        { value: MODEL, displayName: 'Sonnet', supportedEffortLevels: efforts },
        { value: 'opus', displayName: 'Opus', supportedEffortLevels: efforts },
      ],
      commands: [],
    })
  })
  await new Promise(() => {})
}

const config = args[args.indexOf('--mcp-config') + 1]
const mcp = JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers.savor
const sessionId = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : (args[args.indexOf('--session-id') + 1] ?? crypto.randomUUID())
const out = (e) => process.stdout.write(JSON.stringify(e) + '\n')
const client = new Client({ name: 'demo-claude', version: '1' })
await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: mcp.headers } }))
const call = async (name, a) => {
  const r = await client.callTool({ name, arguments: a })
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`)
  return name === 'open_browser' ? null : JSON.parse(r.content[0].text)
}
const say = (text) => out({ type: 'assistant', parent_tool_use_id: null, message: { model: MODEL, usage: { input_tokens: 1200, cache_read_input_tokens: 30000 }, content: [{ type: 'text', text }] } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const pause = () => sleep(Number(process.env.DEMO_PAUSE_MS ?? 0))

async function handoff(input, de) {
  const guests = Number(input.match(/\d+/)[0])
  const target = await call('start_conversation', {
    project: path.join(process.env.DEMO_ROOT, 'brotzeit'),
    label: de ? 'Backplan für Samstag' : 'Saturday bake plan',
    prompt: de ? `Backplan für ${guests} Gäste. Je ein Brötchen, nur ein Entwurf. Frag Robin vor der Freigabe.` : `Bake plan for ${guests} guests. One roll each, draft only. Ask Robin before approval.`,
  })
  const ref = { project: target.project, id: target.id }
  await call('send_acknowledgement_message', {
    label: de ? 'Frühstück für Gäste' : 'Breakfast for guests',
    summary: de ? 'Backplan bei Brotzeit anfragen und Menge prüfen.' : 'Request a bake plan from Brotzeit and verify the count.',
    text: de ? `[Brotzeit](${target.url}) erstellt den Backplan. Ich prüfe die Menge.` : `[Brotzeit](${target.url}) is drafting the bake plan. I’ll check the count.`,
  })
  async function waitForReply(match) {
    for (let i = 0; i < 120; i++) {
      const { messages } = await call('read_conversation', ref)
      const reply = messages.find((m) => m.kind === 'conclusion' && match(m))
      if (reply) return reply.text
      await sleep(250)
    }
    throw new Error('Timed out waiting for Brotzeit')
  }
  const plan = await waitForReply((m) => m.questions?.length)
  const [rye, wheat] = plan.match(/\d+/g).map(Number)
  const total = rye + wheat
  if (total !== guests) throw new Error(`Expected ${guests} rolls, got ${total}`)
  await sleep(3500)
  await call('send_to_conversation', { ...ref, text: de ? `Die Menge stimmt für ${guests} Gäste.` : `The count checks out for ${guests} guests.` })
  const result = await waitForReply((m) => m.text?.includes(de ? 'bleibt ein Entwurf' : 'stays a draft'))
  const sum = `${rye} + ${wheat} = ${total}`
  await call('send_conclusion_message', {
    text: de
      ? `**${sum} Brötchen** für ${guests} Gäste. Genau eins pro Person.\n\n${result} [Backplan und Entscheidung bei Brotzeit](${target.url})`
      : `**${sum} rolls** for ${guests} guests. Exactly one each.\n\n${result} [Bake plan and decision in Brotzeit](${target.url})`,
  })
}

const CHECKLIST = `# Website Launch Checklist

## Domain
- [ ] Point brotzeit-bakery.de to the new host
- [ ] Redirect www to the bare domain

## SEO basics
- [ ] Title and description for every page
- [ ] Opening hours as structured data

## Google Business Profile
- [ ] Link the new website
- [ ] Update photos and opening hours
`

const TIPS = `# Lightning tips

## Checkout
- [ ] Reuse the L402 checkout from starter (PAYMENTS_BACKEND)
- [ ] One invoice per tip, paid to the artist's Lightning address

## Song page
- [ ] Tip button with the default amount
- [ ] Thank-you note after payment
`

let started = false
async function turn(text) {
  const input = text.slice(text.indexOf('New input:\n') + 'New input:\n'.length).trim()
  if (!started) out({ type: 'system', subtype: 'init', session_id: sessionId })
  started = true
  const label = text.includes('"threadLabel":null')

  if (/^(Lass Brotzeit|Ask Brotzeit)/.test(input)) {
    await handoff(input, input.startsWith('Lass'))
  } else if (/^(Backplan für|Bake plan for)/.test(input)) {
    const de = input.startsWith('Backplan')
    await pause()
    await call('send_conclusion_message', {
      text: de ? 'Samstag · **7 Roggenbrötchen und 5 Weizenbrötchen**' : 'Saturday · **7 rye rolls and 5 wheat rolls**',
      questions: [{
        title: de ? 'Robin, soll der Backplan in die Produktion?' : 'Robin, send this plan to production?',
        body: de ? 'Ich empfehle, wie beauftragt beim Entwurf zu bleiben.' : 'I recommend keeping the draft as requested.',
        options: de ? ['Als Entwurf behalten', 'Freigeben'] : ['Keep as draft', 'Approve'],
        recommended: 0,
      }],
    })
  } else if (/^(Die Menge stimmt|The count checks out)/.test(input)) {
    const context = JSON.parse(text.split('Savor context:\n')[1].split('\n')[0])
    if (context.requestOrigin !== 'agent' || !context.decisions.length) throw new Error('Expected an agent message with an open decision')
    await call('send_conclusion_message', {
      text: input.startsWith('Die') ? 'Kontors Mengenprüfung ist keine Freigabe. Robin entscheidet.' : 'Kontor’s count check is not approval. Robin decides.',
    })
  } else if (/Selected: (Als Entwurf behalten|Keep as draft)/.test(input)) {
    await call('send_conclusion_message', { text: input.includes('Entwurf') ? 'Robin hat entschieden. Der Backplan bleibt ein Entwurf.' : 'Robin decided. The bake plan stays a draft.' })
  } else if (input.includes('Rework the landing page')) {
    if (label) await call('set_thread_label', { label: 'Landing page rework' })
    await call('send_acknowledgement_message', { text: 'Reworking site/index.html.', summary: 'Dark landing page with numbered steps.' })
    say('Drafting the hero and the five steps.')
    await call('send_conclusion_message', {
      text: 'The first draft of site/index.html has the new hero, the app as the stage and five numbered steps. One choice before I polish it:',
      questions: [{ title: 'Which headline?', body: '', options: ['Your coding agents. On your own machine.', 'Agents that report back.', 'Your agents work for hours.'], recommended: 0 }],
    })
  } else if (input.includes('Selected: Your coding agents')) {
    say('Setting the headline.')
    await call('open_browser', { url: process.env.DEMO_SITE_URL })
    await call('send_conclusion_message', { text: `The hero reads **Your coding agents. On your own machine.** The page is live at ${process.env.DEMO_SITE_URL}.` })
  } else if (input.includes('German page')) {
    say('Adding site/de/index.html.')
    await call('open_browser', { url: process.env.DEMO_SITE_URL })
    await call('send_conclusion_message', {
      text: 'The German page is at /de/, both pages link each other with hreflang, and the preview is reloaded.',
      suggestions: ['Retake the screenshots in the dark theme', 'Review both pages on a phone', 'Update llms.txt for the new content'],
    })
  } else if (input.includes('tip the artist')) {
    if (label) await call('set_thread_label', { label: 'Lightning tips for artists' })
    await call('send_acknowledgement_message', { text: 'Planning tips with the L402 checkout.', summary: 'Lightning tips on every song page.' })
    say('Reading the checkout module from starter.')
    const doc = await call('create_document', { title: 'Lightning tips', content: TIPS })
    await call('send_conclusion_message', {
      text: `Plan written: [Lightning tips](${doc.url}). The checkout from starter fits as it is, and tips go straight to the artist's wallet. Two questions:`,
      questions: [
        { title: 'What should the default tip be?', body: 'Free text, in sats.', options: [] },
        { title: 'Where does the tip button go?', body: '', options: ['Under the player', 'Next to Share', 'Both'], recommended: 0 },
      ],
    })
  } else if (input.includes('imprint')) {
    if (label) await call('set_thread_label', { label: 'New office address' })
    await call('send_acknowledgement_message', { text: 'Updating imprint and privacy pages.', summary: 'New address in imprint and privacy.' })
    say('Replacing the address.')
    await call('send_conclusion_message', {
      text: 'The new address is in impressum.html and datenschutz.html, and the old one appears nowhere else on the site.',
      suggestions: ['Update the address in the email signature', 'Deploy the site'],
    })
  } else if (input.includes('launch checklist')) {
    if (label) await call('set_thread_label', { label: 'Website launch checklist' })
    await call('send_acknowledgement_message', { text: 'Writing the checklist as a document.', summary: 'Launch checklist for the new website.' })
    say('Drafting the checklist.')
    const doc = await call('create_document', { title: 'Website Launch Checklist', content: CHECKLIST })
    await call('send_conclusion_message', {
      text: `Checklist created: [Website Launch Checklist](${doc.url}). It covers domain, SEO basics, Google Business Profile and photos. Two questions:`,
      questions: [
        { title: 'What is the launch date?', body: 'Free text, e.g. a date or a week.', options: [] },
        { title: 'Should we offer online pre-orders?', body: '', options: ['Yes', 'Later', 'No'], recommended: 0 },
      ],
    })
  } else if (input.includes('landing page')) {
    if (label) await call('set_thread_label', { label: 'Brotzeit Bakery Landing Page' })
    await call('send_acknowledgement_message', { text: 'Building the page in index.html.', summary: 'Landing page for the Brotzeit bakery.' })
    await pause()
    say('Drafting the hero, the bestsellers and the map.')
    await pause()
    await call('send_conclusion_message', {
      text: 'The first draft of index.html has a hero, three bestsellers and a map placeholder. One choice before I polish it:',
      questions: [{ title: 'Which accent color?', body: '', options: ['Warm orange', 'Deep green', 'Rye brown'], recommended: 0 }],
    })
  } else if (input.includes('Warm orange')) {
    say('Warm orange it is.')
    await pause()
    await call('open_browser', { url: process.env.DEMO_SITE_URL })
    await call('send_conclusion_message', { text: `Warm orange (#d9792b) is the accent in index.html. The page is live at ${process.env.DEMO_SITE_URL}.` })
  } else if (input.includes('hero more character')) {
    // The fan-out of scripts/demo-video.mjs: each model writes its own hero into its worktree and commits it.
    const opus = args.includes('opus')
    if (label) await call('set_thread_label', { label: 'Bolder hero' })
    await call('send_acknowledgement_message', { text: 'Reworking the hero in index.html.', summary: 'A hero with more character.' })
    say('Trying a bolder headline.')
    await pause()
    const page = fs.readFileSync('index.html', 'utf8')
    fs.writeFileSync(
      'index.html',
      opus
        ? page
            .replace('Baked fresh.<br>Shared warm.', 'Sourdough<br>at sunrise.')
            .replace('.hero { padding: 72px 24px 56px; }', '.hero { padding: 72px 24px 56px; background: #2b1d14; color: #faf6f0; } .hero h1 { font-weight: 800; letter-spacing: -.03em; }')
        : page.replace('Baked fresh.<br>Shared warm.', 'Real bread.<br>Real early.').replaceAll('#d9792b', '#2f6b4f'),
    )
    execFileSync('git', ['commit', '-qam', opus ? 'Dark hero: Sourdough at sunrise' : 'Green hero: Real bread, real early'])
    await call('open_browser', { url: `${process.env.DEMO_SITE_URL}${path.relative(process.env.DEMO_ROOT, process.cwd())}/index.html` })
    await call('send_conclusion_message', {
      text: opus
        ? 'A dark hero with **“Sourdough at sunrise.”** in extra bold, cream on espresso brown. Committed.'
        : 'A green accent and the headline **“Real bread. Real early.”**, the layout unchanged. Committed.',
    })
  } else if (input.includes('launch date')) {
    say('Adding the launch date and a pre-order section.')
    await pause()
    await call('send_conclusion_message', {
      text: 'Checklist updated: launch on Saturday, 7 November, and a new section for online pre-orders (payment, pickup slots, order cut-off).',
      suggestions: ['Set up the pre-order form', 'Write the launch announcement for Instagram'],
    })
  } else if (input.includes('out of date')) {
    if (label) await call('set_thread_label', { label: 'Morning site check' })
    await call('send_acknowledgement_message', { text: 'Opening the website in the preview.', summary: 'Morning check of the bakery website.' })
    await call('open_browser', { url: process.env.DEMO_SITE_URL })
    say('Reading the page.')
    await pause()
    await call('send_conclusion_message', {
      text: 'Two things are out of date on brotzeit-bakery.de:\n\n- The opening hours still show the summer hours (until 19:00).\n- The bestsellers lack the Christmas stollen, which is in the shop since Monday.',
      suggestions: ['Update the opening hours', 'Add the Christmas stollen to the bestsellers'],
    })
  } else {
    say('Enlarging the headline and reloading.')
    await sleep(300)
    await pause()
    // The video's page starts with a smaller headline; the screenshots' page already has the larger one.
    const page = fs.readFileSync('index.html', 'utf8')
    if (page.includes('clamp(2.5rem, 4.5vw, 4.5rem)')) {
      fs.writeFileSync('index.html', page.replace('clamp(2.5rem, 4.5vw, 4.5rem)', 'clamp(3rem, 7vw, 6rem)'))
      await call('open_browser', { url: process.env.DEMO_SITE_URL })
    }
    await call('send_conclusion_message', {
      text: 'The hero headline is larger (up to 6rem, was 4.5rem) and the preview is reloaded.',
      suggestions: ['Replace the map placeholder with a real OpenStreetMap embed', 'Add a short story section about the bakery and a contact footer', 'Add photos of the three bestsellers'],
    })
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done', modelUsage: { [MODEL]: { contextWindow: 200000 } } })
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.type === 'control_request') return out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
  if (msg.type === 'user') turn(msg.message.content.find((c) => c.type === 'text').text)
})
rl.on('close', () => client.close().then(() => process.exit(0)))
