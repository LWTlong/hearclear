import { app } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { freemem } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import type { Tab, Workflow } from '../shared/browser'
import { blockMs } from '../shared/speech.mjs'
import { collect, type ExportOptions } from '../shared/export.mjs'
import { ModelRuntime } from './runtime'
import { recognize, recognizer, type SpeechCache } from './speech'
import { translate, translator as batchCPU } from './translator'
import type { LocalFile } from './local'

export async function hardware() {
  try {
    const binary = join(process.env.SystemRoot!, 'System32', 'nvidia-smi.exe')
    const { stdout } = await promisify(execFile)(binary, ['-i','0','--query-gpu=name,memory.total,memory.free','--format=csv,noheader,nounits'],
      { timeout: 4000, maxBuffer: 4096, windowsHide: true })
    const [name,total,free] = stdout.trim().split(/,\s*/)
    if (name && Number(total) > 0 && Number(free) >= 0) return { name, total: Number(total), free: Number(free) }
  } catch { /* CPU hosts have no NVIDIA management utility. */ }
}

export function comfyPaths(script = 'hearclear_workflow.py') {
  const root = process.env.HEARCLEAR_COMFY_HOME
  if (!root || !isAbsolute(root)) return
  const python = join(root, 'python_embeded', 'python.exe')
  const engine = join(root, 'ComfyUI')
  const worker = join(app.getAppPath(), 'resources', script)
  if ([python, worker, join(engine, 'execution.py')].every(p => existsSync(p))) return { python, engine, worker }
}

export const batchTranslator = new ModelRuntime('translation', true)

function startScheduler(paths: NonNullable<ReturnType<typeof comfyPaths>>) {
  const controller = new AbortController()
  const child = spawn(paths.python, ['-I', '-B', '-u', paths.worker, paths.engine], {
    signal: controller.signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: app.getAppPath(),
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TEMP,
      USERPROFILE: process.env.USERPROFILE, HF_HUB_OFFLINE: '1', OMP_NUM_THREADS: '1', MKL_NUM_THREADS: '1' }
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const stop = () => {
    if (controller.signal.aborted) return
    lines.close()
    controller.abort()
  }
  child.once('error', stop)
  child.once('exit', stop)
  child.stdin.on('error', stop)
  return { child, iterator: lines[Symbol.asyncIterator](), signal: controller.signal, stop }
}

let scheduler: ReturnType<typeof startScheduler> | undefined
let idle: NodeJS.Timeout | undefined
export function stopWorkflowWorker() {
  clearTimeout(idle)
  scheduler?.stop()
}
app.once('before-quit', stopWorkflowWorker)

export async function runWorkflow(file: LocalFile, duration: number, language: Tab['language'], raw: SpeechCache,
  cancel: AbortSignal, report: (state: Workflow) => void) {
  const paths = comfyPaths()
  if (!paths) throw Error('ComfyUI runtime unavailable')
  const began = performance.now()
  const total = Math.ceil(duration / blockMs)
  const device = await hardware()
  cancel.throwIfAborted()
  // CUDA translation used ~1.5 GiB on the RTX 2060. Reserve extra for Whisper only before it loads.
  const required = recognizer.cuda ? 2600 : 3900
  const overlap = process.env.HEARCLEAR_CPU !== '1'
  const available = process.env.HEARCLEAR_LLAMA_CUDA && existsSync(process.env.HEARCLEAR_LLAMA_CUDA)
  const gpu = overlap && available && (device?.free ?? 0) >= required
  const local = gpu ? batchTranslator : batchCPU
  clearTimeout(idle)
  if (!scheduler || scheduler.signal.aborted) scheduler = startScheduler(paths)
  const { child, iterator, stop, signal } = scheduler
  const cancelJob = () => {
    stop()
    if (gpu) local.unload()
  }
  cancel.addEventListener('abort', cancelJob, { once: true })
  let complete = false
  async function expect(op: string, index: number) {
    signal.throwIfAborted()
    const timeout = setTimeout(stop, 60000)
    try {
      const line = await iterator.next()
      if (line.done || line.value.length > 100) throw Error('Workflow stopped')
      const message = JSON.parse(line.value)
      if (!Array.isArray(message) || message.length !== 2 || message[0] !== op || message[1] !== index) throw Error('Invalid workflow step')
    } finally { clearTimeout(timeout) }
  }
  const ack = () => child.stdin.write('ok\n')
  const speech = (startMs: number) => recognize({ kind: 'local', file }, {
    src: file.url + 'video.mp4', alternate: '', startMs, durationMs: duration, language
  }, signal, false, raw)
  let ahead: ReturnType<typeof speech> | undefined
  const memo = new Map<string, string>()
  let translation: Workflow['translation']
  try {
    child.stdin.write(JSON.stringify([total,overlap])+'\n')
    if (gpu) local.resetBackend()
    recognizer.prepare(signal)
    local.prepare(signal)
    const options: ExportOptions = { format: 'vtt', mode: 'bilingual', clips: [{ startMs: 0, endMs: duration }] }
    const rows = await collect(options, duration, new Map(), async startMs => {
      const i = startMs / blockMs
      await expect('asr', i)
      const block = await (ahead ?? speech(startMs))
      ahead = undefined
      ack()
      if (overlap && i + 1 < total) {
        await expect('prefetch', i + 1)
        ahead = speech(startMs + blockMs)
        void ahead.catch(() => {})
        ack()
      }
      await expect('translate', i)
      const lang = block.language
      const segments = []
      for (const row of block.segments) {
        signal.throwIfAborted()
        const key = lang+'\n'+row.text
        const zh = memo.get(key) ?? await translate(row.text, signal, lang, local)
        translation = local.cuda ? 'cuda' : 'cpu'
        if (memo.size < 1000) memo.set(key,zh)
        segments.push({...row,zh})
      }
      ack()
      await expect('publish', i)
      signal.throwIfAborted()
      ack()
      report({ stage: 'running', done: i + 1, total, elapsed: Math.round(performance.now() - began),
        speech: block.backend, translation, reason: local.fallback ? '显卡翻译不可用，已切至 CPU' :
          overlap && available && device && !gpu ? '空闲显存不足，使用 CPU 翻译' : undefined })
      return {...block,segments}
    }, () => {})
    await expect('done', total)
    if (!rows.length) throw Error('No speech')
    complete = true
    return rows
  } finally {
    cancel.removeEventListener('abort', cancelJob)
    // Reuse Python imports briefly between files, but release the worker under memory pressure.
    if (complete && freemem() > 2 * 1024 ** 3) idle = setTimeout(stop, 30000)
    else stop()
    if (gpu) local.unload()
  }
}
