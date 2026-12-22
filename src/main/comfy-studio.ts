import { app, session, shell, WebContentsView, type BrowserWindow } from 'electron'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { request } from 'node:http'
import { freemem } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { ComfyStudioProfile, ComfyStudioState } from '../shared/browser'
import { comfyPaths, hardware } from './workflow'

const MiB = 1024 ** 2
const cookieName = 'hearclear_studio'
const validNodeName = (name: unknown): name is string => typeof name === 'string' && /^[a-zA-Z0-9_. -]{1,80}$/.test(name)
export const comfyStudioBarHeight = 48

function localRequest(origin: string, token: string, route: 'status' | 'release' | 'shutdown') {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(`${origin}/hearclear/${route}`, {
      method: route === 'status' ? 'GET' : 'POST', headers: { 'X-HearClear-Studio': token }, signal: AbortSignal.timeout(3000)
    }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => {
        body += chunk
        if (body.length > 1024) req.destroy(Error('Unexpected ComfyUI status response'))
      })
      response.once('error', reject)
      response.once('end', () => resolve({ status: response.statusCode ?? 0, body }))
    })
    req.once('error', reject)
    req.end()
  })
}

export function createComfyStudio(window: BrowserWindow, changed: () => void) {
  const workspace = join(app.getPath('userData'), 'comfy-studio')
  const profile = session.fromPartition('persist:hearclear-comfy-studio')
  let state: ComfyStudioState | undefined
  let run: { controller: AbortController; done: Promise<void> } | undefined
  let view: WebContentsView | undefined
  let endpoint: { origin: string; token: string } | undefined
  let updating = false

  const sameOrigin = (url: string) => !!endpoint && URL.parse(url)?.origin === endpoint.origin
  function permitted(url: string) {
    if (!endpoint) return false
    const parsed = URL.parse(url)
    return !!parsed && (sameOrigin(url) || parsed.origin === endpoint.origin.replace('http:', 'ws:') || parsed.protocol === 'data:')
  }
  profile.setPermissionCheckHandler(() => false)
  profile.setPermissionRequestHandler((_contents, _name, respond) => respond(false))
  profile.webRequest.onBeforeRequest((details, respond) => respond({ cancel: !permitted(details.url) }))
  profile.on('will-download', (event, item, contents) => {
    if (contents !== view?.webContents || !item.getURLChain().every(sameOrigin)) event.preventDefault()
    else item.setSaveDialogOptions({ title: '保存 ComfyUI 文件' })
  })

  function set(next?: ComfyStudioState) {
    state = next
    changed()
  }

  function layout() {
    if (!view || window.isDestroyed()) return
    const [width, height] = window.getContentSize()
    view.setBounds({ x: 0, y: comfyStudioBarHeight, width, height: Math.max(0, height - comfyStudioBarHeight) })
  }

  async function status() {
    if (!endpoint || state?.phase !== 'ready' || updating) return
    updating = true
    const current = endpoint
    try {
      const [gpu, queue] = await Promise.all([hardware(), localRequest(current.origin, current.token, 'status')])
      if (endpoint !== current || state?.phase !== 'ready') return
      if (queue.status !== 200) throw Error('ComfyUI status unavailable')
      const { running, pending, commitFree, node } = JSON.parse(queue.body)
      if (![running, pending].every(value => Number.isInteger(value) && value >= 0 && value <= 8)) return
      set({ ...state, gpu, ramFree: Math.floor(freemem() / MiB), commitFree: Number.isSafeInteger(commitFree) ? commitFree : undefined,
        node: validNodeName(node) ? node : undefined, running, pending, connected: true, notice: running || pending ? undefined : state.notice })
    } catch {
      if (endpoint === current && state?.phase === 'ready') set({ ...state, connected: false })
    } finally { updating = false }
  }

  async function openWorker(mode: ComfyStudioProfile, signal: AbortSignal) {
    const paths = comfyPaths('hearclear_comfy_studio.py')
    if (!paths) { set({ phase: 'failed', profile: mode, reason: '未找到便携版 ComfyUI 或官方前端运行环境。' }); return }
    let child: ReturnType<typeof spawn> | undefined
    let exited: Promise<unknown> | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let reason = ''
    let memoryPressure = ''
    try {
      const gpu = await hardware()
      signal.throwIfAborted()
      if (freemem() < 2 * 1024 * MiB) throw Error('可用系统内存不足 2 GiB。释放内存后可以重新打开。')
      if (gpu && gpu.free < 1536) throw Error('可用显存不足 1.5 GiB。请等待其他 GPU 任务结束后重试。')
      await mkdir(workspace, { recursive: true })
      await profile.setProxy({ mode: 'direct' })
      signal.throwIfAborted()
      const token = randomBytes(32).toString('hex')
      child = spawn(paths.python, ['-I', '-B', '-u', paths.worker, paths.engine, workspace, mode], {
        cwd: workspace, windowsHide: true, signal, stdio: ['pipe', 'pipe', 'ignore'],
        env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
          HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', OMP_NUM_THREADS: '4', MKL_NUM_THREADS: '4' }
      })
      exited = new Promise(resolve => child!.once('close', resolve))
      child.on('error', () => {})
      child.stdin?.on('error', () => {})
      const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })
      const startup = AbortSignal.any([signal, AbortSignal.timeout(90_000)])
      const origin = await new Promise<string>((resolve, reject) => {
        function abort() { reject(Error('ComfyUI 启动超时。请检查 Python、模型目录和本机资源。')) }
        if (startup.aborted) abort()
        startup.addEventListener('abort', abort, { once: true })
        void exited!.then(() => reject(Error('本地 ComfyUI 进程在启动时退出。请检查便携版运行环境。')))
        lines.on('line', line => {
          if (line.length > 384) return
          try {
            const { phase, port, ramFree, commitFree, node } = JSON.parse(line)
            if (phase === 'memory') {
              const detail = [Number.isSafeInteger(ramFree) && `空闲物理内存 ${ramFree} MiB`,
                Number.isSafeInteger(commitFree) && `内存提交余量 ${commitFree} MiB`].filter(Boolean).join('，')
              const operation = validNodeName(node) ? `运行 ${node} 时` : '运行任务时'
              memoryPressure = `${operation}触发系统内存保护${detail ? `（${detail}）` : ''}。释放系统内存后可以重新启动工作台。`
            }
            if (phase === 'ready' && Number.isInteger(port) && port >= 1024 && port <= 65535) resolve(`http://127.0.0.1:${port}`)
          } catch { /* Native logs are not workspace messages. */ }
        })
        child!.stdin?.write(`${token}\n`)
      })
      signal.throwIfAborted()
      endpoint = { origin, token }
      await profile.cookies.set({ url: origin, name: cookieName, value: token, httpOnly: true, sameSite: 'strict' })
      signal.throwIfAborted()
      view = new WebContentsView({ webPreferences: { session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false } })
      const contents = view.webContents
      view.setVisible(false)
      view.setBackgroundColor('#16191f')
      window.contentView.addChildView(view)
      layout()
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      contents.on('will-attach-webview', event => event.preventDefault())
      contents.on('will-navigate', (event, url) => { if (!sameOrigin(url)) event.preventDefault() })
      contents.on('will-redirect', (event, url) => { if (!sameOrigin(url)) event.preventDefault() })
      contents.once('render-process-gone', () => child?.kill())
      await contents.loadURL(origin)
      signal.throwIfAborted()
      view.setVisible(true)
      contents.focus()
      set({ phase: 'ready', profile: mode, gpu, ramFree: Math.floor(freemem() / MiB), running: 0, pending: 0, connected: true })
      timer = setInterval(() => void status(), 3000)
      void status()
      await exited
      if (!signal.aborted && state?.phase !== 'stopping') reason = memoryPressure || '本地 ComfyUI 进程已退出。保存过的工作流和输出仍在本机。'
    } catch (error) {
      if (!signal.aborted) reason = error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)
        ? error.message : '无法打开 ComfyUI 工作区。请检查便携版运行环境和本机资源。'
    } finally {
      clearInterval(timer)
      if (view) {
        if (!window.isDestroyed()) window.contentView.removeChildView(view)
        if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false })
        view = undefined
      }
      child?.kill()
      await exited
      const current = endpoint
      endpoint = undefined
      if (current) await profile.cookies.remove(current.origin, cookieName).catch(() => {})
      if (!window.isDestroyed()) window.webContents.focus()
      set(!signal.aborted && reason ? { phase: 'failed', profile: mode, reason, stoppedForMemory: Boolean(memoryPressure) } : undefined)
    }
  }

  function open(mode: ComfyStudioProfile) {
    if (run) return
    const controller = new AbortController()
    set({ phase: 'starting', profile: mode })
    run = { controller, done: openWorker(mode, controller.signal).finally(() => { run = undefined; changed() }) }
  }

  function close() {
    if (!run) { set(); return }
    const currentRun = run
    if (!state || state.phase === 'stopping') return currentRun.done
    const current = state.phase === 'ready' ? endpoint : undefined
    set({ phase: 'stopping', profile: state.profile })
    if (!current) { currentRun.controller.abort(); return currentRun.done }
    const timeout = setTimeout(() => currentRun.controller.abort(), 6000)
    void localRequest(current.origin, current.token, 'shutdown').then(reply => {
      if (reply.status !== 204) currentRun.controller.abort()
    }, () => currentRun.controller.abort())
    return currentRun.done.finally(() => clearTimeout(timeout))
  }

  async function release() {
    const current = endpoint
    if (!current || state?.phase !== 'ready' || state.running || state.pending) return
    try {
      const reply = await localRequest(current.origin, current.token, 'release')
      if (state?.phase === 'ready' && endpoint === current) set({ ...state, notice: reply.status === 204
        ? '已请求释放闲置模型' : '等待队列结束后释放模型' })
      void status()
    } catch {
      if (state?.phase === 'ready' && endpoint === current) set({ ...state, notice: '暂时无法连接本地引擎' })
    }
  }

  async function showFiles() {
    if (state?.phase !== 'ready') return
    await shell.openPath(join(workspace, 'output'))
  }

  return { open, close, layout, release, showFiles, get state() { return state }, get busy() { return !!run } }
}
