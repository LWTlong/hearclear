import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { link, open, stat, statfs, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { collect, cut, subtitles, type ExportOptions } from '../shared/export.mjs'
import { mediaRequest } from './media-request.mjs'
import { translate } from './translator'
import type { Segment, SpeechBlock, SpeechLanguage } from '../shared/speech.mjs'
import type { LocalFile } from './local'
import { withSubtitleFile } from './scratch.mjs'
import { recognize, type SpeechCache } from './speech'

async function encode(file: LocalFile, options: ExportOptions, directory: string, name: string, output: string, signal: AbortSignal) {
  const binary = process.env.HEARCLEAR_FFMPEG
  if (!binary || !isAbsolute(binary)) throw Error('Missing encoder')
  const cuts = options.clips.map(({ startMs, endMs }, i) => {
    const range = `start=${startMs / 1000}:end=${endMs / 1000}`
    return `[0:v:0]trim=${range},setpts=PTS-STARTPTS[v${i}];[0:a:0]atrim=${range},asetpts=PTS-STARTPTS[a${i}]`
  })
  const inputs = cuts.map((_, i) => `[v${i}][a${i}]`).join('')
  const filter = `${cuts.join(';')};${inputs}concat=n=${cuts.length}:v=1:a=1[v][audio];` +
    `[v]scale=trunc(iw/2)*2:trunc(ih/2)*2,subtitles=${name}:force_style='FontName=Microsoft YaHei,FontSize=17,MarginV=18,Outline=1'[video]`
  const child = spawn(binary, ['-nostdin', '-n', '-hide_banner', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'file',
    '-f', 'mov', '-enable_drefs', '0', '-i', file.path, '-filter_complex', filter, '-map', '[video]', '-map', '[audio]',
    '-c:v', 'libx264', '-threads', '4', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
    '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', '-f', 'mp4', output],
  { cwd: directory, windowsHide: true, stdio: 'ignore' })
  const stop = () => { child.kill() }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  try {
    const [code] = await once(child, 'close')
    if (code !== 0) throw Error('Encode failed')
  } finally { signal.removeEventListener('abort', stop) }
  const result = await promisify(execFile)(join(dirname(binary), 'ffprobe.exe'), ['-v', 'error', '-protocol_whitelist', 'file',
    '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', output], { signal, windowsHide: true, timeout: 15000 })
  const { streams, format } = JSON.parse(result.stdout)
  const duration = options.clips.reduce((total, clip) => total + clip.endMs - clip.startMs, 0)
  if (streams[0]?.codec_name !== 'h264' || streams[1]?.codec_name !== 'aac' || !(Math.abs(Number(format.duration) * 1000 - duration) < 250)) throw Error('Invalid output')
}

export async function saveOriginal(url: string, size: number, target: string, signal: AbortSignal, report: (value: string) => void) {
  const volume = await statfs(dirname(target))
  if (!Number.isSafeInteger(size) || size < 12 || size > volume.bavail * volume.bsize - 2 * 1024 ** 3) throw Error('Insufficient space')
  const output = join(dirname(target), `.hearclear-${randomUUID()}.part`)
  const file = await open(output, 'wx')
  try {
    try {
      const response = await mediaRequest(url, signal)
      if (response.statusCode !== 200 || Number(response.headers['content-length']) !== size ||
        response.headers['content-type']?.split(';')[0] !== 'video/mp4') {
        response.destroy()
        throw Error('Media changed')
      }
      let bytes = 0, percent = -1
      for await (const data of response) {
        bytes += data.length
        if (bytes > size) throw Error('Invalid media size')
        await file.writeFile(data)
        const next = Math.floor(bytes / size * 100)
        if (next !== percent) { percent = next; report(`保存原片 ${percent}%`) }
      }
      if (bytes !== size || (await file.stat()).size !== size) throw Error('Incomplete download')
    } finally { await file.close() }
    const ffmpeg = process.env.HEARCLEAR_FFMPEG
    if (!ffmpeg || !isAbsolute(ffmpeg)) throw Error('Missing probe')
    const result = await promisify(execFile)(join(dirname(ffmpeg), 'ffprobe.exe'), ['-v', 'error', '-protocol_whitelist', 'file',
      '-f', 'mov', '-enable_drefs', '0', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', output],
    { signal, windowsHide: true, timeout: 15000 })
    if (result.stdout.trim() !== 'video') throw Error('Not an MP4 video')
    signal.throwIfAborted()
    await link(output, target)
  } finally { await unlink(output).catch(() => {}) }
}

export async function exportLocal(file: LocalFile, durationMs: number, language: SpeechLanguage, options: ExportOptions,
  cache: Map<number, SpeechBlock>, directory: string, target: string, signal: AbortSignal, report: (value: string) => void, imported?: Segment[], raw?: SpeechCache) {
  const check = async () => {
    signal.throwIfAborted()
    const info = await stat(file.path)
    if (file.modified !== info.mtimeMs || file.size !== info.size) throw Error('Media changed')
  }
  await check()
  const segments = imported ? cut(imported, options.clips) : await collect(options, durationMs, cache, startMs => recognize({ kind: 'local', file }, {
    startMs, durationMs, language, src: file.url + 'video.mp4', alternate: ''
  }, signal, options.mode !== 'original', raw), (count, total) => report(`准备字幕 ${count}/${total}`))
  if (imported && options.mode !== 'original' && segments.some(row => !row.zh)) {
    const cache = new Map<string, string>()
    for (const [index, row] of segments.entries()) {
      signal.throwIfAborted()
      report(`翻译外挂字幕 ${index+1}/${segments.length}`)
      row.zh ||= cache.get(row.text) ?? await translate(row.text, signal, language)
      cache.set(row.text, row.zh)
    }
  }
  const text = subtitles(segments, options)
  await check()
  const id = randomUUID()
  const output = join(dirname(target), `.hearclear-${id}.part`)
  try {
    if (options.format === 'mp4') {
      report('正在生成视频')
      await withSubtitleFile(directory, id, text, name => encode(file, options, directory, name, output, signal))
    } else await writeFile(output, text, { flag: 'wx', signal })
    await check()
    // Publish only complete files. A hard link cannot replace a destination created during the job.
    await link(output, target)
  } finally { await unlink(output).catch(() => {}) }
}
