import { modelFiles } from '../shared/terms.mjs'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const host = '127.0.0.1'

export async function verify(file: string | undefined, expected: string | string[], signal: AbortSignal) {
  if (!file || !isAbsolute(file)) throw Error('Missing model configuration')
  const hash = createHash('sha256')
  for await (const data of createReadStream(file, { signal })) hash.update(data)
  if (![expected].flat().includes(hash.digest('hex'))) throw Error('Invalid model checksum')
  return file
}

async function freePort() {
  const reserved = createServer()
  return new Promise<number>((resolve, reject) => {
    reserved.once('error', reject)
    reserved.listen(0, host, () => {
      const addr = reserved.address()
      reserved.close(() => typeof addr === 'object' && addr ? resolve(addr.port) : reject(Error('No loopback port')))
    })
  })
}

export class ModelRuntime {
  port = 0
  cuda = false
  private gpuFailed = false
  get fallback() { return this.gpuFailed }
  private warmed = false
  private child?: ChildProcess
  private starting?: Promise<void>
  private startup?: AbortController
  private idle?: NodeJS.Timeout
  private key = ''
  private url = ''
  private readonly kind: 'speech' | 'translation'
  private readonly gpuTranslation: boolean
  constructor(kind: 'speech' | 'translation', gpuTranslation = false) {
    this.kind = kind
    this.gpuTranslation = gpuTranslation
  }

  resetBackend() {
    this.unload()
    this.gpuFailed = false
  }

  unload() {
    clearTimeout(this.idle)
    this.startup?.abort()
    this.startup = undefined
    this.child?.kill()
    this.child = undefined
    this.starting = undefined
    this.port = 0
    this.key = this.url = ''
    this.cuda = this.warmed = false
  }

  private async start(signal: AbortSignal) {
    const speech = this.kind === 'speech'
    const gpu = this.gpuTranslation && !this.gpuFailed
    const binary = speech ? process.env.HEARCLEAR_WHISPER_SERVER : gpu ? process.env.HEARCLEAR_LLAMA_CUDA : process.env.HEARCLEAR_LLAMA_SERVER
    if (!binary || !isAbsolute(binary)) throw Error('Missing runtime')
    const key = randomBytes(32).toString('hex')
    // Whisper has no bearer auth. Its random request prefix protects all routes, including /load.
    const prefix = speech ? `/${key}` : ''
    const cpu = this.gpuFailed || process.env.HEARCLEAR_CPU === '1'
    const args = speech ? [
      '-m', await verify(process.env.HEARCLEAR_WHISPER_MODEL, process.env.HEARCLEAR_WHISPER_MODEL === process.env.HEARCLEAR_WHISPER_TURBO ? modelFiles.turbo.sha : modelFiles.small.sha, signal),
      ...(cpu ? ['-ng'] : []),
      '--vad', '--vad-model', await verify(process.env.HEARCLEAR_VAD, '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987', signal),
      '--request-path', prefix, '-vp', '230', '-bs', process.env.HEARCLEAR_WHISPER_MODEL === process.env.HEARCLEAR_WHISPER_TURBO ? '5' : '1',
      '-bo', '1', '-nf', '--threads', '4'
    ] : [
      '-m', await verify(process.env.HEARCLEAR_MODEL, 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942', signal),
      '--offline', '--no-webui', '--no-slots', '--parallel', '1', '--ctx-size', '2048', '--threads', '6',
      ...(gpu ? ['--verbosity', '4', '--n-gpu-layers', '99', '--batch-size', '256', '--ubatch-size', '128'] : ['--log-disable'])
    ]
    const cache = process.env.HEARCLEAR_CUDA_CACHE || join(process.env.LOCALAPPDATA || homedir(), 'HearClear', 'cuda')
    if (speech || gpu) await mkdir(cache, { recursive: true })
    const port = await freePort()
    signal.throwIfAborted()
    this.port = port
    this.key = key
    this.url = `http://${host}:${port}${prefix}`
    const server = spawn(binary, [...args, '--host', host, '--port', String(port)], {
      windowsHide: true, stdio: ['ignore', 'ignore', speech || gpu ? 'pipe' : 'ignore'],
      env: { SystemRoot: process.env.SystemRoot, ...(!speech && { LLAMA_API_KEY: key }),
        ...((speech || gpu) && { CUDA_CACHE_PATH: cache, CUDA_CACHE_MAXSIZE: '536870912', TEMP: process.env.TEMP }) }
    })
    this.child = server
    server.stderr?.on('data', (data: Buffer) => {
      if (server !== this.child || cpu) return
      const message = data.toString()
      if (/CUDA[^\n]*(?:out of memory|failed to allocate|initialization error|failed to initialize|driver version is insufficient)|cudaMalloc[^\n]*failed/i.test(message)) {
        this.gpuFailed = true
        this.unload()
      } else if (/using CUDA\d+ backend|CUDA\d+\s+(?:compute|model) buffer|offloaded [1-9]\d*\/\d+ layers to GPU/i.test(message)) this.cuda = true
    })
    const exited = () => { if (this.child === server) this.unload() }
    server.once('error', exited)
    server.once('exit', exited)
    while (this.child === server) {
      signal.throwIfAborted()
      const response = await fetch(`${this.url}/health`, { signal, redirect: 'error' }).catch(() => null)
      await response?.body?.cancel()
      if (response?.ok && this.child === server) return
      await delay(80, undefined, { signal })
    }
    throw Error('Model process stopped')
  }

  private previous: Promise<void> = Promise.resolve()

  post(body: FormData | string | null, cancel: AbortSignal) {
    const task = this.previous.then(async () => {
      const wasFallback = this.gpuFailed
      try { return await this.infer(body, cancel) }
      catch (error) {
        if (this.gpuTranslation && !wasFallback && !cancel.aborted) {
          this.gpuFailed = true
          this.unload()
        }
        if (wasFallback || !this.gpuFailed || cancel.aborted) throw error
        return this.infer(body, cancel)
      }
    })
    this.previous = task.then(() => {}, () => {})
    return task
  }

  prepare(signal = new AbortController().signal) {
    void this.post(null, signal).catch(() => {})
  }

  private async infer(body: FormData | string | null, cancel: AbortSignal) {
    cancel.throwIfAborted()
    clearTimeout(this.idle)
    try {
      // A seek cancels the sentence, not the shared cold start.
      if (!this.starting) {
        const controller = new AbortController()
        this.startup = controller
        // The first CUDA translation startup compiles kernels and can take over 30 seconds.
        const timeout = this.gpuTranslation && !this.gpuFailed ? 60000 : 10000
        this.starting = this.start(AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)])).catch(error => {
          if (this.startup === controller) this.unload()
          throw error
        })
      }
      await this.starting
      if (body === null) return
      cancel.throwIfAborted()
      const speech = this.kind === 'speech'
      // CUDA may compile kernels on the first inference. Playback has its own 10s deadline.
      const timeout = (speech || (this.gpuTranslation && !this.gpuFailed)) && !this.warmed ? 45000 : 8000
      const response = await fetch(this.url + (speech ? '/inference' : '/v1/chat/completions'), {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([cancel, AbortSignal.timeout(timeout)]),
        headers: speech ? {} : { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' }, body
      })
      if (!response.ok) throw Error('Local inference failed')
      const result = await response.json()
      this.warmed = true
      return result
    } finally {
      clearTimeout(this.idle)
      this.idle = setTimeout(() => this.unload(), 120000)
      this.idle.unref()
    }
  }
}
