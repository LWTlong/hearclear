import { spawn } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { freemem, tmpdir } from 'node:os'
import { basename, extname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { creativeWeights, creationPlan, editArguments, shotIndices, validCreation, type Asset, type AssetType,
  type Creation, type CreationMode } from '../shared/creation.mts'
import type { VideoGeneration } from '../shared/browser'

type Engine = { python: string; engine: string; worker: string }
type Source = Asset & { path: string; size: number; modified: number }
type Progress = Omit<VideoGeneration, 'id'>
const MiB = 1024 ** 2
const formats = { source: ['.mp4', '.mov', '.webm', '.mkv'], photo: ['.jpg', '.jpeg', '.png', '.webp'] }
export class CreationError extends Error {}

// The renderer may refer only to a user selection. Never pass a renderer-supplied path to Python or FFmpeg.
export function assetShelf(db?: DatabaseSync) {
  const entries = new Map<string, Source>()
  const pinned = new Set<string>()
  db?.exec('CREATE TABLE IF NOT EXISTS creative_cast (id TEXT PRIMARY KEY, path TEXT UNIQUE, size INTEGER, modified REAL)')
  for (const row of db?.prepare('SELECT id, path, size, modified FROM creative_cast LIMIT 12').all() ?? []) {
    const { id, path, size, modified } = row
    if (typeof id !== 'string' || typeof path !== 'string' || typeof size !== 'number' || typeof modified !== 'number' ||
      !isAbsolute(path) || path.startsWith('\\\\') || !formats.photo.includes(extname(path).toLowerCase())) continue
    entries.set(id, { id, path, size, modified, kind: 'photo', name: basename(path) })
    pinned.add(id)
  }
  const saved = (): Asset[] => Array.from(pinned, id => ({ id, kind: 'photo', name: entries.get(id)!.name }))
  return {
    saved,
    remember(id: string, keep: boolean) {
      const entry = entries.get(id)
      if (!db || entry?.kind !== 'photo') throw new CreationError('请重新选择照片。')
      if (keep) {
        const duplicate = [...pinned].find(key => entries.get(key)?.path === entry.path)
        if (!duplicate && pinned.size >= 12) throw new CreationError('最多保留 12 个角色，请先移除不再使用的角色。')
        db.prepare('INSERT OR REPLACE INTO creative_cast VALUES (?, ?, ?, ?)').run(id, entry.path, entry.size, entry.modified)
        if (duplicate) pinned.delete(duplicate)
        pinned.add(id)
      } else {
        db.prepare('DELETE FROM creative_cast WHERE id=?').run(id)
        pinned.delete(id)
      }
      return saved()
    },
    async select(kind: AssetType, path: string): Promise<Asset> {
      if (!isAbsolute(path) || path.startsWith('\\\\') || !formats[kind].includes(extname(path).toLowerCase())) throw new CreationError('请选择本机视频或图片。')
      const info = await stat(path)
      if (!info.isFile() || !info.size || info.size > (kind === 'photo' ? 32 : 4096) * MiB) throw new CreationError('文件为空或过大。照片最多 32 MiB，视频最多 4 GiB。')
      const entry = { kind, id: randomUUID(), name: basename(path) }
      entries.set(entry.id, { ...entry, path, size: info.size, modified: info.mtimeMs })
      if (entries.size > 36) {
        const stale = [...entries.keys()].find(key => !pinned.has(key))
        if (stale) entries.delete(stale)
      }
      return entry
    },
    async resolve(kind: AssetType, id?: string) {
      if (!id) return
      const entry = entries.get(id)
      const info = entry && await stat(entry.path).catch(() => undefined)
      if (!entry || entry.kind !== kind || !info?.isFile() || info.size !== entry.size || info.mtimeMs !== entry.modified) {
        throw new CreationError('素材已变化或选择已失效，请重新选择。')
      }
      return entry.path
    }
  }
}

export function readiness(paths: Engine | undefined, mode: CreationMode) {
  if (!paths) return '未找到便携版 ComfyUI 运行环境。'
  const missing = Object.entries(creativeWeights).filter(([key, [folder, name, size]]) => {
    if (key === 'pose' ? mode === 'story' : mode === 'pose') return false
    try {
      const f = statSync(join(paths.engine, 'models', folder, name), { throwIfNoEntry: false })
      return !f?.isFile() || f.size !== size
    } catch { return true }
  }).map(([key]) => ({ pose: '人体姿态', text: 'UMT5', vace: 'Wan VACE 1.3B', vae: 'Wan VAE' })[key])
  return missing.length ? `缺少或未下完 ${missing.join('、')}。请在项目目录执行 node scripts/setup-creation.mjs --download` : ''
}

const errors = new Map(Object.entries({
  short_video: '样片时间不足或存在时间戳断点。请提前起点或缩短片段。',
  lost_actor: '主角跟踪中断，请选主体更清楚的单人片段，或调整首帧位置。',
  resolution: '素材尺寸过大。视频请降至 4K 以内，照片请控制在 2500 万像素以内。',
  long_prompt: '单镜头描述超过模型长度，请缩短后再试。',
  pose_model: '姿态模型校验失败。请检查下载文件。',
  vace_model: '生成模型不兼容。请选择指定的 Wan 2.1 VACE 1.3B 权重。',
  cuda: '无法使用 CUDA。请检查驱动或选择仅用 CPU。',
  vram_limit: '显存不足，请选省内存档或仅用 CPU。',
  ram: '可用物理内存不足，请释放内存后重试。',
  commit: 'Windows 内存提交余量不足，请检查分页文件和磁盘余量。',
  environment: '便携版缺少运行组件，请检查 PyTorch、torchvision 和 ComfyUI 版本。',
  decode: '解码结果异常，请检查 VAE 和运行环境。'
}))

// At most one small keypoint track per open workspace, with no decoded source frames.
const tracks = new WeakMap<ReturnType<typeof assetShelf>, { key: string; points: Buffer; hits?: number }>()

// Independent story shots are resumable within this workspace. Motion windows depend on the preceding frame.
type Clip = { key: string; bytes: Buffer }
const storyClips = new WeakMap<ReturnType<typeof assetShelf>, Map<number, Clip>>()
export function storyCache(shelf: ReturnType<typeof assetShelf>, paths: Engine, request: Creation) {
  const clips = storyClips.get(shelf) ?? new Map<number, Clip>()
  storyClips.set(shelf, clips)
  const stamp = Object.entries(creativeWeights).filter(([id]) => id !== 'pose').map(([, [folder, name]]) =>
    statSync(join(paths.engine, 'models', folder, name)).mtimeMs)
  const { size, keep, frames, steps } = creationPlan(request)
  const key = (i: number) => JSON.stringify([paths.engine, stamp, size, keep, frames, steps, request.cpu,
    request.photo, request.seed + i, request.prompts[i]])
  return {
    read(i: number) {
      const cached = clips.get(i)
      return cached?.key === key(i) ? cached.bytes : undefined
    },
    async store(i: number, file: string) {
      // One compressed clip per index, at most 15 MiB in total. Never cache raw frames.
      if ((await stat(file)).size > MiB) return
      const bytes = await readFile(file)
      if (bytes.toString('ascii', 4, 8) === 'ftyp') clips.set(i, { key: key(i), bytes })
    }
  }
}

export async function createClip(paths: Engine, request: Creation, shelf: ReturnType<typeof assetShelf>,
  cancel: AbortSignal, progress: (state: Progress) => void, ffmpeg?: string) {
  if (!validCreation(request)) throw new CreationError('创作参数无效。')
  const unavailable = readiness(paths, request.mode)
  if (unavailable) throw new CreationError(unavailable)
  if (request.mode !== 'pose' && (!ffmpeg || !isAbsolute(ffmpeg) || !statSync(ffmpeg, { throwIfNoEntry: false })?.isFile())) {
    throw new CreationError('未找到 FFmpeg，请检查本地配置。')
  }
  const source = await shelf.resolve('source', request.source)
  const photo = await shelf.resolve('photo', request.photo)
  const plan = creationPlan(request)
  const { mode, seed, seconds, start, anchor, prompts, cpu, previewShot } = request
  const indices = shotIndices(request)
  const cache = mode === 'story' ? storyCache(shelf, paths, request) : undefined
  const encodePrompts: string[] = []
  const pending = new Map<number, number>()
  const models = Object.fromEntries(Object.entries(creativeWeights).map(([k, [, name]]) => [k, name]))
  const directory = await mkdtemp(join(tmpdir(), 'hc-creation-'))
  let state: Progress = { mode, phase: 'starting', seed, steps: plan.steps, count: plan.count, size: plan.size, cpu, previewShot }
  function update(change: Partial<Progress>) {
    state = { ...state, ...change }
    progress(state)
  }
  // A process boundary between stages returns native allocators and mapped weights to the OS.
  async function run(stage: 'pose' | 'text' | 'render' | 'edit', index = 0): Promise<void> {
    cancel.throwIfAborted()
    const edit = stage === 'edit'
    const phase = stage === 'render' ? 'reference' : stage
    update({ phase, step: 0, shot: stage === 'render' ? index + 1 : undefined })
    if (!edit && freemem() < (stage === 'render' ? 2048 : 1024) * MiB) throw new CreationError('当前可用内存过低，请释放内存后重试。')
    const args = edit ? editArguments(indices.length * plan.keep / 16, request.audio && source ? { path: source, start } : undefined)
      : ['-I', '-B', '-u', paths.worker, paths.engine, directory]
    const limitMinutes = stage === 'render' && request.profile === 'native' ? 720 : 180
    const timeout = AbortSignal.timeout((edit ? 2 : limitMinutes) * 60_000)
    const signal = AbortSignal.any([timeout, cancel])
    const child = spawn(edit ? ffmpeg! : paths.python, args, {
      cwd: directory, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, USERPROFILE: process.env.USERPROFILE,
        HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', OMP_NUM_THREADS: '6', MKL_NUM_THREADS: '6' }
    })
    const closed = new Promise<number | null>(resolve => child.once('close', resolve))
    child.on('error', () => {})
    child.stdin.on('error', () => {})
    let done = edit, failure = '', retryOnCpu = false
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => {
      if (signal.aborted || line.length > 128) return
      try {
        const [key, value] = JSON.parse(line)
        if (key === 'memory' && Array.isArray(value) && value.length === 4) {
          const [rss, peak, ram, commit] = value
          if (![rss, peak, ram, commit ?? 0].every(n => Number.isSafeInteger(n) && n >= 0)) return
          const current = state.phase
          const previous = state.usage?.[current] ?? 0
          if (rss > previous || peak > (state.ramMiB ?? 0) || ram < (state.minFreeMiB ?? Infinity) ||
            (commit !== null && commit < (state.minCommitMiB ?? Infinity))) {
            update({ ramMiB: Math.max(state.ramMiB ?? 0, peak), minFreeMiB: Math.min(state.minFreeMiB ?? Infinity, ram),
              minCommitMiB: commit === null ? state.minCommitMiB : Math.min(state.minCommitMiB ?? Infinity, commit),
              usage: { ...state.usage, [current]: Math.max(previous, rss) } })
          }
          return
        }
        if (!Number.isSafeInteger(value) || value < 0 || value > 1024 * 1024) return
        if (key === 'done') done = true
        if (errors.has(key)) failure = errors.get(key)!
        if (key === 'vram_limit' || key === 'cuda') retryOnCpu = true
        if (key === 'vram') update({ peakMiB: Math.max(state.peakMiB ?? 0, value) })
        if (key === 'hits') update({ hits: value })
        if (['pose', 'text', 'sample', 'reference', 'decode', 'encode'].includes(key)) update({ phase: key, step: value })
      } catch { /* Ignore native runtime messages. */ }
    })
    if (edit) child.stdin.end()
    else child.stdin.end(JSON.stringify({ stage, mode, models, index, seed, ...plan, cpu: state.cpu, source, photo, seconds, start,
      anchor, prompts: stage === 'text' ? encodePrompts : [], embedding: pending.get(index) }) + '\n')
    const code = await closed
    cancel.throwIfAborted()
    if (timeout.aborted) throw new CreationError('当前阶段耗时过长，已停止。')
    if ((code !== 0 || !done) && stage === 'render' && !state.cpu && retryOnCpu) {
      // The GPU process has exited. Keep completed shots, the seed and the current boundary.
      update({ cpu: true, fallback: true })
      return run(stage, index)
    }
    if (code !== 0 || !done) throw new CreationError(failure || (edit ? 'FFmpeg 合成失败，请检查音轨和磁盘空间。' : '请检查模型、素材和便携版 ComfyUI。'))
  }
  try {
    if (mode !== 'story') {
      const key = JSON.stringify([request.source, start, seconds, anchor])
      const track = tracks.get(shelf)
      const file = join(directory, 'pose.npz')
      if (mode === 'motion' && track?.key === key) {
        await writeFile(file, track.points, { flag: 'wx' })
        update({ reusedPose: true, hits: track.hits })
      } else {
        await run('pose')
        if ((await stat(file)).size < MiB) tracks.set(shelf, { key, points: await readFile(file), hits: state.hits })
      }
    }
    if (mode !== 'pose') {
      const file = (index: number) => join(directory, `shot-${index}.mp4`)
      if (mode === 'motion') encodePrompts.push(prompts[0])
      for (const index of indices) {
        cancel.throwIfAborted()
        const cached = cache?.read(index)
        if (cached) {
          await writeFile(file(index), cached, { flag: 'wx' })
          update({ reusedShots: (state.reusedShots ?? 0) + 1 })
        } else {
          pending.set(index, mode === 'motion' ? 1 : encodePrompts.push(prompts[index]))
        }
      }
      if (pending.size) await run('text')
      for (const index of pending.keys()) {
        if (request.photo) await shelf.resolve('photo', request.photo)
        await run('render', index)
        await cache?.store(index, file(index))
      }
      const manifest = indices.map(i => `file 'shot-${i}.mp4'\n`).join('')
      await writeFile(join(directory, 'shots.txt'), manifest, { flag: 'wx' })
      if (request.audio) await shelf.resolve('source', request.source)
      await run('edit')
    }
    const file = join(directory, mode === 'pose' ? 'pose.mp4' : 'result.mp4')
    const info = await stat(file)
    if (!info.isFile() || info.size < 16 || info.size > 32 * MiB) throw new CreationError('视频大小异常。')
    const bytes = await readFile(file)
    if (bytes.toString('ascii', 4, 8) !== 'ftyp') throw new CreationError('无效的视频输出。')
    return { bytes, state }
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}
