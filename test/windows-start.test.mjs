import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('regression: Windows checkout leaves Savor blank when bundled Markdown has CRLF front matter', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-windows-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const files = execFileSync('git', ['ls-files', 'recipes/*.md', 'templates/*.md'], { encoding: 'utf8' }).trim().split('\n')
  execFileSync('git', ['-c', 'core.autocrlf=true', 'checkout-index', '--prefix=' + dir + '/', '--', ...files])
  for (const file of files) assert.match(fs.readFileSync(path.join(dir, file), 'utf8'), /^---\n[\s\S]*?\n---\n/, file)
})
