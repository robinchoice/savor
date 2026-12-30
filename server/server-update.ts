import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import { BIN, VERSION } from './config.js'

const exec = promisify(execFile)
const release = async (...args: string[]) => {
  try {
    const { stdout } = await exec(BIN.gh, ['release', ...args, '--repo', 'github.com/robinchoice/savor'], {
      timeout: 300_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    })
    return stdout
  } catch {
    throw new Error('Could not fetch or verify the server release. Check GitHub CLI and release attestations on the server.')
  }
}

export async function latestServerVersion() {
  const info = JSON.parse(await release('view', '--json', 'tagName,isDraft,isPrerelease,isImmutable'))
  if (!/^v\d+\.\d+\.\d+$/.test(info.tagName) || info.isDraft !== false || info.isPrerelease !== false)
    throw new Error('Expected a stable Savor release.')
  const version = info.tagName.slice(1)
  if (version.localeCompare(VERSION, 'en', { numeric: true }) <= 0) return null
  if (!info.isImmutable) throw new Error('The server release is mutable. Installation blocked.')
  return version
}

// Stage on the same filesystem. The running image remains in place until the final rename.
// The previous image stays next to it for recovery from the server console even if startup fails.
export async function installServerUpdate(file: string, version: string, check: () => void) {
  if (!version || version !== await latestServerVersion()) throw new Error('The release changed. Check again.')
  const dir = fs.mkdtempSync(path.join(path.dirname(file), '.savor-update-'))
  try {
    const asset = `Savor-${version}.AppImage`
    const image = path.join(dir, asset)
    await release('download', 'v' + version, '--pattern', asset, '--dir', dir)
    await release('verify-asset', 'v' + version, image)
    fs.chmodSync(image, 0o755)
    check()
    const previous = path.join(dir, 'previous')
    fs.linkSync(file, previous)
    fs.renameSync(previous, file + '.previous')
    fs.renameSync(image, file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
