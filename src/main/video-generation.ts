import { app } from 'electron'
import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { statSync } from 'node:fs'
import { link, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { freemem } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { comfyPaths, hardware } from './workflow'

const weights = [
  ['diffusion', 'diffusion_models', 'wan2.1_t2v_1.3B_fp16.safetensors', 2838303560],
  ['text', 'text_encoders', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', 6735906897],
  ['vae', 'vae', 'wan_2.1_vae.safetensors', 253815318]
] as const
const MiB = 1024 ** 2
export const videoPreset = { width: 384, height: 224, frames: 33, fps: 16, steps: 20 }
export type VideoProgress = { phase: 'text' | 'sample' | 'decode' | 'encode'; step?: number }

export function videoReadiness() {
  const paths = comfyPaths('hearclear_generate.py')
  if (!paths) return '未找到便携版 ComfyUI 运行环境。'
  try {
    if (weights.every(([, folder, name, size]) => {
      const info = statSync(join(paths.engine, 'models', folder, name), { throwIfNoEntry: false })
      return info?.isFile() && info.size === size
    })) return ''
  } catch { return '无法读取 Wan 2.1 权重。请检查 ComfyUI 的 models 目录。' }
  return 'Wan 2.1 权重缺失或下载未完成。请检查 ComfyUI 的 models 目录。'
}

class GenerationError extends Error {}

export function videoError(error: unknown) {
  return error instanceof GenerationError ? error.message : '生成失败。请检查便携版 ComfyUI、模型文件和可用磁盘空间。'
}

export async function generateVideo(prompt: string, cancel: AbortSignal, progress: (state: VideoProgress) => void) {
  const paths = comfyPaths('hearclear_generate.py')
  const unavailable = videoReadiness()
  if (!paths || unavailable) throw new GenerationError(unavailable)
  const device = await hardware()
  cancel.throwIfAborted()
  if (device && device.free < 3000) throw new GenerationError('空闲显存不足 3 GB。请释放其他 GPU 任务后重试。')
  if (freemem() < 4 * 1024 ** 3) throw new GenerationError('可用系统内存不足 4 GB。请关闭占用内存的应用后重试。')

  const seed = randomInt(2 ** 32)
  const { width, height, frames, fps, steps } = videoPreset
  const directory = await mkdtemp(join(app.getPath('temp'), 'hc-generate-'))
  const output = join(directory, 'video.mp4')
  const timeout = AbortSignal.timeout(30 * 60_000)
  const signal = AbortSignal.any([cancel, timeout])
  try {
    signal.throwIfAborted()
    const child = spawn(paths.python, ['-I', '-B', '-u', paths.worker, paths.engine, output], {
      cwd: directory, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
        HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', OMP_NUM_THREADS: '6', MKL_NUM_THREADS: '6' }
    })
    const done = new Promise<number | null>(resolve => child.once('close', resolve))
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let peakMiB = 0
    let failure = ''
    lines.on('line', line => {
      if (signal.aborted || line.length > 128) return
      try {
        const [phase, value] = JSON.parse(line)
        if (phase === 'text' || phase === 'decode' || phase === 'encode') progress({ phase })
        if (phase === 'sample' && Number.isInteger(value) && value >= 0 && value <= steps) progress({ phase, step: value })
        if (phase === 'done' && Number.isSafeInteger(value) && value > 0) peakMiB = value
        if (phase === 'memory') failure = '模型加载或推理时内存不足。请释放显存和系统内存后重试。'
        if (phase === 'cuda') failure = 'ComfyUI 无法使用 CUDA。请检查 NVIDIA 驱动与便携版 PyTorch。'
      } catch { /* Other runtime output is not a progress message. */ }
    })
    const models = Object.fromEntries(weights.map(([key, , filename]) => [key, filename]))
    child.stdin.end(JSON.stringify({ prompt, seed, models, preset: [width, height, frames, fps, steps] }) + '\n')
    const code = await done
    if (timeout.aborted && !cancel.aborted) throw new GenerationError('生成超过 30 分钟，已停止。')
    cancel.throwIfAborted()
    if (code !== 0 || !peakMiB) throw new GenerationError(failure || 'ComfyUI 未能生成视频。请检查模型与运行环境。')
    const info = await stat(output)
    if (!info.isFile() || info.size < 16 || info.size > 16 * MiB) throw new GenerationError('生成的视频大小异常。')
    const bytes = await readFile(output)
    if (bytes.toString('ascii', 4, 8) !== 'ftyp') throw new GenerationError('生成结果不是有效的 MP4 文件。')
    return { bytes, seed, peakMiB }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function saveGeneratedVideo(path: string, bytes: Uint8Array) {
  const directory = await mkdtemp(join(dirname(path), '.hc-video-'))
  try {
    const temporary = join(directory, 'video.mp4')
    await writeFile(temporary, bytes, { flag: 'wx' })
    await link(temporary, path)
  } finally { await rm(directory, { recursive: true, force: true, maxRetries: 3 }) }
}
