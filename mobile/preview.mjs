import { spawn, execFile } from 'node:child_process'
import { randomUUID, randomInt } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const [target, builder, app, ...files] = process.argv.slice(2)
if (!['android', 'ios'].includes(target) || !builder || !/^[a-zA-Z][\w.]+$/.test(app) ||
    !files.every(file => /^[\w./-]+\.(java|kt|swift|m|h|xml)$/.test(file) && file.split('/').every(part => part && !part.startsWith('.')))) {
  throw new Error('Usage: node mobile/preview.mjs android|ios LOCAL_BUILDER APP_ID [SOURCE ...]')
}
const build = fs.realpathSync(builder)
const dir = fs.mkdtempSync(path.join(os.homedir(), 'SavorPreview-'))
const state = { run: '', host: '', seq: 0, status: 'idle', revision: 0 }
const publish = () => {
  fs.writeFileSync(path.join(dir, 'next'), JSON.stringify({ ...state, time: Date.now() }))
  fs.renameSync(path.join(dir, 'next'), path.join(dir, 'screen.json'))
}
fs.writeFileSync(path.join(dir, 'savor-preview.json'), JSON.stringify({ target, files }))
publish()
console.log('Connect this folder in the paired browser:', dir)

const exec = promisify(execFile)
const run = async (bin, args, options) => {
  const result = exec(bin, args.map(String), { timeout: 15000, maxBuffer: 8 << 20, ...options })
  result.child.stdin?.end()
  return (await result).stdout
}
function child(bin, args, cwd, env) {
  const proc = spawn(bin, args, { cwd, env, detached: true, stdio: 'ignore' })
  proc.done = new Promise(resolve => {
    proc.once('error', () => resolve(false))
    proc.once('exit', code => resolve(code === 0))
  })
  return proc
}
async function terminate(proc) {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode) return
  const kill = signal => {
    try { process.kill(-proc.pid, signal) } catch (e) { if (e.code !== 'ESRCH') throw e }
  }
  kill('SIGTERM')
  const timer = setTimeout(() => kill('SIGKILL'), 4000)
  await proc.done
  clearTimeout(timer)
}

async function android(cwd, signal, cleanup, ready) {
  const sdk = process.env.ANDROID_HOME || path.join(os.homedir(), 'Android/Sdk')
  const name = 'Savor_' + randomUUID()
  const env = { ...process.env, ANDROID_AVD_HOME: cwd }
  const port = 5554 + 2 * randomInt(64)
  const adb = (...args) => run(path.join(sdk, 'platform-tools/adb'), ['-s', 'emulator-' + port, ...args], {
    signal, encoding: 'buffer', timeout: args[0] === 'install' ? 120000 : 15000,
  })
  const image = process.env.SAVOR_ANDROID_IMAGE || 'system-images;android-35;google_apis;x86_64'
  await run(path.join(sdk, 'cmdline-tools/latest/bin/avdmanager'), ['create', 'avd', '-n', name, '-k', image, '-d', 'pixel_2'], { env, signal, timeout: 60000 })
  const proc = child(path.join(sdk, 'emulator/emulator'), ['-avd', name, '-port', String(port), '-no-window', '-gpu', 'swiftshader_indirect', '-no-snapshot', '-no-audio'], cwd, env)
  cleanup.push(() => terminate(proc))
  const verify = async () => {
    if (proc.exitCode !== null || proc.signalCode || String(await adb('emu', 'avd', 'name')).split(/\r?\n/)[0] !== name) throw new Error('Emulator unavailable')
  }
  for (let i = 0; ; i++) {
    if (i === 180) throw new Error('Emulator boot timed out')
    await sleep(1000, null, { signal })
    if (!proc.pid || proc.exitCode !== null || proc.signalCode) throw new Error('Emulator stopped')
    if (!await adb('get-state').then(b => String(b).trim() === 'device', () => false)) continue
    await verify()
    if (String(await adb('shell', 'getprop', 'sys.boot_completed')).trim() === '1') break
  }
  await verify()
  await adb('shell', 'wm', 'size', '540x960')
  await adb('shell', 'wm', 'density', '220')
  ready()
  if (!String(await adb('install', path.join(cwd, 'Preview.apk'))).includes('Success')) throw new Error('Install failed')
  await adb('shell', 'monkey', '-p', app, '-c', 'android.intent.category.LAUNCHER', '1')
  return {
    width: 540, height: 960,
    async capture() {
      await verify()
      return adb('exec-out', 'screencap', '-p')
    },
    async input(kind, args) {
      await verify()
      if (kind === 'text') {
        if (!/^[\x20-\x7e]+$/.test(args[0])) throw new Error('Unsupported text')
        args = ["'" + args[0].replaceAll("'", "'\\''").replaceAll(' ', '%s') + "'"]
      }
      await adb('shell', 'input', kind, ...args)
    },
  }
}

async function ios(cwd, signal, cleanup, ready) {
  const sim = (...args) => run('xcrun', ['simctl', ...args], { signal, timeout: 120000 })
  const { runtimes } = JSON.parse(await sim('list', 'runtimes', '-j'))
  const runtime = runtimes.find(r => r.isAvailable && r.identifier.includes('.iOS-18-'))
  if (!runtime) throw new Error('Missing iOS 18 runtime')
  const id = (await run('xcrun', ['simctl', 'create', 'Savor-' + randomUUID(), 'com.apple.CoreSimulator.SimDeviceType.iPhone-15', runtime.identifier], { timeout: 120000 })).trim()
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Missing simulator')
  cleanup.push(async () => {
    await run('xcrun', ['simctl', 'shutdown', id]).catch(() => {})
    await run('xcrun', ['simctl', 'delete', id])
  })
  await sim('bootstatus', id, '-b')
  const socket = path.join(cwd, 'idb.sock')
  const proc = child('idb_companion', ['--udid', id, '--grpc-domain-sock', socket], cwd)
  cleanup.push(() => terminate(proc))
  for (let i = 0; i < 100 && !fs.existsSync(socket); i++) await sleep(100, null, { signal })
  await run('idb', ['--companion', socket, 'describe'], { signal })
  ready()
  await sim('install', id, path.join(cwd, 'Preview.app'))
  await sim('launch', id, app)
  return {
    width: 393, height: 852,
    capture: () => run('xcrun', ['simctl', 'io', id, 'screenshot', '--type=jpeg', '-'], { signal, encoding: 'buffer' }),
    input: (kind, args) => run('idb', ['--companion', socket, 'ui', kind, ...(kind === 'text' ? ['--', ...args] :
      kind === 'swipe' ? [...args.slice(0, 4), '--duration', args[4] / 1000] : args)], { signal }),
  }
}

async function input(device, event) {
  if (typeof event.text === 'string' && event.text.length <= 160) return device.input('text', [event.text])
  const pixel = (n, size) => {
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error('Invalid point')
    return Math.round(n * (size - 1))
  }
  const x = pixel(event.x, device.width), y = pixel(event.y, device.height)
  const endX = pixel(event.endX, device.width), endY = pixel(event.endY, device.height)
  if (Math.hypot(x - endX, y - endY) < 6) return device.input('tap', [x, y])
  if (!Number.isInteger(event.ms)) throw new Error('Invalid duration')
  return device.input('swipe', [x, y, endX, endY, Math.max(80, Math.min(event.ms, 1500))])
}

let active
let inputs = []
async function session(sources, signal) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'savor-'))
  const cleanup = []
  let phase = 'failed'
  try {
    files.forEach((file, i) => {
      const dest = path.join(cwd, file)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, sources[i])
    })
    const proc = child(build, [], cwd)
    const abort = () => terminate(proc)
    signal.addEventListener('abort', abort, { once: true })
    const built = await proc.done
    signal.removeEventListener('abort', abort)
    signal.throwIfAborted()
    if (!built) throw new Error('Build failed')
    phase = 'missing'
    const device = await (target === 'android' ? android : ios)(cwd, signal, cleanup, () => { phase = 'failed' })
    let previous
    while (!signal.aborted) {
      while (inputs.length) await input(device, inputs.shift())
      const frame = await device.capture()
      if (!frame.length || frame.length > 6 << 20) throw new Error('Invalid frame')
      if (!previous?.equals(frame)) {
        previous = frame
        state.frame = frame.toString('base64')
        state.status = 'live'
        state.revision++
        publish()
      }
      await sleep(45, null, { signal })
    }
  } catch {
    if (!signal.aborted) {
      console.error(phase === 'missing' ? 'Check simulator tools and image.' : 'Build, capture or input failed.')
      state.status = phase
      delete state.frame
      publish()
    }
  } finally {
    for (const stop of cleanup.reverse()) {
      try { await stop() } catch {
        console.error('Device cleanup failed. Check the isolated test device.')
        closing = true
      }
    }
    fs.rmSync(cwd, { force: true, recursive: true })
  }
}

async function stop() {
  active?.controller.abort()
  await active?.done
  active = undefined
  inputs = []
  delete state.frame
}

let closing = false
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => { closing = true; active?.controller.abort() })
let last = Date.now()
let heartbeat = last
let commandTime = 0
const file = path.join(dir, 'command.json')
try {
  while (!closing) {
    await sleep(40)
    const now = Date.now()
    if (now - last > (state.host ? 12000 : 300000)) break
    if (now - heartbeat > 3000) {
      publish()
      heartbeat = now
    }
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    if (!stat?.size || stat.mtimeMs === commandTime) continue
    commandTime = stat.mtimeMs
    const cmd = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (cmd.seq !== state.seq + 1 || state.host && state.host !== cmd.host) continue
    last = now
    state.host = cmd.host
    if (state.run !== cmd.run) {
      state.status = 'stopping'
      delete state.frame
      publish()
      await stop()
      last = Date.now()
      if (closing) break
      state.run = cmd.run
      state.status = cmd.run ? 'building' : 'idle'
      if (cmd.run) {
        const controller = new AbortController()
        active = { controller, done: session(cmd.sources, controller.signal) }
      }
    } else if (cmd.inputs && state.status === 'live') inputs.push(...cmd.inputs.slice(0, 16 - inputs.length))
    state.seq = cmd.seq
    publish()
  }
} finally {
  await stop()
  fs.rmSync(dir, { recursive: true, force: true })
}
