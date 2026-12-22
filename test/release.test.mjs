import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('regression: German download links count as generated files without bypassing CI', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-release-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', '.')
  git('commit', '-q', '--allow-empty', '-m', 'tested')
  git('tag', 'v1.0.0')
  const headSha = git('rev-parse', 'HEAD')

  fs.mkdirSync(path.join(cwd, 'scripts'))
  fs.copyFileSync('scripts/release.sh', path.join(cwd, 'scripts/release.sh'))
  fs.writeFileSync(path.join(cwd, 'gh'), '#!/bin/sh\necho "$RUNS"\n', { mode: 0o755 })
  const check = conclusion => {
    const runs = conclusion ? [{ headSha, status: 'completed', conclusion }] : []
    const env = { ...process.env, PATH: `${cwd}:${process.env.PATH}`, RUNS: JSON.stringify(runs) }
    return execFileSync('bash', ['scripts/release.sh', '--check'], { cwd, env, encoding: 'utf8' })
  }
  const commit = (...files) => {
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true })
      fs.writeFileSync(path.join(cwd, file), 'generated')
    }
    git('add', '--', ...files)
    git('commit', '-q', '-m', 'update', '--', ...files)
  }

  commit('docs/screenshots/mobile.png', 'site/img/mobile.webp', 'site/index.html', 'site/de/index.html')
  assert.match(check('success'), /^ci: +success$/m)
  assert.match(check('failure'), /^ci: +failure$/m)
  assert.match(check(), /^ci: +none$/m)

  commit('site/de/other.html')
  assert.match(check('success'), /^ci: +untested commits after /m)
})
