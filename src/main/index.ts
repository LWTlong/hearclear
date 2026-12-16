import { app, BrowserWindow, dialog, ipcMain, session, WebContentsView } from 'electron'
import type { IpcMainEvent, WebContents } from 'electron'
import { basename, join } from 'node:path'
import { address, isCommand, isMedia, webUrl } from '../shared/policy.mjs'
import type { BrowserState, Command, SubtitleMode, Tab } from '../shared/browser'
import { maxSourceLength } from '../shared/timeline.mjs'
import { translate, translator } from './translator'
import { settingsStore } from './settings'
import { existsSync, readFileSync } from 'node:fs'
import { localFile, chooseFile, forgetFile, localPartition, registerLocalPlayer, type LocalFile } from './local'
import { matchesAudio, observedMedia, type Candidate } from '../shared/media.mjs'
import { allowedMediaOrigin, setMediaTestOrigin } from './media-request.mjs'
import { readWindow, resolveSource } from './audio'
import { recognize, recognizer, transcribe, type SpeechCache } from './speech'
import { validPCM } from '../shared/live.mjs'
import { validSegment, type Segment, validInput, type SpeechBlock, type SpeechInput } from '../shared/speech.mjs'
import { parseSubtitles } from '../shared/subtitle-file.mjs'
import { checked, diagnostic, initialChecks } from '../shared/diagnostics.mjs'
import { open as openHandle, writeFile } from 'node:fs/promises'
import { subtitles as formatCaptions, validExport, type ExportOptions } from '../shared/export.mjs'
import { exportLocal, saveOriginal } from './export'
import { recoverScratch } from './scratch.mjs'

const toolbarHeight = 88
const partition = 'persist:hearclear-web'
const preload = (name: string) => join(__dirname, `../preload/${name}.js`)
const isolation = { sandbox: true, contextIsolation: true, nodeIntegration: false }

type Page = { tab: Tab; raw?: SpeechCache; candidate?: Candidate; imported?: Segment[]; mp4?: string; bytes?: number; view?: WebContentsView; frame?: Electron.WebFrameMain; file?: LocalFile }

function createBrowser() {
  const config = join(app.getAppPath(), '.env.local')
  if (!app.isPackaged && existsSync(config)) process.loadEnvFile(config)
  const paths = join(app.getAppPath(), 'local-runtime.json')
  if (app.isPackaged && existsSync(paths)) {
    const local = JSON.parse(readFileSync(paths, 'utf8'))
    for (const key of ['FFMPEG', 'WHISPER_SERVER', 'WHISPER_MODEL', 'WHISPER_TURBO', 'VAD', 'LLAMA_SERVER', 'MODEL', 'CUDA_CACHE']) {
      if (typeof local[key] === 'string') process.env[`HEARCLEAR_${key}`] = local[key]
    }
  }
  const fixtureOrigin = !app.isPackaged ? process.env.HEARCLEAR_FIXTURE_ORIGIN : undefined
  if (!app.isPackaged) setMediaTestOrigin(fixtureOrigin || process.env.HEARCLEAR_TEST_MEDIA_ORIGIN)
  const demoPath = app.isPackaged ? join(app.getAppPath(), 'resources/demo.mp4') : process.env.HEARCLEAR_DEMO
  const demo = !!demoPath && existsSync(demoPath)
  registerLocalPlayer()
  const window = new BrowserWindow({
    width: 1280, height: 820, minWidth: 800, minHeight: 500,
    title: 'HearClear', backgroundColor: '#10151D', show: false,
    titleBarStyle: 'hidden', titleBarOverlay: { height: 40, color: '#10151D', symbolColor: '#DBE6EC' },
    autoHideMenuBar: true,
    webPreferences: { ...isolation, preload: preload('shell'), partition: 'shell' }
  })
  window.removeMenu()
  const shell = window.webContents
  const web = session.fromPartition(partition)
  web.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen')
  web.setPermissionRequestHandler((_wc, permission, respond) => respond(permission === 'fullscreen'))
  web.on('will-download', event => event.preventDefault())
  web.webRequest.onBeforeRequest((details, respond) => {
    const port = URL.parse(details.url)?.port
    respond({ cancel: !!port && [recognizer.port, translator.port].includes(Number(port)) })
  })
  shell.setWindowOpenHandler(() => ({ action: 'deny' }))
  shell.on('will-navigate', event => event.preventDefault())
  shell.on('will-attach-webview', event => event.preventDefault())

  const pages: Page[] = []
  web.webRequest.onResponseStarted(details => {
    if (details.method !== 'GET' || !['media', 'xhr'].includes(details.resourceType)) return
    const page = pages.find(p => p.view?.webContents.id === details.webContentsId)
    if (!page?.frame || details.frame !== page.frame || !allowedMediaOrigin(page.frame.origin)) return
    const headers = Object.entries(details.responseHeaders ?? {})
    const header = (name: string) => headers.find(([key]) => key.toLowerCase() === name)?.[1]?.[0]
    const bytes = Number(header('content-range')?.match(/\/(\d+)$/)?.[1])
    const candidate = observedMedia(page.frame.origin, details.url, details.statusCode, details.resourceType, header('content-type') ?? '', bytes)
    if (!candidate) return
    if (candidate.kind !== 'mixed') { page.candidate = candidate; return }
    page.mp4 = candidate.url
    page.bytes = bytes
    page.tab.canSave = /\.mp4$/i.test(new URL(candidate.url).pathname)
  })
  let counter = 0
  let active: Page
  let fullscreen = false
  let ready = false

  const scratch = join(app.getPath('userData'), 'subtitle-temp')
  const recovery = recoverScratch(scratch).then(() => true, () => false)
  let saving: AbortController | undefined
  let exportStatus = ''
  const completed = new Map<number, SpeechBlock>()
  let sequence = 0
  let subtitles: { page: Page; session: number; generation: number; pending?: AbortController; decoding?: AbortController; live?: boolean; approved?: string; offer?: string; candidate?: Candidate; inline?: Candidate; verifiedAt?: number; mediaSrc?: string } | undefined

  function stopSubtitles(page: Page) {
    if (subtitles?.page !== page) return
    subtitles.pending?.abort()
    subtitles.decoding?.abort()
    completed.clear()
    subtitles = undefined
    page.tab.mode = 'off'
    page.tab.inline = page.tab.checking = page.tab.mismatch = false
    page.tab.candidate = undefined
    page.tab.rows = undefined
    page.tab.checks = undefined
    page.tab.speech = undefined
    page.tab.buffering = false
    page.tab.player = undefined
    const wc = page.view?.webContents
    if (wc && !wc.isDestroyed() && !wc.isCrashed()) wc.send('guest:subtitles', 'off', 0)
  }

  function setSubtitles(mode: SubtitleMode) {
    if (subtitles) stopSubtitles(subtitles.page)
    if (mode !== 'off' && active.view && active.frame && active.tab.media) {
      subtitles = { page: active, session: ++sequence, generation: 0 }
      active.tab.mode = mode
      active.tab.subtitleStatus = 'waiting'
      const canRead = (!!active.file && !active.imported) || (!!fixtureOrigin && active.frame.origin === fixtureOrigin)
      active.view.webContents.send('guest:subtitles', mode, sequence, canRead, active.tab.language)
    }
    publish()
  }

  function publish() {
    if (!ready || shell.isDestroyed()) return
    const state: BrowserState = { demo, cpuFallback: recognizer.fallback, tabs: pages.map(p => p === active && p.tab.panel && !p.tab.editor ? p.tab : { ...p.tab, rows: undefined }), active: active.tab.id, fullscreen, remoteHost: settings.remoteHost, saving: !!saving, exportStatus }
    shell.send('browser:state', state)
  }

  function layout() {
    if (window.isDestroyed()) return
    const [width, height] = window.getContentSize()
    const y = fullscreen ? 0 : toolbarHeight
    const side = !fullscreen && (active.tab.panel || active.tab.editor) ? Math.min(356, Math.floor(width * 0.38)) : 0
    active.view?.setBounds({ x: 0, y, width: width - side, height: height - y })
  }

  function leaveFullscreen() {
    if (!fullscreen) return
    active.view?.webContents.send('guest:exit-fullscreen')
    fullscreen = false
    window.setFullScreen(false)
    layout()
    publish()
  }

  function launchLocal() {
    const { tab, file, view } = active
    if (!file || !view || !tab.media?.duration || !tab.launch) return
    const task = tab.launch
    tab.launch = undefined
    if (task === 'watch' || task === 'demo') {
      tab.panel = true
      setSubtitles('bilingual')
      if (task === 'demo') view.webContents.send('guest:demo', subtitles?.session)
    } else tab.editor = task
    layout()
  }

  function select(page: Page) {
    if (active && active !== page) {
      leaveFullscreen()
      active.view?.setVisible(false)
    }
    active = page
    launchLocal()
    layout()
    page.view?.setVisible(!page.tab.error)
    if (page.view && !page.tab.error) page.view.webContents.focus()
    else shell.focus()
    publish()
  }

  function newTab() {
    const tab: Tab = { language: 'en', mode: 'off', subtitleStatus: 'waiting', id: ++counter, title: '', url: '', loading: false, back: false, forward: false, error: '', media: null }
    const page = { tab }
    pages.push(page)
    select(page)
  }

  function release(page: Page) {
    stopSubtitles(page)
    page.raw?.clear()
    if (page.file) forgetFile(page.file)
    if (!page.view) return
    const view = page.view
    page.view = undefined
    page.frame = undefined
    if (!window.isDestroyed()) window.contentView.removeChildView(view)
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false })
  }

  function fail(page: Page, message: string) {
    stopSubtitles(page)
    if (page === active) leaveFullscreen()
    page.view?.setVisible(false)
    Object.assign(page.tab, { error: message, loading: false, media: null })
    publish()
  }

  function createGuest(page: Page) {
    const view = new WebContentsView({ webPreferences: { ...isolation, partition: page.file ? localPartition : partition, preload: preload('guest') } })
    const allowed = (url: string) => page.file ? url === page.file.url : !!webUrl(url)
    page.view = view
    const wc = view.webContents
    const tab = page.tab
    window.contentView.addChildView(view)
    layout()
    bindShortcuts(wc)
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault() })
    wc.on('will-redirect', (event, url) => { if (!allowed(url)) event.preventDefault() })
    wc.on('will-attach-webview', event => event.preventDefault())
    wc.on('did-start-navigation', (_event, url, inPlace, main) => {
      if (!main || inPlace || !allowed(url)) return
      stopSubtitles(page)
      page.frame = undefined
      page.mp4 = undefined
      page.candidate = undefined
      page.bytes = undefined
      tab.imported = undefined
      page.imported = undefined
      tab.canSave = false
      tab.panel = false
      tab.editor = undefined
      if (page === active) layout()
      Object.assign(tab, { url, title: '', media: null, error: '', loading: true })
      view.setVisible(page === active)
      publish()
    })
    function update() {
      if (wc.isDestroyed() || page.view !== view) return
      const history = wc.navigationHistory
      tab.back = history.canGoBack()
      tab.forward = history.canGoForward()
      tab.loading = wc.isLoadingMainFrame()
      publish()
    }
    wc.on('did-navigate', (_event, url) => {
      if (!allowed(url)) return
      tab.url = url
      page.frame = wc.mainFrame
      update()
    })
    wc.on('did-navigate-in-page', (_event, url, main) => {
      if (main && webUrl(url)) { tab.url = url; update() }
    })
    wc.on('page-title-updated', (_event, title) => { tab.title = page.file?.title ?? title.slice(0, 160); publish() })
    wc.on('did-stop-loading', update)
    wc.on('did-fail-load', (_event, code, _description, _url, main) => {
      if (main && code !== -3 && page.view === view) fail(page, `网页加载失败（${code}），请检查网址或网络连接。`)
    })
    wc.on('render-process-gone', () => { if (page.view === view) fail(page, '网页进程已退出，请重新加载。') })
    wc.on('enter-html-full-screen', () => {
      if (page !== active) return
      fullscreen = true
      layout()
      publish()
    })
    wc.on('leave-html-full-screen', () => {
      if (page !== active) return
      fullscreen = false
      layout()
      publish()
    })
    function currentSession(frame: Electron.WebFrameMain | null, id: unknown) {
      if (frame && frame === page.frame && frame === wc.mainFrame && subtitles?.page === page && subtitles.session === id) return subtitles
    }
    wc.ipc.on('guest:reset', (event, id, generation) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || !Number.isSafeInteger(generation) || generation <= current.generation) return
      current.pending?.abort()
      current.decoding?.abort()
      current.decoding = undefined
      current.pending = undefined
      current.verifiedAt = undefined
      current.generation = generation
      tab.speech = undefined
    })
    wc.ipc.on('guest:lines', (event, id, revision, rows: Segment[]) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || current.generation !== revision || !Array.isArray(rows) || rows.length > 40 || !rows.every(validSegment)) return
      const history = tab.rows ??= []
      for (const { startMs, endMs, text, zh } of rows) {
        const found = history.find(s => s.startMs === startMs && s.endMs === endMs && s.text === text)
        if (found) { if (zh) found.zh = zh }
        else history.push({ startMs, endMs, text, zh })
      }
      if (history.length > 160) history.splice(0, history.length - 160)
      if (tab.panel) publish()
    })
    wc.ipc.on('guest:source', (event, id, revision) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || current.generation !== revision) return
      tab.rows = undefined
      tab.checks = initialChecks()
      tab.inline = tab.checking = tab.mismatch = false
      tab.candidate = undefined
      current.inline = current.candidate = undefined
      current.mediaSrc = undefined
      current.live = false
      current.offer = undefined
      if (tab.player === 'available') tab.player = undefined
      publish()
    })
    wc.ipc.on('guest:buffering', (event, id, waiting) => {
      if (!currentSession(event.senderFrame, id) || typeof waiting !== 'boolean') return
      tab.buffering = waiting
      publish()
    })
    wc.ipc.on('guest:ahead', (event, id, revision, backend, ahead) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || current.generation !== revision || (backend !== 'cuda' && backend !== 'cpu') ||
        !Number.isInteger(ahead) || ahead < 0 || ahead > 60) return
      tab.speech = { backend, ahead }
      publish()
    })
    wc.ipc.handle('guest:verify', async (event, id, revision, src, pcm, end, durationMs) => {
      const current = currentSession(event.senderFrame, id)
      if (!current?.candidate || !tab.checking || current.pending || current.generation !== revision || current.mediaSrc !== src ||
        !validPCM(pcm) || !Number.isFinite(end) || end <= 0 || !Number.isSafeInteger(durationMs) || durationMs < end || durationMs > 86400000) return false
      const request = new AbortController()
      current.pending = request
      let more = false
      try {
        const startMs = Math.max(0, Math.floor((end - pcm.length / 32) / 5000) * 5000)
        const audio = await readWindow(current.candidate, { src, alternate: '', durationMs, startMs, language: tab.language }, request.signal)
        if (request.signal.aborted) return false
        const checks = tab.checks ??= initialChecks()
        checks.read = checked('yes', '已取得候选音轨数据')
        checks.decoded = checked('yes', '已解码校验区间')
        if (!matchesAudio(pcm, new Int16Array(audio.pcm.buffer, audio.pcm.byteOffset, audio.pcm.length / 2), end - audio.startMs)) {
          checks.aligned = checked('no', '当前声音与候选音轨不匹配或有效声音不足')
          return false
        }
        if (current.verifiedAt === undefined || end - current.verifiedAt < 1500) {
          current.verifiedAt ??= end
          more = true
          checks.aligned = checked('unknown', '首段一致，等待第二段声音核对')
          return 'more'
        }
        checks.aligned = checked('yes', '两个不同时间点的声音均与候选音轨一致')
        current.inline = current.candidate
        tab.inline = true
        return true
      } catch { return false }
      finally {
        if (current.pending === request) {
          current.pending = undefined
          tab.checking = more
          tab.mismatch = !more && !tab.inline
          publish()
        }
      }
    })
    wc.ipc.handle('guest:listen', async (event, id, revision, input: SpeechInput) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || current.generation !== revision || current.pending || !validInput(input) || input.language !== tab.language) return null
      const source = current.inline && current.mediaSrc === input.src ? current.inline : current.approved && current.approved === input.src && tab.player === 'playing'
        ? { kind: 'mixed' as const, url: current.approved }
        : resolveSource(page.file, wc.getURL(), input, fixtureOrigin)
      if (!source) return null
      const request = new AbortController()
      current.pending = request
      try {
        const raw = page.file ? (page.raw ??= new Map()) : undefined
        const block = await recognize(source, input, request.signal, true, raw)
        if (request.signal.aborted) return null
        const checks = tab.checks ??= initialChecks()
        if (source.kind === 'local') checks.observed = checked('yes', '用户选定的本地视频')
        checks.read = checked('yes', '可读取所选媒体区间')
        checks.decoded = checked('yes', '已解码音频区间')
        if (source.kind === 'local' || source.kind === 'mixed') checks.aligned = checked('yes', '同一视频的媒体时间轴')
        if (source.kind === 'local' && block.segments.every(s => s.zh)) {
          completed.set(input.startMs, block)
          if (completed.size > 16) completed.delete(completed.keys().next().value!)
        }
        return block
      } catch {
        return null
      } finally {
        if (current.pending === request) current.pending = undefined
      }
    })
    wc.ipc.handle('guest:pcm', async (event, id, revision, pcm: Int16Array) => {
      const current = currentSession(event.senderFrame, id)
      if (!current?.live || current.generation !== revision || current.decoding || !validPCM(pcm)) return null
      const request = new AbortController()
      current.decoding = request
      try {
        const block = await transcribe({ pcm: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), startMs: 0 },
          { startMs: 0, durationMs: pcm.length / 16, language: tab.language }, request.signal)
        return request.signal.aborted ? null : block
      } catch {
        return null
      } finally {
        if (current.decoding === request) current.decoding = undefined
      }
    })
    wc.ipc.on('guest:player', (event, id, value) => {
      const current = currentSession(event.senderFrame, id)
      if (!current?.approved || !['playing', 'returned', 'failed'].includes(value)) return
      if (value !== 'playing') current.approved = undefined
      tab.player = value === 'returned' ? (tab.subtitleStatus === 'missing' && current.offer ? 'available' : undefined) : value
      publish()
    })
    wc.ipc.on('guest:status', (event, id, value, src) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || !['line', 'waiting', 'missing', 'translating', 'ready', 'failed', 'chinese', 'listening', 'silence', 'speechError', 'live', 'awaitingAudio', 'restricted', 'lagging'].includes(value)) return
      if (!['live', 'awaitingAudio', 'lagging'].includes(value)) current.live = false
      if (!current.approved) {
        current.offer = value === 'missing' && src && src === page.mp4 ? page.mp4 : undefined
        tab.player = current.offer ? 'available' : undefined
        if (value === 'missing') {
          current.mediaSrc = typeof src === 'string' && src.length <= 2048 ? src : undefined
          current.inline = undefined
          tab.mismatch ||= !!tab.inline || !!tab.checking
          tab.inline = tab.checking = false
          current.candidate = current.offer ? { kind: 'mixed', url: current.offer } :
            current.mediaSrc?.startsWith('blob:' + page.frame?.origin + '/') ? page.candidate : undefined
          const checks = tab.checks ??= initialChecks()
          checks.observed = current.candidate ? checked('yes', '已观察到同源媒体响应') : checked('unknown', '没有可确认的同源预读来源')
          tab.candidate = !tab.mismatch ? current.candidate?.kind : undefined
        } else tab.candidate = undefined
      }
      tab.subtitleStatus = value
      publish()
    })
    wc.ipc.handle('guest:translate', async (event, id, generation, text, language) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || current.generation !== generation || current.pending || tab.mode !== 'bilingual' ||
        typeof text !== 'string' || !text.trim() || text.length > maxSourceLength) return null
      const request = new AbortController()
      current.pending = request
      try {
        const result = await translate(text, request.signal, ['ja', 'ko', 'en'].includes(language) ? language : tab.language)
        return request.signal.aborted ? null : result
      } catch {
        return null
      } finally {
        if (current.pending === request) current.pending = undefined
      }
    })
    wc.ipc.on('guest:media', (event, value: unknown) => {
      if (!page.frame || event.senderFrame !== page.frame || page.frame !== wc.mainFrame || !isMedia(value)) return
      tab.media = value
      if (page === active && tab.launch) launchLocal()
      publish()
    })
    return wc
  }

  function open(url: string) {
    const page = active
    page.tab.settings = false
    const wc = page.view?.webContents ?? createGuest(page)
    page.tab.url = url
    page.tab.error = ''
    wc.focus()
    void wc.loadURL(url).catch((error: NodeJS.ErrnoException) => {
      if (!wc.isDestroyed() && error.code !== 'ERR_ABORTED' && page.tab.url === url && !page.tab.error) {
        fail(page, '无法打开这个网页，请检查网址。')
      }
    })
  }

  async function openFile(task?: Tab['launch']) {
    try {
      const file = task === 'demo' && demoPath ? await localFile(demoPath) : await chooseFile(window)
      if (!file || window.isDestroyed()) return
      if (active.view || active.tab.settings) newTab()
      active.tab.launch = task
      active.file = file
      open(file.url)
    } catch {
      if (!window.isDestroyed()) dialog.showErrorBox('无法打开视频', '请选择可读取的本机 MP4 文件。')
    }
  }

  async function importCaptions(page: Page) {
    const duration = page.tab.media?.duration
    const frame = page.frame
    if (!page.file || !duration || !frame) return
    try {
      const { filePaths } = await dialog.showOpenDialog(window, {
        title: '导入与影片对应的 UTF-8 字幕', properties: ['openFile'], filters: [{ name: '字幕文件', extensions: ['srt', 'vtt'] }]
      })
      const path = filePaths[0]
      if (!path) return
      if (!/^[a-z]:[\\/].+\.(srt|vtt)$/i.test(path)) throw Error('Local subtitles only')
      const handle = await openHandle(path, 'r')
      let rows: Segment[]
      try {
        const info = await handle.stat()
        if (!info.isFile() || !info.size || info.size > 1024 * 1024) throw Error('Subtitle limit')
        const data = Buffer.alloc(info.size)
        if ((await handle.read(data)).bytesRead !== data.length) throw Error('Subtitle file changed')
        rows = parseSubtitles(new TextDecoder('utf-8', { fatal: true }).decode(data), Math.round(duration * 1000))
      } finally { await handle.close() }
      if (active !== page || page.frame !== frame || frame.isDestroyed()) return
      stopSubtitles(page)
      page.imported = rows
      page.tab.imported = basename(path)
      const vtt = formatCaptions(rows, { mode: 'original', format: 'vtt', clips: [] })
      page.view?.webContents.send('guest:import', vtt)
      setSubtitles('bilingual')
    } catch {
      if (!window.isDestroyed()) dialog.showErrorBox('无法导入字幕', '请选择与当前视频时长匹配的 UTF-8 SRT 或 WebVTT 文件，最多 1 MiB、2000 句，每句最多 500 字。')
    }
  }

  function command(cmd: Command) {
    const wc = active.view?.webContents
    switch (cmd.action) {
      case 'new': newTab(); break
      case 'settings': {
        const existing = pages.find(p => p.tab.settings)
        if (existing) select(existing)
        else {
          newTab()
          active.tab.settings = true
          active.tab.title = '翻译设置'
          publish()
        }
        break
      }
      case 'importCaptions': void importCaptions(active); break
      case 'removeCaptions':
        if (active.file && active.imported) {
          stopSubtitles(active)
          active.imported = active.tab.imported = undefined
          wc?.send('guest:import', '')
          publish()
        }
        break
      case 'demo': if (demo) void openFile('demo'); break
      case 'launch': void openFile(cmd.task); break
      case 'editor':
        if (active.file && cmd.id === active.tab.id && active.tab.media?.duration) {
          active.tab.editor = cmd.open ? 'srt' : undefined
          layout()
          publish()
        }
        break
      case 'panel':
        if (wc && (active.tab.media || active.tab.panel)) {
          active.tab.panel = !!active.tab.editor || !active.tab.panel
          active.tab.editor = undefined
          layout()
          publish()
        }
        break
      case 'seek':
        if (active.file && active.tab.editor && cmd.id === active.tab.id && cmd.startMs < (active.tab.media?.duration ?? 0) * 1000) {
          wc?.send('guest:clip-seek', cmd.startMs)
        } else if (subtitles?.page === active && cmd.id === active.tab.id && active.tab.rows?.some(row => row.startMs === cmd.startMs)) {
          wc?.send('guest:seek', subtitles.session, subtitles.generation, cmd.startMs)
        }
        break
      case 'local': void openFile(); break
      case 'inline': {
        const current = subtitles
        if (current?.page !== active || !current.candidate || !active.tab.candidate || active.tab.subtitleStatus !== 'missing' || current.approved) break
        const check = current.candidate.kind !== 'mixed'
        if (check) {
          current.verifiedAt = undefined
          active.tab.checking = true
        }
        else { current.inline = current.candidate; active.tab.inline = true }
        active.tab.candidate = undefined
        active.tab.player = undefined
        wc?.send('guest:inline', current.session, current.generation, current.mediaSrc, check)
        publish()
        break
      }
      case 'player': {
        const current = subtitles
        if (!current || current.page !== active) break
        if (current.approved) wc?.send('guest:player', current.session, '')
        else if (current.offer && current.offer === active.mp4 && active.tab.subtitleStatus === 'missing') {
          current.approved = current.offer
          active.tab.player = 'opening'
          wc?.send('guest:player', current.session, current.offer)
          publish()
        }
        break
      }
      case 'live':
        if (subtitles?.page === active && active.tab.subtitleStatus === 'missing' && active.tab.media && !active.file) {
          recognizer.prepare()
          if (!settings.remoteHost && active.tab.mode === 'bilingual') translator.prepare()
          active.tab.mismatch = false
          subtitles.live = true
          wc?.send('guest:live', subtitles.session, subtitles.generation)
        }
        break
      case 'playNow': if (subtitles?.page === active && active.tab.buffering) wc?.send('guest:playNow', subtitles.session); break
      case 'language':
        active.tab.language = cmd.language
        if (active.tab.mode !== 'off') setSubtitles(active.tab.mode)
        else publish()
        break
      case 'subtitles':
        if (subtitles?.page === active && active.tab.speech && cmd.mode !== 'off' &&
          cmd.mode !== active.tab.mode && active.tab.subtitleStatus !== 'speechError') {
          active.tab.mode = cmd.mode
          wc?.send('guest:display', subtitles.session, cmd.mode)
          publish()
        } else setSubtitles(cmd.mode)
        break
      case 'open': {
        const url = address(cmd.url)
        if (url && active.file) newTab()
        if (url) open(url)
        break
      }
      case 'home': if (wc) newTab(); break
      case 'select': {
        const page = pages.find(p => p.tab.id === cmd.id)
        if (page) select(page)
        break
      }
      case 'close': {
        const index = pages.findIndex(p => p.tab.id === cmd.id)
        if (index < 0) break
        const [page] = pages.splice(index, 1)
        if (page === active) leaveFullscreen()
        release(page)
        if (!pages.length) newTab()
        else if (active === page) select(pages[Math.min(index, pages.length - 1)])
        else publish()
        break
      }
      case 'stop': wc?.stop(); break
      case 'back': if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); break
      case 'forward': if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); break
      case 'reload': if (active.tab.error) open(active.tab.url); else wc?.reload(); break
      case 'exitFullscreen': leaveFullscreen(); break
    }
  }

  function bindShortcuts(wc: WebContents) {
    wc.on('before-input-event', (event, key) => {
      if (key.type !== 'keyDown' || key.isAutoRepeat || key.alt || key.meta) return
      const name = key.key.toLowerCase()
      if (name === 'escape' && fullscreen) leaveFullscreen()
      else if (!key.control) return
      else if (name === 'o') void openFile()
      else if (name === 't') newTab()
      else if (name === 'w') command({ action: 'close', id: active.tab.id })
      else if (name === 'l') { leaveFullscreen(); shell.focus(); shell.send('browser:focus-address') }
      else if (name === 'r') command({ action: 'reload' })
      else return
      event.preventDefault()
    })
  }

  const settings = settingsStore(window)
  function trusted(event: IpcMainEvent | Electron.IpcMainInvokeEvent) {
    return event.sender === shell && event.senderFrame === shell.mainFrame
  }
  ipcMain.on('export:cancel', event => {
    if (!trusted(event)) return
    if (saving) saving.abort()
    else { exportStatus = ''; publish() }
  })
  ipcMain.handle('browser:diagnostic', async (event, id) => {
    if (!trusted(event) || active.tab.id !== id || !active.tab.panel) return false
    const report = diagnostic(active.tab, app.getVersion())
    const { filePath } = await dialog.showSaveDialog(window, {
      title: '保存脱敏诊断，不包含网址、字幕或账号', defaultPath: 'HearClear-diagnostic.json', filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (!filePath || !filePath.toLowerCase().endsWith('.json')) return false
    await writeFile(filePath, JSON.stringify(report, null, 2), { flag: 'wx' })
    return true
  })
  ipcMain.handle('export:original', async (event, id) => {
    const page = active
    const url = subtitles?.approved
    const bytes = page.bytes
    if (!trusted(event) || saving || !url || subtitles?.page !== page || page.tab.id !== id || page.tab.player !== 'playing' ||
      !page.tab.canSave || page.mp4 !== url || !bytes) return
    const controller = new AbortController()
    saving = controller
    const report = (value: string) => { exportStatus = value; publish() }
    report('确认保存权限')
    try {
      const answer = await dialog.showMessageBox(window, {
        type: 'question', title: '保存原片', message: `确认你有权保存 ${new URL(url).host} 的这段视频？`,
        detail: `原始 MP4，约 ${(bytes / 1024 ** 2).toFixed(1)} MiB。只下载公开文件，不携带登录信息。`,
        buttons: ['取消', '有权保存，选择位置'], defaultId: 0, cancelId: 0
      })
      if (answer.response !== 1 || controller.signal.aborted || subtitles?.approved !== url) { exportStatus = ''; return }
      const { filePath } = await dialog.showSaveDialog(window, { defaultPath: 'HearClear.mp4', filters: [{ name: 'MP4', extensions: ['mp4'] }] })
      if (!filePath || controller.signal.aborted) { exportStatus = ''; return }
      if (!filePath.toLowerCase().endsWith('.mp4') || existsSync(filePath)) { exportStatus = '请选择新的文件名'; return }
      await saveOriginal(url, bytes, filePath, AbortSignal.any([controller.signal, AbortSignal.timeout(1800000)]), report)
      if (subtitles?.page === page && subtitles.approved === url) {
        const checks = page.tab.checks ??= initialChecks()
        checks.saved = checked('yes', '用户确认后已保存并检验原片')
      }
      exportStatus = '原片已保存'
    } catch { exportStatus = controller.signal.aborted ? '已取消保存' : '保存失败，请检查来源和磁盘空间' }
    finally { saving = undefined; publish() }
  })
  ipcMain.handle('browser:clip-position', async (event, id) => {
    const { file, frame, tab } = active
    if (!trusted(event) || !file || !frame || frame.url !== file.url || !tab.editor || tab.id !== id) return null
    const ms = await frame.executeJavaScript('Math.round(document.querySelector("video").currentTime * 1000)').catch(() => null)
    return active.frame === frame && typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 && ms <= Math.round((tab.media?.duration ?? 0) * 1000) ? ms : null
  })
  ipcMain.handle('export:local', async (event, id, options: ExportOptions) => {
    const page = active
    const file = page.file
    const duration = Math.round((page.tab.media?.duration ?? 0) * 1000)
    if (!trusted(event) || saving || !file || page.tab.id !== id || !validExport(options, duration)) return
    const controller = new AbortController()
    saving = controller
    const language = page.tab.language
    const cache = new Map(subtitles?.page === page ? completed : [])
    const raw = new Map(page.raw)
    const imported = page.imported?.map(row => ({ ...row }))
    if (imported && subtitles?.page === page) {
      const translations = new Map(page.tab.rows?.filter(row => row.zh).map(row => [row.text, row.zh]))
      for (const row of imported) row.zh = translations.get(row.text) ?? ''
    }
    const report = (value: string) => { exportStatus = value; publish() }
    report('选择保存位置')
    try {
      const ext = options.format
      const { filePath } = await dialog.showSaveDialog(window, {
        title: '导出到新文件', defaultPath: `${file.title.slice(0, -4)}-HearClear.${ext}`,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }]
      })
      if (!filePath || controller.signal.aborted) { exportStatus = ''; return }
      if (!filePath.toLowerCase().endsWith('.' + ext) || existsSync(filePath)) { exportStatus = '请选择新的文件名'; return }
      page.tab.editor = undefined
      if (page === active) layout()
      if (ext === 'mp4' && !await recovery) throw Error('Scratch unavailable')
      report('正在补齐字幕')
      await exportLocal(file, duration, language, options, cache, scratch, filePath, controller.signal, report, imported, raw)
      exportStatus = '导出完成'
    } catch {
      exportStatus = controller.signal.aborted ? '已取消导出' : '导出失败，请检查模型、原片和磁盘空间'
    } finally {
      saving = undefined
      publish()
    }
  })
  let testing: AbortController | undefined
  function checkSettings(event: Electron.IpcMainInvokeEvent) {
    if (!trusted(event) || !active.tab.settings) throw Error('Invalid settings request')
  }
  ipcMain.handle('settings:webCache', async (event, clear) => {
    checkSettings(event)
    if (clear === true) await web.clearCache()
    return web.getCacheSize()
  })
  ipcMain.handle('settings:chooseModel', (event, name) => { checkSettings(event); return settings.chooseModel(name) })
  ipcMain.handle('settings:get', event => { checkSettings(event); return settings.get() })
  ipcMain.handle('settings:save', (event, prefs, key) => {
    checkSettings(event)
    if (saving) throw Error('Export active')
    const changedModel = settings.save(prefs, key)
    testing?.abort()
    if (subtitles) stopSubtitles(subtitles.page)
    if (changedModel) {
      recognizer.resetBackend()
      for (const page of pages) page.raw?.clear()
    }
    if (prefs.provider === 'remote') translator.unload()
    publish()
  })
  ipcMain.handle('settings:import', event => { checkSettings(event); return settings.importRules() })
  ipcMain.handle('settings:export', (event, rules) => { checkSettings(event); return settings.exportRules(rules) })
  ipcMain.handle('settings:test', async event => {
    checkSettings(event)
    if (testing) throw Error('Already testing')
    testing = new AbortController()
    try {
      const result = await translate('Please check your access token.', testing.signal)
      if (!/\p{Script=Han}/u.test(result)) throw Error('Expected Chinese text')
      return result
    } finally { testing = undefined }
  })
  ipcMain.on('browser:ready', event => { if (trusted(event)) { ready = true; publish() } })
  ipcMain.on('browser:command', (event, cmd: unknown) => {
    if (trusted(event) && isCommand(cmd)) command(cmd)
  })
  newTab()
  bindShortcuts(shell)
  window.on('resize', layout)
  window.on('closed', () => {
    ready = false
    testing?.abort()
    saving?.abort()
    pages.forEach(release)
    app.quit()
  })
  window.once('ready-to-show', () => window.show())
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
}

app.on('before-quit', () => {
  recognizer.unload()
  translator.unload()
})
app.setName('HearClear')
void app.whenReady().then(createBrowser)
