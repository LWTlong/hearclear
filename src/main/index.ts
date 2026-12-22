import { app, BrowserWindow, dialog, ipcMain, MessageChannelMain, net, session, WebContentsView } from 'electron'
import type { IpcMainEvent, WebContents } from 'electron'
import { basename, join } from 'node:path'
import { address, isCommand, isMedia, webUrl } from '../shared/policy.mjs'
import type { BrowserState, Command, LoginAction, LoginResult, SubtitleMode, Tab, VideoGeneration } from '../shared/browser'
import { maxSourceLength } from '../shared/timeline.mjs'
import { validBrief } from '../shared/story.mts'
import { planStory, translate, translator } from './translator'
import { settingsStore } from './settings'
import { existsSync, readFileSync } from 'node:fs'
import { localFile, chooseFile, forgetFile, localPartition, registerLocalPlayer, type LocalFile } from './local'
import { matchesAudio, matchMedia, observedMedia, type Candidate } from '../shared/media.mjs'
import { allowedMediaOrigin, setMediaTestOrigin } from './media-request.mjs'
import { watchId } from './youtube.mjs'
import { youtubeSession } from './youtube-session.mjs'
import { batchTranslator, comfyPaths, hardware, runWorkflow, stopWorkflowWorker } from './workflow'
import { generateVideo, saveGeneratedVideo, videoError, videoPreset, videoReadiness } from './video-generation'
import { createClip, CreationError, readiness } from './creation.mts'
import type { Creation } from '../shared/creation.mts'
import { createComfyStudio } from './comfy-studio'
import { CacheGap, MediaFailure, readWindow, resolveSource, type WebSource } from './audio'
import { cachedAudio, publicFragment, type Fragments } from './cached-audio.mjs'
import { playerBuffer, publicVideo, type PublicVideo } from './player-buffer'
import { recognize, recognizer, transcribe, type SpeechCache } from './speech'
import { spokenLanguage, validPCM } from '../shared/live.mjs'
import { blockMs, validSegment, type Segment, validInput, type SpeechBlock, type SpeechInput } from '../shared/speech.mjs'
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

type Page = { tab: Tab; raw?: SpeechCache; fragments?: Fragments; observed?: Map<string, Candidate & { bytes?: number; public?: PublicVideo }>; imported?: Segment[]; view?: WebContentsView; frame?: Electron.WebFrameMain; file?: LocalFile }

function createBrowser() {
  const config = join(app.getAppPath(), '.env.local')
  if (!app.isPackaged && existsSync(config)) process.loadEnvFile(config)
  const paths = join(app.getAppPath(), 'local-runtime.json')
  if (app.isPackaged && existsSync(paths)) {
    const local = JSON.parse(readFileSync(paths, 'utf8'))
    for (const key of ['FFMPEG', 'WHISPER_SERVER', 'WHISPER_MODEL', 'WHISPER_TURBO', 'VAD', 'LLAMA_SERVER', 'MODEL', 'CUDA_CACHE', 'LLAMA_CUDA', 'COMFY_HOME']) {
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
  let flushed = false
  window.on('close', event => {
    if (flushed) return
    event.preventDefault()
    web.flushStorageData()
    const timer = setTimeout(finish, 1500)
    function finish() {
      clearTimeout(timer)
      if (!flushed && !window.isDestroyed()) { flushed = true; window.close() }
    }
    void web.cookies.flushStore().then(finish, finish)
  })
  web.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen')
  web.setPermissionRequestHandler((_wc, permission, respond) => respond(permission === 'fullscreen'))
  web.on('will-download', event => event.preventDefault())
  web.webRequest.onBeforeRequest((details, respond) => {
    const port = URL.parse(details.url)?.port
    respond({ cancel: !!port && [recognizer.port, translator.port, batchTranslator.port].includes(Number(port)) })
  })
  shell.setWindowOpenHandler(() => ({ action: 'deny' }))
  shell.on('will-navigate', event => event.preventDefault())
  shell.on('will-attach-webview', event => event.preventDefault())

  const pages: Page[] = []
  web.webRequest.onResponseStarted(details => {
    if (details.method !== 'GET' || !['media', 'xhr'].includes(details.resourceType)) return
    const page = pages.find(p => p.view?.webContents.id === details.webContentsId)
    if (!page?.frame || !details.frame || !allowedMediaOrigin(page.frame.origin) ||
      (details.frame !== page.frame && (details.frame.top !== page.frame || details.frame.origin !== page.frame.origin))) return
    const headers = Object.entries(details.responseHeaders ?? {})
    const header = (name: string) => headers.find(([key]) => key.toLowerCase() === name)?.[1]?.[0]
    const bytes = Number(header('content-range')?.match(/\/(\d+)$/)?.[1])
    const publicCors = header('access-control-allow-origin') === '*' && !header('set-cookie') &&
      !/private|no-store/i.test(header('cache-control') ?? '') && !/cookie|authorization|\*/i.test(header('vary') ?? '')
    const candidate = observedMedia(page.frame.origin, details.url, details.statusCode, details.resourceType, header('content-type') ?? '', bytes, publicCors)
    if (candidate) {
      const observed = page.observed ??= new Map()
      observed.delete(candidate.url)
      const video = candidate.kind === 'mixed' && details.frame === page.frame ? publicVideo(candidate.url, details.statusCode, header) : undefined
      observed.set(candidate.url, { ...candidate, public: video, bytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined })
      if (observed.size > 24) observed.delete(observed.keys().next().value!)
    } else {
      if (details.frame !== page.frame || details.resourceType !== 'xhr' || !publicCors || !allowedMediaOrigin(new URL(details.url).origin)) return
      const ref = publicFragment(details.url, details.statusCode, header)
      if (!ref) return
      const refs = page.fragments ??= new Map()
      refs.set(ref.url, ref)
      // Keep the initialization response while older media fragments roll out.
      if (refs.size > 24) refs.delete([...refs.keys()][1])
    }
    if (subtitles?.page === page && page.tab.subtitleStatus === 'missing' && !subtitles.approved &&
      !subtitles.inline && !subtitles.live && !page.tab.checking && !page.tab.mismatch) {
      updateOffer(page)
      publish()
    }
  })
  let counter = 0
  let active: Page
  let fullscreen = false
  let ready = false

  const scratch = join(app.getPath('userData'), 'subtitle-temp')
  const recovery = recoverScratch(scratch).then(() => true, () => false)
  let saving: AbortController | undefined
  let testing: AbortController | undefined
  let exportStatus = ''
  const completed = new Map<number, SpeechBlock>()
  let sequence = 0
  let subtitles: { page: Page; youtube?: ReturnType<typeof youtubeSession>; session: number; generation: number; pending?: AbortController; decoding?: AbortController; live?: boolean; likely?: Tab['detected']; approved?: string; offer?: string; candidate?: WebSource; inline?: WebSource; verifiedAt?: number; mediaSrc?: string } | undefined

  function reportMediaFailure(tab: Tab, error: unknown) {
    if (!(error instanceof MediaFailure)) return
    const checks = tab.checks ??= initialChecks()
    if (error.stage === 'aligned') checks.read = checked('yes', '已读取媒体清单')
    checks[error.stage] = checked('no', error.message)
    if (error.rebuffer && subtitles?.page.tab === tab && subtitles.inline?.kind === 'mixed' && !subtitles.inline.buffer) {
      tab.rebuffer = !!subtitles.page.observed?.get(subtitles.inline.url)?.public
    }
    publish()
  }

  function updateOffer(page: Page) {
    const current = subtitles
    if (!current || current.page !== page || !page.frame) return
    const tab = page.tab
    const src = current.mediaSrc ?? ''
    const candidate = (page.observed && matchMedia(page.frame.origin, src, page.observed)) ??
      (src.startsWith(`blob:${page.frame.origin}/`) && page.fragments && page.fragments.size >= 3
        ? cachedAudio(net, web, page.fragments, src) : undefined)
    current.candidate = candidate
    const direct = candidate?.kind === 'mixed' ? new URL(candidate.url) : undefined
    // A CDN can supply the selected video for preview. Saving remains limited to confirmed same-origin MP4s.
    current.offer = direct?.origin === page.frame.origin && !direct.search && tab.checks?.read.state !== 'no' ? direct.href : undefined
    tab.player = current.offer ? 'available' : undefined
    tab.canSave = !!current.offer && !!page.observed?.get(current.offer)?.bytes && /\.mp4$/i.test(current.offer)
    tab.candidate = tab.mismatch ? undefined : candidate?.kind
    const checks = tab.checks ??= initialChecks()
    checks.observed = candidate ? checked('yes', direct ? '已匹配当前播放器的 MP4 响应' : '已发现候选音轨，需核对两段声音') :
      checked('unknown', !src ? '当前视频受限或时长未确定' : src.startsWith('blob:') ? '分段播放器没有可唯一匹配的公开音轨' : '暂未匹配到可预读的公开视频响应')
  }

  function stopSubtitles(page: Page) {
    if (subtitles?.page !== page) return
    subtitles.youtube?.close()
    subtitles.inline?.buffer?.close()
    page.tab.rebuffer = false
    subtitles.pending?.abort()
    subtitles.decoding?.abort()
    completed.clear()
    subtitles = undefined
    page.tab.mode = 'off'
    page.tab.detected = undefined
    page.tab.inline = page.tab.checking = page.tab.mismatch = false
    page.tab.candidate = undefined
    page.tab.rows = undefined
    page.tab.checks = undefined
    page.tab.speech = undefined
    page.tab.futureLines = undefined
    page.tab.buffering = false
    page.tab.player = undefined
    const wc = page.view?.webContents
    if (wc && !wc.isDestroyed() && !wc.isCrashed()) wc.send('guest:subtitles', 'off', 0)
  }

  function startSubtitles(page: Page, wc: WebContents, mode: SubtitleMode) {
    subtitles = { page, session: ++sequence, generation: 0 }
    page.tab.mode = mode
    page.tab.subtitleStatus = 'waiting'
    const canRead = (!!page.file && !page.imported) || (!!fixtureOrigin && page.frame?.origin === fixtureOrigin)
    wc.send('guest:subtitles', mode, sequence, canRead, page.tab.language)
    subtitles.youtube = youtubeSession(wc, sequence, page.tab, !!settings.remoteHost, publish)
  }

  function setSubtitles(mode: SubtitleMode) {
    if (mode !== 'off' && blockForGeneration()) return
    if (subtitles) stopSubtitles(subtitles.page)
    if (mode !== 'off' && active.view && active.frame && active.tab.media) startSubtitles(active,active.view.webContents,mode)
    publish()
  }

  const comfy = !!comfyPaths()
  const studioAvailable = !!comfyPaths('hearclear_comfy_studio.py')
  const studio = createComfyStudio(window, publish)
  let device: BrowserState['hardware']
  let batch: { page: Page; controller: AbortController } | undefined
  const director = () => comfyPaths('hearclear_director.py')
  function checkCreation() {
    const paths = director()
    return { pose: readiness(paths, 'pose'), motion: readiness(paths, 'motion'), story: readiness(paths, 'story') }
  }
  let creation = checkCreation()
  let videoUnavailable = videoReadiness()
  let videoJob: VideoGeneration | undefined
  let videoResult: Uint8Array | undefined
  let videoController: AbortController | undefined
  let videoTask: Promise<void> | undefined
  let videoId = 0
  const gpuBusy = '视频生成中，完成后可开始翻译或导出'
  const videoBlocked = () => !!(batch || saving || subtitles || testing || studio.busy)

  function releaseInferenceModels() {
    stopWorkflowWorker()
    recognizer.unload()
    translator.unload()
    batchTranslator.unload()
  }

  function blockForGeneration() {
    if (!videoController && !studio.busy) return false
    exportStatus = gpuBusy
    publish()
    return true
  }

  async function startVideo(input: string | Creation) {
    const id = ++videoId
    const controller = new AbortController()
    videoController = controller
    videoResult = undefined
    videoJob = { id, phase: 'starting', mode: typeof input === 'string' ? undefined : input.mode }
    publish()
    const began = performance.now()
    try {
      releaseInferenceModels()
      const progress = (update: Omit<VideoGeneration, 'id'>) => {
        if (controller.signal.aborted) return
        videoJob = { id, ...update }
        publish()
      }
      if (typeof input === 'string') {
        const result = await generateVideo(input, controller.signal, progress)
        controller.signal.throwIfAborted()
        videoResult = result.bytes
        videoJob = { id, phase: 'done', seed: result.seed, peakMiB: result.peakMiB }
      } else {
        const paths = director()
        if (!paths) throw new CreationError('未找到便携版 ComfyUI。')
        const result = await createClip(paths, input, assets, controller.signal, progress, process.env.HEARCLEAR_FFMPEG)
        controller.signal.throwIfAborted()
        videoResult = result.bytes
        videoJob = { id, ...result.state, phase: 'done' }
      }
      videoJob.elapsedMs = Math.round(performance.now() - began)
    } catch (error) {
      videoJob = controller.signal.aborted ? { id, phase: 'cancelled' } : { ...videoJob, id, phase: 'failed', failedStage: videoJob.phase,
        reason: error instanceof CreationError ? error.message : videoError(error) }
    } finally {
      videoController = undefined
      if (exportStatus === gpuBusy) exportStatus = ''
      publish()
    }
  }

  app.on('before-quit', event => {
    if (!videoTask && !studio.busy) return
    event.preventDefault()
    videoController?.abort()
    void Promise.all([videoTask, studio.close()]).then(() => app.quit())
  })
  let sentTimeline: Segment[] | undefined
  function publish() {
    if (!ready || shell.isDestroyed()) return
    // A finished timeline is immutable. Send it only when it becomes visible, not on every timeupdate.
    const visible = active.tab.panel && !active.tab.editor
    const timeline = visible && active.tab.workflow?.stage === 'done' ? active.imported : undefined
    const rows = timeline ? (timeline === sentTimeline ? undefined : timeline) : active.tab.rows
    sentTimeline = timeline
    const tabs = pages.map(p => ({ ...p.tab, rows: p === active && visible ? rows : undefined }))
    const { model, cpu } = settings.get()
    const state: BrowserState = { demo, comfy, hardware: device, model, cpu, cpuFallback: recognizer.fallback, tabs, active: active.tab.id, fullscreen, remoteHost: settings.remoteHost, saving: !!saving, exportStatus,
      studioAvailable, studio: studio.state,
      video: { creation, cast, storyHost: settings.remoteHost, unavailable: videoUnavailable, blocked: videoBlocked(), busy: !!videoController, preset: videoPreset, job: videoJob } }
    shell.send('browser:state', state)
  }

  function layout() {
    if (window.isDestroyed()) return
    studio.layout()
    const [width, height] = window.getContentSize()
    const y = fullscreen ? 0 : toolbarHeight
    const side = !fullscreen && (active.tab.panel || active.tab.editor || active.tab.login) ? Math.min(356, Math.floor(width * 0.38)) : 0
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

  async function translateFile(page: Page) {
    const { tab, file, view } = page
    const duration = Math.round((tab.media?.duration ?? 0) * 1000)
    if (!file || !view || !duration || duration > 86400000 || page.imported || batch || saving || !comfy || blockForGeneration()) return
    stopSubtitles(page)
    const controller = new AbortController()
    batch = { page, controller }
    tab.panel = true
    tab.editor = undefined
    tab.workflow = { stage: 'starting', done: 0, total: Math.ceil(duration / blockMs), elapsed: 0 }
    layout()
    publish()
    try {
      const rows = await runWorkflow(file, duration, tab.language, page.raw ??= new Map(), controller.signal, state => {
        tab.workflow = state
        publish()
      })
      controller.signal.throwIfAborted()
      if (page.view !== view || view.webContents.isDestroyed()) return
      const vtt = formatCaptions(rows,{format:'vtt',mode:'original',clips:[{startMs:0,endMs:duration}]})
      page.imported = rows
      tab.imported = 'ComfyUI · 整片双语字幕'
      tab.workflow.stage = 'done'
      view.webContents.send('guest:import',vtt,rows)
      if (page === active) setSubtitles('bilingual')
      else tab.launch = 'watch'
    } catch (error) {
      tab.workflow.stage = controller.signal.aborted ? 'cancelled' : 'failed'
      tab.workflow.reason = controller.signal.aborted ? '已停止整片任务，原片未改动' : error instanceof Error && error.message === 'No speech'
        ? '没有识别到对白，请检查音轨和原声语言' : error instanceof Error && error.message === 'Subtitle budget exceeded'
          ? '字幕超过 2000 句或 8 MiB，请分段导出' : '整片翻译失败，请检查 ComfyUI 环境、本地模型和视频音轨'
    } finally {
      batch = undefined
      publish()
    }
  }

  function launchLocal() {
    const { tab, file, view } = active
    if (!file || !view || !tab.media?.duration || !tab.launch) return
    const task = tab.launch
    tab.launch = undefined
    if (task === 'comfy') void translateFile(active)
    else if (task === 'watch' || task === 'demo') {
      tab.panel = true
      setSubtitles('bilingual')
      if (task === 'demo') view.webContents.send('guest:demo', subtitles?.session)
    } else tab.editor = task
    layout()
  }

  function select(page: Page) {
    if (active && active !== page) {
      leaveFullscreen()
      active.tab.login = undefined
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
    const tab: Tab = { language: 'auto', mode: 'off', subtitleStatus: 'waiting', id: ++counter, title: '', url: '', loading: false, back: false, forward: false, error: '', media: null }
    const page = { tab }
    pages.push(page)
    select(page)
  }

  function release(page: Page) {
    if (batch?.page === page) batch.controller.abort()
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
    if (batch?.page === page) batch.controller.abort()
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
    let resumeWatch: { id:string; mode:SubtitleMode } | undefined
    wc.on('did-start-navigation', (_event, url, inPlace, main) => {
      if (!main || inPlace || !allowed(url)) return
      const watch = watchId(url)
      resumeWatch = watch && subtitles?.page === page && watch === subtitles.youtube?.id ? { id:watch, mode:tab.mode } : undefined
      stopSubtitles(page)
      page.frame = undefined
      page.observed?.clear()
      page.fragments?.clear()
      tab.workflow = undefined
      tab.imported = undefined
      page.imported = undefined
      tab.canSave = false
      tab.login = undefined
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
      if (main && webUrl(url)) {
        if (subtitles?.page === page && watchId(tab.url) !== watchId(url)) {
          const mode = tab.mode
          stopSubtitles(page)
          page.fragments?.clear()
          page.observed?.clear()
          if (watchId(url) && mode !== 'off') startSubtitles(page, wc, mode)
        }
        tab.url = url
        tab.login = undefined
        if (page === active) layout()
        update()
      }
    })
    wc.on('page-title-updated', (_event, title) => { tab.title = page.file?.title ?? title.slice(0, 160); publish() })
    wc.on('did-stop-loading', update)
    wc.on('did-fail-load', (_event, code, _description, _url, main) => {
      if (main && code !== -3 && page.view === view) fail(page, `网页加载失败（${code}），请检查网址或网络连接。`)
    })
    wc.on('render-process-gone', () => { if (page.view === view) fail(page, '网页进程已退出，请重新加载。') })
    wc.on('enter-html-full-screen', () => {
      if (page !== active) return
      tab.login = undefined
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
      current.youtube?.reset()
      tab.speech = undefined
    })
    wc.ipc.on('guest:youtube', (event, id, revision, data) => {
      const current = currentSession(event.senderFrame,id)
      if (!current?.youtube || revision !== current.generation || tab.mode === 'off') return
      current.youtube.update(revision,data)
      if (current.youtube?.owns) { current.pending?.abort(); current.decoding?.abort() }
    })
    wc.ipc.on('guest:lines', (event, id, revision, rows: Segment[]) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || current.youtube?.owns || tab.workflow?.stage === 'done' || current.generation !== revision || !Array.isArray(rows) || rows.length > 40 || !rows.every(validSegment)) return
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
      tab.futureLines = undefined
      tab.checks = initialChecks()
      tab.inline = tab.checking = tab.mismatch = false
      tab.candidate = undefined
      current.inline?.buffer?.close()
      tab.rebuffer = false
      current.inline = current.candidate = undefined
      current.mediaSrc = undefined
      tab.detected = current.likely = undefined
      current.live = false
      current.offer = undefined
      if (tab.player === 'available') tab.player = undefined
      publish()
    })
    wc.ipc.on('guest:buffer-loaded', (event, id, revision) => {
      const current = currentSession(event.senderFrame, id)
      if (current && current.generation === revision) current.inline?.buffer?.loaded()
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
      } catch (error) {
        if (!request.signal.aborted) reportMediaFailure(tab, error instanceof CacheGap ? new MediaFailure('read', '当前时间段的音频分片还未完整缓冲') : error)
        return false
      } finally {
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
      } catch (error) {
        if (!request.signal.aborted && error instanceof CacheGap) return 'waiting'
        if (!request.signal.aborted) reportMediaFailure(tab, error)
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
        const durationMs = pcm.length / 16
        // Short replies inherit two agreeing detections. Longer phrases can establish a new language.
        const language = tab.language === 'auto' && tab.detected && durationMs < 2500 ? tab.detected : tab.language
        const block = await transcribe({ pcm: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), startMs: 0 },
          { startMs: 0, durationMs, language }, request.signal)
        if (request.signal.aborted) return null
        if (language === 'auto' && tab.language === 'auto') {
          const heard = spokenLanguage(block.language, block.segments.map(s => s.text).join(' '))
          if (heard && heard === current.likely && heard !== tab.detected) { tab.detected = heard; publish() }
          if (heard) current.likely = heard
        }
        return block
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
    wc.ipc.on('guest:status', (event, id, value, src, ahead) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || current.youtube?.owns || !['line', 'waiting', 'missing', 'translating', 'ready', 'failed', 'chinese', 'listening', 'silence', 'speechError', 'live', 'awaitingAudio', 'restricted', 'lagging'].includes(value)) return
      if (!['live', 'awaitingAudio', 'lagging'].includes(value)) current.live = false
      if (!current.approved) {
        current.offer = undefined
        tab.player = undefined
        if (value === 'missing') {
          current.mediaSrc = typeof src === 'string' && src.length <= 2048 ? src : undefined
          if (current.inline?.buffer && tab.checks?.read.state === 'unknown') {
            tab.checks.read = checked('no', '播放器重新加载失败，或视频来源发生变化')
          }
          current.inline?.buffer?.close()
          current.inline = undefined
          tab.rebuffer &&= !!current.mediaSrc && current.mediaSrc === current.candidate?.url
          tab.mismatch ||= !!tab.inline || !!tab.checking
          tab.inline = tab.checking = false
          updateOffer(page)
        } else {
          tab.candidate = undefined
          tab.rebuffer = false
        }
      }
      tab.futureLines = ['ready','silence'].includes(value) && Number.isInteger(ahead) && ahead > 0 && ahead <= 512 ? ahead : undefined
      tab.subtitleStatus = value
      publish()
    })
    wc.ipc.handle('guest:translate', async (event, id, generation, text, language) => {
      const current = currentSession(event.senderFrame, id)
      if (!current || current.youtube?.owns || current.generation !== generation || current.pending || tab.workflow?.stage === 'done' || tab.mode !== 'bilingual' ||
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
      if (resumeWatch && value) {
        const { id, mode } = resumeWatch
        resumeWatch = undefined
        if (page === active && !subtitles && id === watchId(wc.getURL())) setSubtitles(mode)
      }
      if (subtitles?.page === page) subtitles.youtube?.move()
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

  async function openFile(task?: Tab['launch'], language: Tab['language'] = 'auto') {
    try {
      const file = task === 'demo' && demoPath ? await localFile(demoPath) : await chooseFile(window)
      if (!file || window.isDestroyed()) return
      if (active.view || active.tab.settings) newTab()
      active.tab.launch = task
      active.tab.language = language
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
      page.tab.workflow = undefined
      page.tab.imported = basename(path)
      const vtt = formatCaptions(rows, { mode: 'original', format: 'vtt', clips: [] })
      page.view?.webContents.send('guest:import', vtt)
      setSubtitles('bilingual')
    } catch {
      if (!window.isDestroyed()) dialog.showErrorBox('无法导入字幕', '请选择与当前视频时长匹配的 UTF-8 SRT 或 WebVTT 文件，最多 1 MiB、2000 句，每句最多 500 字。')
    }
  }

  async function reloadPlayer() {
    const current = subtitles
    const { tab, view, observed } = active
    if (!view || !current || current.page !== active || !tab.rebuffer || tab.subtitleStatus !== 'missing' ||
      current.candidate?.kind !== 'mixed' || current.mediaSrc !== current.candidate.url || current.inline || current.approved) return
    const video = observed?.get(current.mediaSrc)?.public
    if (!video) return
    const revision = current.generation
    tab.rebuffer = tab.mismatch = false
    tab.inline = true
    tab.subtitleStatus = 'listening'
    const checks = tab.checks ??= initialChecks()
    checks.read = checked('unknown', '正在等当前播放器重新缓冲')
    publish()
    try {
      const buffer = playerBuffer(view.webContents, video)
      current.inline = { kind: 'mixed', url: video.url, buffer }
      await buffer.prepare()
      if (subtitles !== current || current.generation !== revision || current.inline?.buffer !== buffer) {
        buffer.close()
        if (subtitles !== current || current.inline?.buffer !== buffer) return
        throw Error('Player changed')
      }
      view.webContents.send('guest:rebuffer', current.session, revision, video.url)
    } catch {
      if (subtitles !== current) return
      current.inline?.buffer?.close()
      current.inline = undefined
      tab.inline = false
      tab.mismatch = true
      tab.subtitleStatus = 'missing'
      reportMediaFailure(tab, new MediaFailure('read', '无法启用播放器缓冲读取'))
    }
  }

  function command(cmd: Command) {
    if (cmd.action === 'openComfyStudio') {
      if (!studio.busy && !videoController && !videoBlocked() && !active.view && !active.tab.settings && !active.tab.browser) {
        releaseInferenceModels()
        studio.open(cmd.profile)
      }
      return
    }
    if (cmd.action === 'closeComfyStudio') { void studio.close(); return }
    if (cmd.action === 'freeComfyStudio') { void studio.release(); return }
    if (cmd.action === 'comfyStudioFiles') { void studio.showFiles(); return }
    if (studio.state) return
    const wc = active.view?.webContents
    if (batch?.page === active && ['language','subtitles','editor','importCaptions','removeCaptions','reload'].includes(cmd.action)) return
    switch (cmd.action) {
      case 'videoStatus': creation = checkCreation(); videoUnavailable = videoReadiness(); publish(); break
      case 'createClip':
        if (videoController || videoBlocked() || active.view || active.tab.settings || active.tab.browser) break
        creation = checkCreation()
        if (creation[cmd.creation.mode]) { publish(); break }
        videoTask = startVideo(cmd.creation).finally(() => { videoTask = undefined })
        break
      case 'generateVideo':
        if (videoController || videoBlocked() || active.view || active.tab.settings || active.tab.browser) break
        videoUnavailable = videoReadiness()
        if (videoUnavailable) { publish(); break }
        videoTask = startVideo(cmd.prompt.trim()).finally(() => { videoTask = undefined })
        break
      case 'cancelGeneration':
        if (videoController && videoJob && !videoController.signal.aborted) {
          videoJob = { id: videoJob.id, phase: 'cancelling' }
          videoController.abort()
          publish()
        }
        break
      case 'browser':
        if (active.view || active.tab.settings) newTab()
        active.tab.browser = true
        publish()
        break
      case 'cancelWorkflow': if (batch?.page === active) batch.controller.abort(); break
      case 'runWorkflow': void translateFile(active); break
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
          active.imported = active.tab.imported = active.tab.workflow = undefined
          wc?.send('guest:import', '')
          publish()
        }
        break
      case 'demo': if (demo) void openFile('demo'); break
      case 'launch': if (cmd.task !== 'comfy' || (comfy && !batch && !saving)) void openFile(cmd.task, cmd.language); break
      case 'editor':
        if (active.file && cmd.id === active.tab.id && active.tab.media?.duration) {
          active.tab.editor = cmd.open ? 'srt' : undefined
          layout()
          publish()
        }
        break
      case 'login': {
        if (cmd.id !== active.tab.id || fullscreen) break
        if (active.tab.login) active.tab.login = undefined
        else {
          const origin = loginOrigin()
          if (!origin) break
          active.tab.login = { origin, saved: settings.logins.has(origin), available: settings.logins.available() }
        }
        layout()
        publish()
        break
      }
      case 'panel':
        if (wc && (active.tab.media || active.tab.panel)) {
          active.tab.panel = !!active.tab.login || !!active.tab.editor || !active.tab.panel
          active.tab.login = undefined
          active.tab.editor = undefined
          layout()
          publish()
        }
        break
      case 'seek':
        if (active.file && (active.tab.editor || (active.tab.workflow?.stage === 'done' && active.imported?.some(row => row.startMs === cmd.startMs))) && cmd.id === active.tab.id && cmd.startMs < (active.tab.media?.duration ?? 0) * 1000) {
          wc?.send('guest:clip-seek', cmd.startMs)
        } else if (subtitles?.page === active && cmd.id === active.tab.id && (active.imported ?? active.tab.rows)?.some(row => row.startMs === cmd.startMs)) {
          wc?.send('guest:seek', subtitles.session, subtitles.generation, cmd.startMs)
        }
        break
      case 'local': void openFile(); break
      case 'rebuffer': void reloadPlayer(); break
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
        else if (current.offer && active.observed?.has(current.offer) && active.tab.subtitleStatus === 'missing') {
          current.approved = current.offer
          active.tab.player = 'opening'
          wc?.send('guest:player', current.session, current.offer)
          publish()
        }
        break
      }
      case 'live':
        if (!blockForGeneration() && subtitles?.page === active && active.tab.subtitleStatus === 'missing' && active.tab.media && !active.file) {
          active.tab.mode = 'bilingual'
          recognizer.prepare()
          if (!settings.remoteHost) translator.prepare()
          active.tab.mismatch = false
          subtitles.live = true
          if (window.isFocused()) wc?.focus()
          wc?.send('guest:live', subtitles.session, subtitles.generation)
        }
        break
      case 'playNow': if (subtitles?.page === active && active.tab.buffering) wc?.send('guest:playNow', subtitles.session); break
      case 'language': {
        const tab = active.tab
        if (tab.language === cmd.language) break
        tab.language = cmd.language
        if (subtitles?.page === active && subtitles.youtube?.owns) {
          subtitles.youtube.changeLanguage()
          wc?.send('guest:language', subtitles.session, cmd.language)
          publish()
          break
        }
        // A new session would revoke the user's live capture or original-player approval.
        if (subtitles?.page === active && (subtitles.live || subtitles.inline || subtitles.approved || tab.subtitleStatus === 'missing')) {
          tab.rows = undefined
          tab.detected = subtitles.likely = undefined
          if (window.isFocused()) wc?.focus()
          wc?.send('guest:language', subtitles.session, cmd.language)
          publish()
        } else if (tab.mode !== 'off') setSubtitles(tab.mode)
        else publish()
        break
      }
      case 'subtitles':
        if (cmd.mode !== 'off' && !active.file && active.tab.media && window.isFocused()) wc?.focus()
        if (subtitles?.page === active && (active.tab.speech || subtitles.youtube?.owns) && cmd.mode !== 'off' &&
          cmd.mode !== active.tab.mode && active.tab.subtitleStatus !== 'speechError') {
          active.tab.mode = cmd.mode
          wc?.send('guest:display', subtitles.session, cmd.mode)
          subtitles.youtube?.move()
          publish()
        } else setSubtitles(cmd.mode)
        break
      case 'open': {
        const url = address(cmd.url)
        if (url && active.file) newTab()
        if (url) open(url)
        break
      }
      case 'home': {
        const home = pages.find(p => !p.view && !p.tab.settings && !p.tab.browser)
        if (home) select(home)
        else if (!wc && active.tab.browser) { active.tab.browser = false; publish() }
        else newTab()
        break
      }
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
      case 'reload':
        if (active.tab.error) open(active.tab.url)
        else if (active.tab.workflow?.stage !== 'done') wc?.reload()
        break
      case 'exitFullscreen': leaveFullscreen(); break
    }
  }

  function bindShortcuts(wc: WebContents) {
    wc.on('before-input-event', (event, key) => {
      if (studio.state || key.type !== 'keyDown' || key.isAutoRepeat || key.alt || key.meta) return
      const name = key.key.toLowerCase()
      if (name === 'escape' && fullscreen) leaveFullscreen()
      else if (!key.control) return
      else if (name === 'o') void openFile()
      else if (name === 't') newTab()
      else if (name === 'w') command({ action: 'close', id: active.tab.id })
      else if (name === 'l') {
        leaveFullscreen()
        if (active.file || active.tab.settings || !active.view) command({ action: 'browser' })
        shell.focus()
        shell.send('browser:focus-address')
      }
      else if (name === 'r') command({ action: 'reload' })
      else return
      event.preventDefault()
    })
  }

  const settings = settingsStore(window)
  const assets = settings.cast
  let cast = assets.saved()
  function trusted(event: IpcMainEvent | Electron.IpcMainInvokeEvent) {
    return event.sender === shell && event.senderFrame === shell.mainFrame
  }
  function loginOrigin() {
    const { frame, view, file, tab } = active
    if (!view || file || !frame || frame.isDestroyed() || frame !== view.webContents.mainFrame ||
      view.webContents.session !== web || tab.error || view.webContents.isLoadingMainFrame()) return
    const url = URL.parse(frame.url)
    if (url?.protocol === 'https:' && url.origin === frame.origin && url.href === tab.url && webUrl(url.href)) return url.origin
  }
  ipcMain.handle('browser:site-login', async (event, id, origin, request: LoginAction): Promise<LoginResult> => {
    const { tab, frame } = active
    if (!trusted(event) || fullscreen || !frame || !tab.login || tab.id !== id || tab.login.origin !== origin ||
      loginOrigin() !== origin || !request) return 'unavailable'
    try {
      if (request.action === 'remove') {
        settings.logins.remove(origin)
        tab.login.saved = false
        publish()
        return 'removed'
      }
      if (request.action === 'save') {
        settings.logins.save(origin, request.username, request.password)
        tab.login.saved = true
        publish()
      } else if (request.action !== 'fill') return 'unavailable'
      const entry = settings.logins.read(origin)
      if (!entry) return 'unavailable'
      const { port1, port2 } = new MessageChannelMain()
      return await new Promise<LoginResult>(resolve => {
        const timer = setTimeout(() => finish('noForm'), 2000)
        function finish(value: LoginResult) { clearTimeout(timer); port1.close(); resolve(value) }
        port1.once('message', ({data}) => finish(data === 'filled' || data === 'username' ? data : 'noForm'))
        port1.start()
        frame.postMessage('guest:fill-login', { origin, ...entry }, [port2])
      })
    } catch { return 'unavailable' }
  })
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
    const bytes = url && page.observed?.get(url)?.bytes
    if (!trusted(event) || saving || !url || subtitles?.page !== page || page.tab.id !== id || page.tab.player !== 'playing' ||
      !page.tab.canSave || !bytes) return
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
    if (!trusted(event) || saving || batch || !file || page.tab.id !== id || !validExport(options, duration) || blockForGeneration()) return
    const controller = new AbortController()
    saving = controller
    const language = page.tab.language
    const cache = new Map(subtitles?.page === page ? completed : [])
    const raw = new Map(page.raw)
    const imported = page.imported?.map(row => ({ ...row }))
    if (imported && page.tab.workflow?.stage !== 'done' && subtitles?.page === page) {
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
  let planning: AbortController | undefined
  window.once('closed', () => planning?.abort())
  ipcMain.handle('generation:story', async (event, brief: unknown) => {
    if (!trusted(event) || !validBrief(brief, settings.remoteHost) || active.view || active.tab.settings ||
        active.tab.browser || videoController || studio.state || planning) return null
    planning = new AbortController()
    try {
      return await planStory(brief, AbortSignal.any([planning.signal, AbortSignal.timeout(90_000)]))
    } catch { return null }
    finally { planning = undefined }
  })
  ipcMain.handle('generation:remember', (event, id, keep) => {
    if (!trusted(event) || active.view || active.tab.settings || active.tab.browser || videoController || studio.state ||
        typeof id !== 'string' || typeof keep !== 'boolean') return '无法更新角色。'
    try {
      cast = assets.remember(id, keep)
      publish()
      return ''
    } catch (error) { return error instanceof CreationError ? error.message : '无法更新角色。' }
  })
  ipcMain.handle('generation:asset', async (event, kind: unknown) => {
    if (!trusted(event) || (kind !== 'source' && kind !== 'photo') || active.view || active.tab.settings ||
      active.tab.browser || videoController || studio.state) return null
    const video = kind === 'source'
    try {
      const { filePaths } = await dialog.showOpenDialog(window, {
        title: video ? '选择动作样片' : '选择角色参考图', properties: ['openFile'],
        filters: [{ name: video ? '本地视频' : '本地照片', extensions: video ? ['mp4', 'mov', 'webm', 'mkv'] : ['jpg', 'jpeg', 'png', 'webp'] }]
      })
      if (!filePaths[0]) return null
      return await assets.select(kind, filePaths[0])
    } catch (error) {
      return error instanceof CreationError ? error.message : '无法读取所选素材。'
    }
  })
  ipcMain.handle('generation:preview', (event, id: unknown) => {
    if (!trusted(event) || videoJob?.id !== id || !videoResult) return null
    return Uint8Array.from(videoResult)
  })
  ipcMain.handle('generation:save', async (event, id: unknown) => {
    if (!trusted(event) || videoJob?.id !== id || !videoResult) return 'failed'
    const bytes = videoResult
    try {
      const { filePath } = await dialog.showSaveDialog(window, {
        title: '保存生成的视频', defaultPath: 'HearClear-Wan.mp4', filters: [{ name: 'MP4', extensions: ['mp4'] }]
      })
      if (!filePath) return 'cancelled'
      if (!filePath.toLowerCase().endsWith('.mp4') || filePath.startsWith('\\\\')) return 'failed'
      await saveGeneratedVideo(filePath, bytes)
      return 'saved'
    } catch { return 'failed' }
  })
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
    if (saving || batch) throw Error('Local job active')
    planning?.abort()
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
    if (testing || videoController || studio.busy) throw Error('Local job active')
    testing = new AbortController()
    publish()
    try {
      const result = await translate('Please check your access token.', testing.signal)
      if (!/\p{Script=Han}/u.test(result)) throw Error('Expected Chinese text')
      return result
    } finally { testing = undefined; publish() }
  })
  ipcMain.on('browser:ready', event => { if (trusted(event)) { ready = true; sentTimeline = undefined; publish() } })
  ipcMain.on('browser:command', (event, cmd: unknown) => {
    if (trusted(event) && isCommand(cmd)) command(cmd)
  })
  newTab()
  void hardware().then(value => { device = value; publish() })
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
  batchTranslator.unload()
})
app.setName('HearClear')
void app.whenReady().then(createBrowser)
