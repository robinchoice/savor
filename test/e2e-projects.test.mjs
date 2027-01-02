import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { TMP, PROJECT, browser, page, token, base, reports, SCHOLAR, api, until, redeem, send, setupProject } from './e2e.mjs'

before(setupProject)

test('a new project gets its own folder with a git repository', async () => {
  const dir = path.join(TMP, 'new projects')
  await page.click('text=Projects')
  await page.click('text=Start new project')
  await page.click('text=Change folder')
  await page.fill('input[placeholder="Folder for new projects"]', dir)
  await page.fill('input[placeholder="Name of the new project"]', 'Bakery Site')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.project-tab.active:has-text("Bakery Site")')
  // Its maintenance workflows start paused, and the first conversation asks whether they should run.
  await page.waitForURL(/#\/p\/[^/]+\/t\//)
  const project = (await api('GET', '/projects')).body.find((p) => p.name === 'Bakery Site')
  const workflows = (await api('GET', `/projects/${project.id}/workflows`)).body.sort((a, b) => a.name.localeCompare(b.name))
  assert.deepEqual(workflows.map((w) => [w.name, w.enabled, w.onModelChange, w.cron]), [['Leftovers', false, false, '0 18 * * 1-5'], ['Uplift check', false, true, null]])
  const [thread] = (await api('GET', `/projects/${project.id}/threads`)).body
  assert.match((await api('GET', `/projects/${project.id}/threads/${thread.id}`)).body.messages[0].text, /^This is a new code project\./)
  await api('PATCH', `/projects/${project.id}/threads/${thread.id}`, { completed: true })
  const folder = path.join(dir, 'bakery-site')
  assert.ok(fs.existsSync(path.join(folder, '.git')), 'git repository')
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: folder }).toString(), '', '.savor/ stays out of git')
  // The next new project is offered the same folder, and a folder that exists is not taken over.
  assert.ok((await api('GET', '/me')).body.projectsDir.endsWith('new projects'))
  assert.equal((await api('POST', '/projects', { path: folder, name: 'Bakery Site', create: true })).status, 400)
})

test('a project type brings its role and workflows, and its folders from the answers in the form', async () => {
  await page.click('text=Projects')
  await page.click('text=Start new project')
  await page.click('.project-type:has-text("Kontor")')
  await page.fill('input[placeholder="Name of the new project"]', 'Household')
  await page.keyboard.press('Enter')
  await page.click('.type-form .ws-chip:has-text("Car")')
  await page.click('.type-form .ws-chip:has-text("Insurance")')
  await page.click('.type-form label.check input')
  await page.click('.type-form button:has-text("Create project")')
  await page.waitForURL(/#\/p\/[^/]+\/today$/)
  await page.waitForSelector('text=The Kontor briefing is off. Turn it on under Workflows.')
  const project = (await api('GET', '/projects')).body.find((p) => p.name === 'Household')
  assert.match((await api('GET', `/projects/${project.id}/role`)).body.role, /This project is a Kontor/)
  const workflows = (await api('GET', `/projects/${project.id}/workflows`)).body.sort((a, b) => a.name.localeCompare(b.name))
  assert.deepEqual(workflows.map((w) => [w.name, w.enabled]), [['Inbox triage', true], ['Kontor briefing', false], ['Kontor weekly review', true]])
  assert.ok(workflows.every((w) => w.collection === 'Kontor' && w.cron))
  assert.deepEqual((await api('GET', `/projects/${project.id}/threads`)).body, [], 'no conversation sets it up')
  const kontor = project.path
  assert.ok(['inbox', 'notes', 'finance', 'contracts', 'car'].every((d) => fs.existsSync(path.join(kontor, d))))
  assert.ok(!fs.existsSync(path.join(kontor, 'insurance')))
  assert.equal(fs.readFileSync(path.join(kontor, 'tasks.md'), 'utf8'), '# Tasks\n\n')
  assert.match(fs.readFileSync(path.join(kontor, 'README.md'), 'utf8'), /^# Household\n\nKontor for a private household\.\n\n- inbox\/: new things to file\n- notes\/: notes\n- finance\/\n- contracts\/\n- car\/\n/)

  // Academic writing: the chapters follow the kind of work and its language, and the work opens.
  await page.click('text=Projects')
  await page.click('text=Start new project')
  await page.click('.project-type:has-text("Academic writing")')
  await page.fill('input[placeholder="Name of the new project"]', 'Heat Pumps')
  await page.keyboard.press('Enter')
  await page.selectOption('.type-form label:has-text("Kind of work") select', 'master')
  await page.fill('.type-form label:has-text("Your name") input', 'Ada Example')
  await page.selectOption('.type-form label:has-text("Language of the work") select', 'de')
  await page.selectOption('.type-form label:has-text("Hand in as") select', 'typst')
  await page.fill('.type-form label:has-text("Target length") input', '20.000–25.000')
  // Enter in a field doesn't create the project before the rest is answered.
  await page.press('.type-form label:has-text("Target length") input', 'Enter')
  assert.ok(await page.isVisible('.type-form'))
  await page.click('.type-form button:has-text("Create project")')
  await page.waitForURL(/#\/p\/[^/]+$/)
  await page.waitForSelector('.study-work:has-text("0 of 20,000 words") >> text=PDF (Typst)')
  assert.equal(await page.locator('.study-work .ws-check.lvl-warn').count(), 0, 'empty chapters of a new manuscript are no warning')
  const thesis = (await api('GET', '/projects')).body.find((p) => p.name === 'Heat Pumps')
  assert.equal(thesis.type, 'academic-writing')
  assert.deepEqual((await api('GET', `/projects/${thesis.id}/threads`)).body, [])
  assert.deepEqual(fs.readdirSync(path.join(thesis.path, 'manuscript')), ['01-einleitung.md', '02-grundlagen.md', '03-methode.md', '04-ergebnisse.md', '05-diskussion.md', '06-fazit.md'])
  assert.equal(fs.readFileSync(path.join(thesis.path, 'manuscript/01-einleitung.md'), 'utf8'), '# Einleitung\n')
  assert.ok(['sources', 'notes/ai-use.md', 'references.bib'].every((f) => fs.existsSync(path.join(thesis.path, f))))
  assert.equal(fs.readFileSync(path.join(thesis.path, '.gitignore'), 'utf8'), 'export/\n')
  assert.equal(fs.readFileSync(path.join(thesis.path, 'PROJECT.md'), 'utf8'), '# Heat Pumps\n\n- Art der Arbeit: Masterarbeit\n- Verfasst von: Ada Example\n- Sprache: Deutsch\n- Zitierstil: APA 7\n- Abgabe als: PDF (typst)\n- Umfang: 20000 Wörter\n- Quellen: PDFs in sources/, Einträge in references.bib\n')
  // The style comes from the CSL repository, so offline it is missing until the Export tab fetches it.
  const yaml = fs.readFileSync(path.join(thesis.path, 'pandoc.yaml'), 'utf8').replace('csl: styles/apa.csl\n', '')
  assert.equal(yaml, 'bibliography: references.bib\nciteproc: true\nto: typst\npdf-engine: typst\nmetadata:\n  title: "Heat Pumps"\n  author: "Ada Example"\n  lang: "de-DE"\n  reference-section-title: "Literaturverzeichnis"\n')
  await api('DELETE', `/projects/${project.id}`)
  await api('DELETE', `/projects/${thesis.id}`)
})

test('paired devices create projects only in new folders under the configured projects folder', async () => {
  const root = path.join(TMP, 'remote projects')
  const baseline = (await api('POST', '/projects', { path: path.join(root, 'baseline'), create: true })).body
  const paired = await redeem((await api('POST', '/devices/pairing')).body.code, 'Project creator')
  const cookie = paired.headers.get('set-cookie').split(';')[0]
  const create = (body) => api('POST', '/projects', { create: true, ...body }, cookie)
  for (const folder of ['../escape', 'nested/project', '/absolute', '.', '..', '', 'a\\b']) {
    assert.equal((await create({ folder })).status, 403, folder)
  }
  assert.equal((await create({ path: path.join(root, 'arbitrary'), folder: 'arbitrary' })).status, 403)
  assert.equal((await create({ folder: 'existing', create: false })).status, 403)
  const existing = path.join(root, 'existing')
  fs.mkdirSync(existing)
  fs.writeFileSync(path.join(existing, 'keep.txt'), 'unchanged')
  assert.equal((await create({ folder: 'existing' })).status, 400)
  assert.equal(fs.readFileSync(path.join(existing, 'keep.txt'), 'utf8'), 'unchanged')
  const link = path.join(root, 'linked')
  fs.symlinkSync(path.join(TMP, 'missing-target'), link)
  assert.equal((await create({ folder: 'linked' })).status, 400, 'dangling symlinks cannot be taken over')
  fs.unlinkSync(link)
  assert.equal((await create({ folder: 'unknown-type', type: 'toString' })).status, 400)
  assert.equal(fs.existsSync(path.join(root, 'unknown-type')), false)

  const remote = await browser.newContext({ locale: 'en-US' })
  const [cookieName, cookieValue] = cookie.split('=')
  await remote.addCookies([{ name: cookieName, value: cookieValue, url: base }])
  const devicePage = await remote.newPage()
  try {
    for (const [width, height, name] of [[1400, 900, 'Remote Desktop Thesis'], [390, 844, 'Remote Mobile Thesis']]) {
      await devicePage.setViewportSize({ width, height })
      await devicePage.goto(base)
      await devicePage.getByRole('button', { name: 'Projects', exact: true }).click()
      assert.equal(await devicePage.getByText('Open any folder', { exact: true }).count(), 0)
      await devicePage.click('text=Start new project')
      assert.equal(await devicePage.getByText('Change folder', { exact: true }).count(), 0)
      await devicePage.click('.project-type:has-text("Academic writing")')
      await devicePage.fill('input[placeholder="Name of the new project"]', name)
      await devicePage.click('button:has-text("Next")')
      await devicePage.fill('.type-form label:has-text("Your name") input', 'Remote Author')
      await devicePage.click('.type-form button:has-text("Create project")')
      // The page may show another project first; the new one opens once its setup is done.
      await until(async () => (await api('GET', '/projects')).body.some((p) => p.name === name))
      const thesis = (await api('GET', '/projects')).body.find((p) => p.name === name)
      await devicePage.waitForURL(new RegExp(`#/p/${thesis.id}$`))
      assert.equal(path.dirname(thesis.path), root)
      assert.equal(thesis.type, 'academic-writing')
      assert.match((await api('GET', `/projects/${thesis.id}/role`)).body.role, /This project is a piece of academic writing/)
      assert.ok(fs.existsSync(path.join(thesis.path, 'manuscript')))
      const workflows = (await api('GET', `/projects/${thesis.id}/workflows`)).body
      assert.equal(workflows.length, 4)
      assert.ok(workflows.every((w) => w.origin === 'remote'))
      assert.equal((await api('PATCH', `/projects/${thesis.id}`, { role: 'Arbitrary instructions' }, cookie)).status, 403)
      assert.equal((await create({ folder: path.basename(thesis.path) })).status, 400)
      assert.equal((await api('GET', '/me')).body.projectsDir, root)
      await api('DELETE', `/projects/${thesis.id}`)
    }
  } finally {
    await remote.close()
    const device = (await api('GET', '/devices')).body.find((d) => d.name === 'Project creator')
    await api('DELETE', `/devices/${device.id}`)
    await api('DELETE', `/projects/${baseline.id}`)
  }
})

test('an academic project checks its citations and exports with pandoc', async () => {
  const dir = path.join(TMP, 'thesis')
  fs.mkdirSync(path.join(dir, 'manuscript'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manuscript/01-intro.md'), '# Intro\n\nHeat pumps work [@miara2023, p. 4]. Mail a@b.de.\n\nSee @fig:map and [@ghost2021].\n')
  fs.writeFileSync(path.join(dir, 'manuscript/02-empty.md'), '# Empty\n')
  fs.writeFileSync(path.join(dir, 'references.bib'), '@article{miara2023,\n  title = {Heat pumps}\n}\n')
  fs.writeFileSync(path.join(dir, 'PROJECT.md'), 'Target length: 1.000 words\n')
  fs.writeFileSync(path.join(dir, 'pandoc.yaml'), 'to: docx\nbibliography: references.bib\ncsl: styles/apa.csl\nciteproc: true\n')
  const project = (await api('POST', '/projects', { path: dir })).body
  await api('PATCH', `/projects/${project.id}`, { type: 'academic-writing' })
  await page.goto(`${base}/#/p/${project.id}/export`)
  await page.waitForSelector('.ws-check.lvl-info:has-text("1 of 2 cited sources are in references.bib")')
  await page.waitForSelector('.ws-check.lvl-error:has-text("[@ghost2021] has no entry") >> text=manuscript/01-intro.md:5')
  await page.waitForSelector('.ws-check.lvl-warn:has-text("02-empty.md is empty")')
  await page.waitForSelector('.ws-check.lvl-info:has-text("of 1,000 words")')
  await page.waitForSelector('.ws-chip.on:has-text("APA 7")')
  // The format goes into pandoc.yaml, and the rest of the file stays.
  await page.click('.ws-chip:has-text("PDF (LaTeX)")')
  await until(() => fs.readFileSync(path.join(dir, 'pandoc.yaml'), 'utf8').includes('to: latex\n'))
  assert.match(fs.readFileSync(path.join(dir, 'pandoc.yaml'), 'utf8'), /pdf-engine: xelatex\n/)
  await page.click('.ws-chip:has-text("DOCX")')
  await until(() => fs.readFileSync(path.join(dir, 'pandoc.yaml'), 'utf8') === 'to: docx\nbibliography: references.bib\ncsl: styles/apa.csl\nciteproc: true\n')
  await page.click('button:has-text("Export DOCX")')
  await page.waitForSelector('.ws-card.done:has-text("Exported") >> text=citation ghost2021 not found')
  const out = `export/thesis-${new Date().toISOString().slice(0, 10)}.docx`
  assert.deepEqual(fs.readFileSync(path.join(dir, out), 'utf8').split('\n'), ['--defaults', 'pandoc.yaml', 'manuscript/01-intro.md', 'manuscript/02-empty.md', '-o', out])
  const download = await fetch(`${base}/api/projects/${project.id}/export/${path.basename(out)}`, { headers: { cookie: `savor_token=${token}` } })
  assert.equal(download.status, 200)
  await page.waitForSelector(`.ws-file:has-text("${out}")`)
  // A RIS export (Citavi, EndNote) gets the keys pandoc gives it: the ID, else authors and year.
  fs.writeFileSync(path.join(dir, 'references.ris'), 'TY  - JOUR\r\nAU  - Ghost, Anna\r\nPY  - 2021\r\nER  - \r\n\r\nTY  - BOOK\r\nID  - miara2023\r\nER  -\r\nTY  - JOUR\r\nAU  - Ghost, Ben\r\nPY  - 2021\r\nER  - \r\n')
  fs.writeFileSync(path.join(dir, 'manuscript/01-intro.md'), '# Intro\n\nHeat pumps work [@miara2023; @Ghost_2021; @Ghost_2021a; @Ghost_2021b].\n')
  fs.writeFileSync(path.join(dir, 'pandoc.yaml'), 'to: docx\nbibliography: references.ris\nciteproc: true\n')
  const ris = (await api('GET', `/projects/${project.id}/export`)).body.checks.map((c) => c.text)
  assert.ok(ris.includes('3 of 4 cited sources are in references.ris'), ris.join('\n'))
  assert.ok(ris.includes('[@Ghost_2021b] has no entry in references.ris'))
  await api('DELETE', `/projects/${project.id}`)
})

test('academic writing shows its sources, one chat and the work, and adds sources by search and upload', async () => {
  const dir = path.join(TMP, 'study')
  fs.mkdirSync(path.join(dir, 'manuscript'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'manuscript/01-intro.md'), '# Intro\n\nHeat pumps work [@miara2022].\n')
  fs.writeFileSync(path.join(dir, 'references.bib'), '')
  fs.writeFileSync(path.join(dir, 'pandoc.yaml'), 'to: docx\nbibliography: references.bib\nciteproc: true\n')
  fs.writeFileSync(path.join(dir, 'PROJECT.md'), '# Heat\n\n- Kind of work: Term paper\n- Target length: 1000 words\n')
  const project = (await api('POST', '/projects', { path: dir })).body
  await api('PATCH', `/projects/${project.id}`, { type: 'academic-writing' })
  await page.goto(`${base}/#/p/${project.id}`)
  await page.waitForSelector('.subtab.active:has-text("Work")')
  await page.waitForSelector('.study-work:has-text("Term paper") >> text=3 of 1,000 words')
  assert.equal(await page.locator('.subtab:has-text("Conversations")').count(), 0)
  assert.equal(await page.locator('.subbar [title="Background processes"]').count(), 0, 'no terminal or processes')
  await page.waitForSelector('.study-source.missing:has-text("[@miara2022]")')
  await page.waitForSelector('.study-work .ws-check.lvl-error:has-text("[@miara2022] has no entry")')

  // A search hit comes in with its BibTeX from the DOI under Savor's key, and the next open PDF
  // when the first link fails.
  await page.click('.study-actions button:has-text("Search")')
  await page.fill('.study-search input', 'heat pumps')
  await page.press('.study-search input', 'Enter')
  await page.waitForSelector('.study-hit:has-text("Heat pumps in old buildings")')
  assert.ok(await page.locator('.study-hit:has-text("A work without a DOI") button').isDisabled())
  await page.click('.study-hit:has-text("Heat pumps in old buildings") button')
  await page.waitForSelector('.study-note:has-text("Added miara2022 with its PDF.")')
  assert.match(fs.readFileSync(path.join(dir, 'references.bib'), 'utf8'), /^@article\{miara2022, title=\{Heat pumps in \{old\} buildings\}, .*DOI=\{10\.1000\/heat\.1\}\n\}\n$/)
  assert.equal(fs.readFileSync(path.join(dir, 'sources/miara2022.pdf'), 'utf8'), SCHOLAR['/pdf/heat.pdf'])
  // Every agent gets the PDF's text, page by page.
  await until(() => fs.existsSync(path.join(dir, 'sources/text/miara2022.txt')))
  assert.equal(fs.readFileSync(path.join(dir, 'sources/text/miara2022.txt'), 'utf8'), '--- page 1 ---\nHeat pumps in old buildings.\n\n--- page 2 ---\nOld buildings need lower flow temperatures.\n\n--- page 3 ---\nConclusions.\n')
  await page.waitForSelector('.study-source:has-text("Heat pumps in old buildings") >> text=cited 1×')
  await page.waitForSelector('.study-source:has-text("Heat pumps in old buildings") >> text=Miara & Ruhl · 2022')
  assert.equal(await page.locator('.study-source.missing').count(), 0)
  await page.waitForSelector('.study-work .ws-check.lvl-ok:has-text("Ready to export")')
  assert.equal((await api('POST', `/projects/${project.id}/sources`, { doi: '10.1000/heat.1' })).status, 400, 'already in the bibliography')
  assert.equal((await api('POST', `/projects/${project.id}/sources`, { doi: 'not a doi' })).status, 400)

  // An uploaded PDF with a DOI in its metadata gets its entry; one without lands as it is.
  await page.setInputFiles('.study-actions input[type=file]', [
    { name: 'paper.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n<x:xmpmeta><prism:doi>10.1000/xmp.2</prism:doi></x:xmpmeta>') },
    { name: 'my scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\nscan, cites doi 10.1000/heat.1') },
  ])
  await page.waitForSelector('.study-note:has-text("Savor found no DOI in some of them")')
  assert.ok(fs.existsSync(path.join(dir, 'sources/ghost2020.pdf')))
  assert.ok(fs.existsSync(path.join(dir, 'sources/my scan.pdf')))
  await page.waitForSelector('.study-source:has-text("my scan.pdf") >> text=no entry yet')
  assert.equal((await api('POST', `/projects/${project.id}/sources/upload`, { name: 'x.pdf', dataUrl: `data:application/pdf;base64,${Buffer.from('hello').toString('base64')}` })).status, 400)
  await page.click('.study-source:has-text("Ghosts in the machine")')
  await page.waitForSelector('.study-detail >> text=doi.org/10.1000/xmp.2')
  await page.click('.study-detail button:has-text("All sources")')

  // Without OpenAlex, Crossref searches, and the page says so; when neither answers, the error does.
  await page.fill('.study-search input', 'heat limited')
  await page.press('.study-search input', 'Enter')
  await page.waitForSelector('.study-search >> text=these results come from Crossref')
  await page.waitForSelector('.study-search >> text=in Crossref')
  await page.waitForSelector('.study-hit:has-text("Heat networks") >> text=Ada Miara, Heat Lab · 2019 · Energy Journal')
  assert.equal(await page.locator('.study-hit:has-text("Heat networks") .tag:has-text("PDF")').count(), 0, 'Crossref does not know open PDFs')
  await page.waitForSelector('.study-hit:has-text("Heat networks") >> text=7 citations')
  const hits = (await api('GET', `/projects/${project.id}/sources/search?q=heat%20limited&sort=cited`)).body
  assert.deepEqual([hits.via, hits.hits[0].doi, hits.hits[0].pdf, hits.hits[0].added], ['crossref', '10.1000/cross.3', null, false])
  const down = await api('GET', `/projects/${project.id}/sources/search?q=offline`)
  assert.deepEqual([down.status, down.body.error], [400, 'Neither OpenAlex nor Crossref is answering right now. Try again later.'])

  // An ORCID iD lists its works; one with a DOI comes in the usual way, one without only shows.
  await page.fill('.study-search input', 'https://orcid.org/0000-0002-1825-0097')
  await page.press('.study-search input', 'Enter')
  await page.waitForSelector('.study-search >> text=The works in this ORCID record')
  assert.deepEqual(await page.locator('.study-hit .title').allTextContents(), ['A talk without a DOI', 'District heating', 'A chapter in a book'])
  assert.ok(await page.locator('.study-hit:has-text("A chapter in a book") button').isDisabled(), "the book's DOI is not the chapter's")
  assert.equal(await page.locator('.study-search .ws-chip').count(), 0, 'ORCID has nothing to sort by')
  assert.ok(await page.locator('.study-hit:has-text("A talk without a DOI") button').isDisabled())
  await page.waitForSelector('.study-hit:has-text("A talk without a DOI") .tag:has-text("no DOI")')
  await page.click('.study-hit:has-text("District heating") button')
  await page.waitForSelector('.study-note:has-text("Added ruhl2021 to the bibliography")')
  assert.match(fs.readFileSync(path.join(dir, 'references.bib'), 'utf8'), /@article\{ruhl2021, title=\{District heating\}/)
  assert.equal((await api('GET', `/projects/${project.id}/sources/search?q=0000-0002-1825-0097`)).body.hits[1].added, true)
  assert.deepEqual((await api('GET', `/projects/${project.id}/sources/search?q=0000-0001-0000-000X`)).body.error, 'ORCID has no record 0000-0001-0000-000X.')

  // A chapter opens on the right, and in the middle for those who rather write.
  await page.click('.work-chapter:has-text("Intro")')
  await page.waitForSelector('.study-side .study-doc .rich-content:has-text("Heat pumps work")')
  await page.click('.study-doc-bar button:has-text("Text in the middle")')
  await page.waitForSelector('.study.swapped .study-doc .rich-content')
  assert.ok((await page.locator('.study-doc').boundingBox()).x < (await page.locator('.study-chat').boundingBox()).x)
  await page.locator('.study-doc .rich-content').fill('Resize manuscript draft')
  await page.evaluate(() => { window.resizeManuscript = document.querySelector('.study-doc .rich-content') })
  for (const [width, height] of [[1024, 768], [390, 844], [844, 390], [1400, 900]]) {
    await page.setViewportSize({ width, height })
    // The tabs come and go with the layout once the page has seen the new width (narrow up to 860 px).
    if (width <= 860) await page.click('.study-tabs button:has-text("Manuscript")')
    else await page.waitForSelector('.study-tabs', { state: 'detached' })
    await page.waitForTimeout(100)
    assert.equal(await page.evaluate(() => window.resizeManuscript === document.querySelector('.study-doc .rich-content')), true)
    assert.equal((await page.locator('.study-doc .rich-content').innerText()).trim(), 'Resize manuscript draft')
  }
  await page.click('.study-doc-bar button:has-text("Chat in the middle")')
  await page.click('.study-doc-bar button:has-text("Overview")')
  await page.waitForSelector('.study-side .study-work')

  // One chat for the work: the first message starts it, later ones go into the same conversation.
  await page.fill('.study-chat .composer textarea', 'Summarize my sources')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.study-chat >> text=Echo: Summarize my sources')
  await page.goto(`${base}/#/p/${project.id}`)
  await page.fill('.study-chat .composer textarea', 'And now the intro')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.study-chat >> text=Echo: And now the intro')
  assert.equal((await api('GET', `/projects/${project.id}/threads`)).body.length, 1)
  assert.equal(await page.locator('.study-chat .modes').count(), 0, 'no browser or changes in the chat')

  // A citation in an answer opens its PDF at the cited page, counted from the article's first page.
  await page.fill('.study-chat .composer textarea', 'Flow [see @miara2022, p. 11; @nobody2000]')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.study-chat .md:has-text("Echo: Flow see Miara & Ruhl 2022, p. 11; @nobody2000")')
  assert.ok(await page.locator('.study-chat .cite-chip.missing:has-text("@nobody2000")').isDisabled(), 'a key without an entry leads nowhere')
  await page.click('.study-chat .cite-chip:has-text("Miara & Ruhl 2022, p. 11")')
  await page.waitForSelector('.study-doc h1:has-text("sources/miara2022.pdf")')
  if (await page.evaluate(() => navigator.pdfViewerEnabled)) await page.waitForSelector('.study-doc iframe.pdf-frame[src$="#page=2"]')
  await page.click('.study-doc-bar button:has-text("Overview")')

  // Picked sources narrow the next questions to them, by their text copy.
  await page.check('.study-source-row:has-text("Heat pumps in old buildings") .study-pick')
  await page.waitForSelector('.study-focus:has-text("Answers only from 1 source")')
  await page.waitForSelector('.study-chat .composer .chip-ctx:has-text("Miara & Ruhl 2022")')
  await page.fill('.study-chat .composer textarea', 'What about flow?')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.study-chat .md:has-text("sources/text/miara2022.txt")')
  await page.waitForSelector('.study-chat .plain:has-text("What about flow?") .focus-note:has-text("Answered only from 1 source")')
  const sent = (await api('GET', `/projects/${project.id}/threads/${(await api('GET', `/projects/${project.id}/threads`)).body[0].id}`)).body.messages.filter((m) => m.kind === 'user').pop()
  assert.equal(sent.text, 'What about flow?\n\n[Answer only from these sources]\n- [@miara2022] sources/text/miara2022.txt')
  await page.click('.study-chat .composer .chip-ctx button')
  await page.waitForSelector('.study-focus', { state: 'detached' })
  assert.ok(!(await page.isChecked('.study-source-row:has-text("Heat pumps in old buildings") .study-pick')))

  // On a phone the three columns are tabs.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.click('.study-tabs button:has-text("Sources")')
  await page.waitForSelector('.study-sources:visible')
  assert.ok(!(await page.isVisible('.study-chat')))
  await page.setViewportSize({ width: 1400, height: 900 })
  await api('DELETE', `/projects/${project.id}`)
})

test('Today shows the Kontor’s deadlines and inbox, and ticks tasks in tasks.md', async () => {
  const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
  const dir = path.join(TMP, 'kontor')
  fs.mkdirSync(path.join(dir, 'inbox'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'inbox/scan.pdf'), 'scan')
  const tasks = `# Tasks\n\n- [ ] ${day(-1)} Pay the car tax\n- [ ] ${day(5)} Send papers to the accountant\n- [ ] ${day(60)} Renew the passport\n- [ ] Check the heating bill\n- [x] ${day(-3)} Report the meter\n`
  fs.writeFileSync(path.join(dir, 'tasks.md'), tasks)
  const project = (await api('POST', '/projects', { path: dir })).body
  await api('PATCH', `/projects/${project.id}`, { type: 'kontor' })
  await page.goto(`${base}/#/p/${project.id}/today`)
  await page.waitForSelector('.subtab.active:has-text("Today")')
  assert.equal(await page.locator('.subtab:has-text("Export")').count(), 0)
  await page.waitForSelector('.ws-task:has-text("Pay the car tax") .ws-date.late')
  await page.waitForSelector('.ws-task:has-text("Send papers") .ws-date.soon')
  assert.deepEqual(await page.locator('.ws-card:has-text("Open tasks") .ws-task-text').allTextContents(), ['Renew the passport', 'Check the heating bill'])
  assert.equal(await page.locator('.ws-task:has-text("Report the meter")').count(), 0)
  await page.waitForSelector('.ws-file:has-text("scan.pdf") .chip.new')
  // Ticking writes the line, unticking writes it back.
  await page.click('.ws-task:has-text("Send papers") input')
  await until(() => fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8').includes(`- [x] ${day(5)} Send papers`))
  await page.waitForSelector('.ws-task.done:has-text("Send papers")')
  await page.click('.ws-task:has-text("Send papers") input')
  await until(() => fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8') === tasks)
  await page.fill('.ws-add input', 'Call the landlord')
  await page.keyboard.press('Enter')
  await page.waitForSelector('.ws-task:has-text("Call the landlord")')
  assert.ok(fs.readFileSync(path.join(dir, 'tasks.md'), 'utf8').endsWith('- [ ] Call the landlord\n'))
  await api('DELETE', `/projects/${project.id}`)
})

test('appearance: theme, density and what a conversation shows stay on the device', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  await api('POST', `/projects/${project.id}/threads`, { text: 'Show the label' })
  await page.goto(`${base}/#/p/${project.id}`)
  await page.waitForSelector('.card .label-pill')
  await page.click('button[title="Appearance"]')
  await page.click('.appearance >> text=Light')
  await page.waitForSelector('html[data-theme="light"]')
  await page.click('.appearance >> text=Choose what to show')
  await page.uncheck('.appearance label:has-text("Label") input')
  await page.waitForSelector('.card .label-pill', { state: 'detached' })
  await page.click('.appearance .density >> nth=0 >> text=Compact')
  await page.waitForSelector('.card.compact')
  await page.reload()
  await page.waitForSelector('.card.compact')
  assert.equal(await page.getAttribute('html', 'data-theme'), 'light')
  // Back to the defaults.
  await page.evaluate(() => ['savor-prefs', 'savor-theme'].forEach((k) => localStorage.removeItem(k)))
  await page.reload()
  await page.waitForSelector('.card .label-pill')
})

test('feedback opens the issue form on GitHub with the text and the version', async () => {
  await page.context().route('https://github.com/**', (route) => route.fulfill({ body: 'ok' }))
  await page.click('button[title="Send feedback"]')
  await page.fill('.feedback-dialog textarea', 'Pins should be sortable')
  const [issue] = await Promise.all([page.context().waitForEvent('page'), page.click('text=Continue on GitHub')])
  await issue.waitForURL(/github\.com/)
  const url = new URL(issue.url())
  assert.equal(url.origin + url.pathname, 'https://github.com/robinchoice/savor/issues/new')
  assert.equal(url.searchParams.get('title'), 'Pins should be sortable')
  assert.match(url.searchParams.get('body'), /^Pins should be sortable\n\n---\nSavor \d+\.\d+\.\d+ · \w+ \w+$/)
  await issue.close()
  await page.click('.feedback-dialog >> text=Done')
  await page.waitForSelector('.feedback-dialog', { state: 'detached' })
})

test('the bug button sends a bug report with a marked screenshot, once it is switched on', async () => {
  assert.equal(await page.locator('.bug-button').count(), 0)
  await page.click('.account')
  await page.click('.account-dialog .setting:has-text("Bug button") .switch')
  await page.click('.account-dialog >> text=Done')
  await page.click('.bug-button')
  // The screenshot leaves out the bug button itself.
  const shot = await page.waitForSelector('.feedback-dialog .bug-shot')
  assert.match(await shot.getAttribute('src'), /^data:image\/jpeg;base64,/)
  await page.click('text=Mark the spot')
  const box = await page.locator('.bug-mark-canvas img').boundingBox()
  await page.mouse.move(box.x + 20, box.y + 20)
  await page.mouse.down()
  await page.mouse.move(box.x + 120, box.y + 80)
  await page.mouse.up()
  await page.click('.bug-mark-bar >> text=Done')
  await page.waitForSelector('.bug-mark', { state: 'detached' })
  const marked = await shot.getAttribute('src')
  await page.fill('.feedback-dialog textarea', 'The pin icon overlaps the name')
  await page.click('text=Send report')
  await page.waitForSelector('.feedback-dialog >> text=Thanks, your report was sent.')
  const [report] = reports
  assert.equal(report.text, 'The pin icon overlaps the name')
  assert.equal(report.screenshot, marked)
  const context = Object.fromEntries(report.context)
  assert.deepEqual(Object.keys(context), ['Page', 'Version', 'Device', 'Window', 'Language', 'Failed calls', 'Agents', 'Default agent', 'Relay', 'Changed settings', 'Report ID'])
  assert.match(context.Version, /^Savor \d+\.\d+\.\d+ · \w+ \w+$/)
  assert.match(context.Agents, /Claude Code/)
  assert.equal(context.Relay, 'off')
  // The ID shown after sending is the one in the report and in the daemon's log.
  assert.match(context['Report ID'], /^BUG-\d{8}T\d{6}Z-[0-9a-f]{6}$/)
  assert.equal(await page.textContent('.feedback-dialog .bug-id'), context['Report ID'])
  await page.click('.feedback-dialog >> text=Done')
  await page.click('.account')
  await page.click('.account-dialog .setting:has-text("Bug button") .switch')
  await page.click('.account-dialog >> text=Done')
  await page.waitForSelector('.bug-button', { state: 'detached' })
})

test('the account dialog shows this computer, its devices and agents', async () => {
  const me = (await api('GET', '/me')).body
  assert.equal(me.host, os.hostname())
  await page.click('.account')
  await page.waitForSelector(`.account-dialog >> text=Savor ${me.version}`)
  await page.fill('.settings-nav input', 'QR code')
  await page.click('.settings-nav button:has-text("Devices & remote access")')
  await page.getByText('Direct', { exact: true }).click()
  assert.equal(await page.locator('.pair-device button.primary').count(), 0)
  await page.fill('.pair-device input', 'https://desk.example')
  await page.click('.pair-device button:has-text("Save")')
  await page.click('.account-dialog button:has-text("Show QR code")')
  await page.waitForSelector('.account-dialog .qr svg')
  await page.click('.settings-nav button:has-text("Agents")')
  await page.waitForSelector('.account-dialog .setting:has-text("Claude Code") >> text=Signed in')
  await page.click('.settings-nav button:has-text("Community")')
  // The feedback button can leave the toolbar.
  await page.uncheck('.account-dialog label:has-text("Show feedback in toolbar") input')
  await page.waitForSelector('button[title="Send feedback"]', { state: 'detached' })
  await page.check('.account-dialog label:has-text("Show feedback in toolbar") input')
  await page.click('.account-dialog >> text=Done')
  await page.waitForSelector('button[title="Send feedback"]')
})

test('browser mode gives the page the stage and draws it in the size of that space', async (t) => {
  const site = http.createServer((_, res) => res.setHeader('content-type', 'text/html').end('<h1>Brotzeit</h1>')).listen(0)
  t.after(() => site.close())
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'build a page' })).body
  const threadBase = `/projects/${project.id}/threads/${thread.id}`
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: build a page')
  // Without a preview the conversation is a chat with the list beside it.
  assert.deepEqual([await page.isVisible('.conv-list'), await page.isVisible('.stage')], [true, false])

  // The first preview opens the browser: the list makes room, and the page is as large as the stage.
  assert.equal((await api('POST', `${threadBase}/browser/open`, { url: `http://127.0.0.1:${site.address().port}/` })).status, 200)
  await page.waitForSelector('.stage .screen')
  assert.equal(await page.isVisible('.conv-list'), false)
  const sizes = () => page.evaluate(() => {
    const img = document.querySelector('.screen'), wrap = document.querySelector('.screen-wrap')
    return { frame: [img.naturalWidth, img.naturalHeight], space: [wrap.clientWidth, wrap.clientHeight], shown: [img.width, img.height] }
  })
  const told = async () => assert.fail('timed out: ' + JSON.stringify([await sizes(), await page.locator('.preview .error-text').allTextContents()]))
  await until(async () => {
    const { frame, space } = await sizes()
    return frame[0] === space[0] && frame[1] === space[1]
  }).catch(told)
  // The phone layout is drawn one to one, the desktop layout scaled down to the space.
  await page.click('.devices >> text=390')
  await until(async () => (await sizes()).frame[0] === 390).catch(told)
  await page.click('.devices >> text=1280')
  await until(async () => (await sizes()).frame[0] === 1280).catch(told)
  const desktop = await sizes()
  assert.equal(desktop.shown[0], desktop.space[0])
  await page.click('.devices >> text=Fit')

  // With the chat hidden, a small composer stays over the page and shows what the agent answers.
  await page.click('[title="Hide chat"]')
  await page.waitForSelector('.float .composer')
  assert.equal(await page.isVisible('.thread-head'), false)
  await send('make it warmer')
  await page.click('.bubble:has-text("Echo: make it warmer")')
  await page.waitForSelector('.messages >> text=Echo: make it warmer')

  // Back in the chat, a card under the answer leads to the preview. The choice stays with the conversation.
  await page.click('.modes [title="Chat"]')
  await page.waitForSelector('.conv-list')
  await page.waitForSelector('.preview-card')
  await page.reload()
  await page.waitForSelector('.thread-head')
  assert.equal(await page.isVisible('.stage'), false)
  await page.click('.preview-card')
  await page.waitForSelector('.stage .screen')

  // On a phone the page takes the whole view, and finding in the conversation leads back to the chat.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForSelector('.float .composer')
  assert.equal(await page.isVisible('.messages'), false)
  await page.keyboard.press('Control+f')
  await page.waitForSelector('.find-bar input')
  await page.setViewportSize({ width: 1400, height: 900 })
})

test('panels resize and dock elsewhere, free windows move, and the settings reset the layout', async () => {
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'arrange the panels' })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: arrange the panels')
  await page.click('.subbar [title="Terminal"]')
  await page.waitForSelector('.dock-leaf[data-panel="terminal"] .terminal-panel')
  const box = (id) => page.locator(`.dock-leaf[data-panel="${id}"]`).boundingBox()
  const dragTo = async (from, x, y) => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(x, y, { steps: 4 })
    await page.mouse.up()
  }

  // The border between list and chat moves, and the width stays after a reload.
  const list = await box('list')
  await dragTo({ x: list.x + list.width, y: list.y + 200 }, list.x + list.width + 100, list.y + 200)
  assert.equal(Math.round((await box('list')).width), Math.round(list.width + 100))
  await page.evaluate(() => localStorage.setItem('savor-prefs', JSON.stringify({ ...JSON.parse(localStorage.getItem('savor-prefs')), shortcuts: { arrange: 'L' } })))
  await page.reload()
  await page.waitForSelector('.dock-leaf[data-panel="terminal"] .terminal-panel')
  assert.equal(Math.round((await box('list')).width), Math.round(list.width + 100))

  // Arranging, here by its key: the terminal dropped on the right edge of the chat docks beside it.
  await page.keyboard.press('Alt+l')
  await page.waitForSelector('.arrange-bar')
  const terminal = await box('terminal')
  const chat = await box('main')
  await dragTo({ x: terminal.x + terminal.width / 2, y: terminal.y + terminal.height / 2 }, chat.x + chat.width - 20, chat.y + chat.height / 2)
  await page.click('.arrange-bar >> text=Done')
  const [docked, beside] = [await box('terminal'), await box('main')]
  assert.ok(docked.x > beside.x && docked.y === beside.y && docked.height === beside.height, JSON.stringify([docked, beside]))
  await page.waitForSelector('.dock-leaf[data-panel="terminal"] .terminal-screen')

  // Free windows move by their head.
  await page.click('.account')
  await page.click('.account-dialog .setting:has-text("Free windows") .switch')
  await page.click('.account-dialog >> text=Done')
  await page.waitForSelector('.dock-leaf.window .window-head')
  assert.equal(await page.isVisible('[title="Arrange panels"]'), false)
  const window = await box('terminal')
  await dragTo({ x: window.x + 40, y: window.y + 10 }, window.x - 160, window.y + 10)
  assert.ok((await box('terminal')).x < window.x - 100)

  // One click in the settings puts everything back.
  await page.click('.account')
  await page.click('.account-dialog .setting:has-text("Free windows") .switch')
  await page.click('.account-dialog .setting:has-text("Layout") >> text=Reset')
  await page.click('.account-dialog >> text=Done')
  assert.equal(Math.round((await box('list')).width), Math.round(list.width))
  const [below, main] = [await box('terminal'), await box('main')]
  assert.ok(below.y > main.y + main.height && below.width > main.width, JSON.stringify([below, main]))
  await page.click('.subbar [title="Terminal"]')
})

test('the preview takes the mouse, shortcuts and the clipboard', async (t) => {
  let typed = null
  const site = http.createServer((req, res) => {
    if (req.url.startsWith('/v?')) typed = decodeURIComponent(req.url.slice(3))
    res.setHeader('content-type', 'text/html').end(`<input style="position:fixed;left:0;top:0;width:300px;height:40px" oninput="fetch('/v?' + encodeURIComponent(this.value))">
      <p style="position:fixed;left:0;top:100px;margin:0;font:40px monospace">Brotzeit Weißwurst</p>`)
  }).listen(0)
  t.after(() => site.close())
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'build a form' })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: build a form')
  await api('POST', `/projects/${project.id}/threads/${thread.id}/browser/open`, { url: `http://127.0.0.1:${site.address().port}/` })
  await page.waitForSelector('.stage .screen')
  // Points in the page, where they are drawn in the UI.
  const at = (x, y) => page.evaluate(([x, y]) => {
    const img = document.querySelector('.screen'), r = img.getBoundingClientRect()
    return { x: r.left + (x * r.width) / img.naturalWidth, y: r.top + (y * r.height) / img.naturalHeight }
  }, [x, y])
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText())

  let p = await at(100, 20)
  await page.mouse.click(p.x, p.y)
  await page.evaluate(() => navigator.clipboard.writeText('Leberkäs'))
  await page.keyboard.press('Control+v')
  await until(() => typed === 'Leberkäs')
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+x')
  await until(() => typed === '')
  assert.equal(await clipboard(), 'Leberkäs')

  // A double click selects a word, a drag selects across words (from behind, a press in the selection would drag it).
  p = await at(60, 120)
  await page.mouse.dblclick(p.x, p.y)
  await page.keyboard.press('Control+c')
  await until(async () => (await clipboard()) === 'Brotzeit')
  const end = await at(400, 120)
  await page.mouse.move(end.x, end.y)
  await page.mouse.down()
  await page.mouse.move(p.x - 55, p.y, { steps: 5 })
  await page.mouse.up()
  await page.keyboard.press('Control+c')
  await until(async () => (await clipboard()).startsWith('Brotzeit Wei'))
})

test('the preview bounds frame requests and forwards touch taps and swipes', async (t) => {
  let clicked = false, scrolled = 0, active = 0, maximum = 0, frames = 0, fail = false
  const site = http.createServer((req, res) => {
    if (req.url === '/clicked') clicked = true
    if (req.url.startsWith('/scrolled?')) scrolled = Number(req.url.split('?')[1])
    res.setHeader('content-type', 'text/html').end(`<body style="height:4000px"><button style="position:fixed;left:0;top:0;width:200px;height:100px" onclick="fetch('/clicked')">Tap</button><script>onscroll = () => fetch('/scrolled?' + scrollY)</script>`)
  }).listen(0)
  t.after(() => site.close())
  const project = (await api('GET', '/projects')).body.find((p) => p.path === PROJECT)
  const thread = (await api('POST', `/projects/${project.id}/threads`, { text: 'touch preview' })).body
  await page.goto(`${base}/#/p/${project.id}/t/${thread.id}`)
  await page.waitForSelector('text=Echo: touch preview')
  const pattern = '**/browser/snapshot?*'
  await page.route(pattern, async (route) => {
    active++
    frames++
    maximum = Math.max(maximum, active)
    await new Promise((resolve) => setTimeout(resolve, 250))
    if (fail) await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Preview offline"}' })
    else await route.continue()
    active--
  })
  t.after(() => page.unrouteAll({ behavior: 'wait' }))
  await api('POST', `/projects/${project.id}/threads/${thread.id}/browser/open`, { url: `http://127.0.0.1:${site.address().port}/` })
  await page.waitForSelector('.stage .screen')
  await page.waitForFunction(() => document.querySelector('.screen')?.naturalWidth > 0)
  const gesture = (moves) => page.locator('.screen').evaluate((img, moves) => {
    const r = img.getBoundingClientRect()
    const touch = (x, y) => new Touch({ identifier: 1, target: img, clientX: r.left + x, clientY: r.top + y })
    const event = (type, p) => img.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [p], changedTouches: [p] }))
    event('touchstart', touch(...moves[0]))
    for (const p of moves.slice(1)) event('touchmove', touch(...p))
    event('touchend', touch(...moves.at(-1)))
  }, moves)
  await gesture([[50, 30]])
  await until(() => clicked)
  await gesture([[100, 300], [100, 250], [100, 150]])
  await until(() => scrolled > 100)
  await until(() => frames >= 4)
  assert.equal(maximum, 1, 'a slow connection has at most one frame request in flight')
  let revision = ''
  await until(async () => {
    const shot = (await api('GET', `/projects/${project.id}/threads/${thread.id}/browser/snapshot?after=${revision}`)).body
    revision = shot.revision
    return shot.frame === null
  })
  fail = true
  await page.waitForSelector('.preview .error-text:has-text("Preview offline")')
  const attempts = frames
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(frames, attempts, 'failed requests wait instead of flooding the relay')
})
