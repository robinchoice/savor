import { useEffect, useRef, useState } from 'preact/hooks'
import { api, Unauthorized } from './api'
import { t, tx } from './i18n'

type Picker = { showDirectoryPicker?: (options: { mode: string }) => Promise<FileSystemDirectoryHandle> }
const pick = (window as Picker).showDirectoryPicker
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function jpeg(frame: string) {
  const img = new Image()
  img.src = 'data:image/' + (frame.startsWith('iVBOR') ? 'png' : 'jpeg') + ';base64,' + frame
  await img.decode()
  const canvas = document.createElement('canvas')
  canvas.width = Math.min(540, img.width)
  canvas.height = Math.round(img.height * canvas.width / img.width)
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.72).split(',')[1]
}

async function bridge(dir: FileSystemDirectoryHandle, path: string, stopped: () => boolean) {
  const host = crypto.randomUUID()
  const read = async (name: string) => JSON.parse(await (await (await dir.getFileHandle(name)).getFile()).text())
  const info = await read('savor-preview.json')
  if (!path.endsWith('/' + info.target) || !Array.isArray(info.files)) throw new Error(t('Choose the matching preview folder.'))
  const command = await dir.getFileHandle('command.json', { create: true })
  let revision = -1
  let seq = 0
  let written = 0
  let retries = 0
  while (!stopped()) {
    const state = await read('screen.json').catch(e => {
      if (e.name === 'NotReadableError') return read('screen.json')
      throw e
    })
    if ((state.host && state.host !== host) || Date.now() - state.time > (state.status === 'stopping' ? 45000 : 12000)) throw new Error(t('Restart the preview helper.'))
    if (state.seq === seq) {
      const { frame, ...status } = state
      let next
      try {
        next = await api('POST', path + '/host', {
          ...status, host, files: info.files, frame: revision === state.revision || !frame ? undefined : await jpeg(frame),
        })
        retries = 0
      } catch (e) {
        if (e instanceof Unauthorized || ++retries > 3) throw e
        await delay(500 * retries)
        continue
      }
      if (stopped()) break
      revision = state.revision
      if (next.run !== state.run || next.inputs?.length || Date.now() - written > 2000) {
        const writer = await command.createWritable()
        await writer.write(JSON.stringify({ host, seq: ++seq, ...next }))
        await writer.close()
        written = Date.now()
      }
    }
    await delay(state.run ? 45 : 400)
  }
}

interface Screen { run?: string; revision?: number; frame?: string; status: string }
export function MobilePreview({ path, bar, floating }: { path: string; bar: preact.ComponentChildren; floating: boolean }) {
  const [screen, setScreen] = useState<Screen>({ status: 'connecting' })
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [dir, setDir] = useState<FileSystemDirectoryHandle>()
  const start = useRef<{ x: number; y: number; time: number }>()
  useEffect(() => {
    let stopped = false
    if (dir) bridge(dir, path, () => stopped).catch(e => {
      if (!stopped) {
        setError(tx(e.message))
        setDir(undefined)
      }
    })
    return () => { stopped = true }
  }, [dir])
  useEffect(() => {
    let stopped = false
    async function watch() {
      let after = -1
      while (!stopped) {
        if (!document.hidden) {
          try {
            const next = await api<Screen>('GET', path + '?after=' + after)
            if (stopped) return
            const cached = next.status === 'live' && next.revision === after
            setScreen(prev => ({ ...next, frame: next.frame ?? (cached && next.run === prev.run ? prev.frame : undefined) }))
            after = next.revision ?? -1
          } catch (e) {
            setScreen({ status: 'offline' })
            setError(tx((e as Error).message))
            after = -1
          }
        }
        await delay(document.hidden || after < 0 ? 900 : 65)
      }
    }
    watch()
    return () => { stopped = true }
  }, [])
  const send = async (type: string, input?: unknown) => {
    if (type === 'input' && input && typeof input === 'object' && 'text' in input && /[^\x20-\x7e]/.test(String(input.text))) {
      setError(t('Use plain ASCII text or the keyboard in the preview.'))
      return
    }
    setError('')
    try {
      await api('POST', path, { type, run: screen.run, input })
      if (type !== 'input') setScreen({ status: type === 'stop' ? 'stopping' : 'building' })
      else if (typeof input === 'object' && input && 'text' in input) setText('')
    } catch (e) {
      setError(tx((e as Error).message))
    }
  }
  const point = (e: PointerEvent, img: HTMLImageElement) => {
    const r = img.getBoundingClientRect()
    const clamp = (n: number) => Math.min(1, Math.max(0, n))
    return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) }
  }
  const labels: Record<string, string> = {
    offline: t('No preview host. Run the helper on the test computer and connect its folder here.'),
    missing: path.endsWith('ios') ? t('Check Xcode, iOS 18 Simulator and idb on the Mac.') : t('Check the Android SDK, emulator image and ADB on the test computer.'),
    failed: t('Preview failed. Check the build and runtime on the test computer.'),
    building: t('Building and starting…'), stopping: t('Stopping…'), idle: t('Ready to build.'),
  }
  return <div class="preview" style={{ paddingBottom: floating ? '104px' : 0 }}>
    <div class="preview-bar">
      {bar}
      {screen.run !== undefined && screen.status !== 'stopping' && <>
        <button class="primary small" disabled={screen.status === 'building'} onClick={() => send('build')}>{screen.run ? t('Rebuild') : t('Build & run')}</button>
        {screen.run && <button class="ghost" onClick={() => send('stop')}>{t('Stop')}</button>}
      </>}
    </div>
    {dir && <small class="muted center">{t('Test computer connected. Keep this tab open.')}</small>}
    {error && <div class="error-text pad">{error}</div>}
    <div class="screen-wrap native-screen">
      {screen.frame ? <img class="screen" alt={t('App preview')} src={'data:image/jpeg;base64,' + screen.frame} draggable={false}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0) return
          e.currentTarget.setPointerCapture(e.pointerId)
          start.current = { ...point(e, e.currentTarget), time: Date.now() }
        }}
        onPointerCancel={() => { start.current = undefined }}
        onPointerUp={e => {
          if (!start.current || !e.isPrimary) return
          const { x, y, time } = start.current
          start.current = undefined
          const end = point(e, e.currentTarget)
          send('input', { x, y, endX: end.x, endY: end.y, ms: Math.min(1500, Date.now() - time) })
        }} /> :
        <div class="muted center pad">
          <p>{labels[screen.status] ?? t('Connecting…')}</p>
          {pick && !dir && screen.status === 'offline' && <button class="ghost" onClick={async () => {
            try {
              setDir(await pick.call(window, { mode: 'readwrite' }))
              setError('')
            } catch (e) {
              if ((e as Error).name !== 'AbortError') setError((e as Error).message)
            }
          }}>{t('Connect folder on test computer')}</button>}
        </div>}
    </div>
    {screen.frame && <form class="preview-bar" onSubmit={e => { e.preventDefault(); if (text) send('input', { text }) }}>
      <input placeholder={t('Type in the app')} maxLength={160} value={text} onInput={e => setText(e.currentTarget.value)} />
      <button class="ghost" disabled={!text}>{t('Send')}</button>
    </form>}
  </div>
}
