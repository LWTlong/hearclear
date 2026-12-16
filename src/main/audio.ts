import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute } from 'node:path'
import { mediaRequest } from './media-request.mjs'
import { dashAudio } from '../shared/dash.mjs'
import type { Candidate } from '../shared/media.mjs'
import { blockMs, overlapMs, parsePlaylist, type SpeechInput } from '../shared/speech.mjs'
import type { LocalFile } from './local'

const maxBytes = 8 * 1024 * 1024
export type Source = { kind: 'local'; file: LocalFile } | Candidate

export function resolveSource(local: LocalFile | undefined, page: string, input: SpeechInput, fixtureOrigin?: string): Source | null {
  if (local) return page === local.url && input.src === local.url + 'video.mp4' ? { kind: 'local', file: local } : null
  // Alternate links are hints on the explicitly configured test origin only.
  if (!fixtureOrigin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(fixtureOrigin) || URL.parse(page)?.origin !== fixtureOrigin) return null
  const video = URL.parse(input.src)
  if (!video || video.origin !== fixtureOrigin || !video.pathname.endsWith('.mp4') || video.username || video.password) return null
  if (!input.alternate) return { kind: 'mixed', url: video.href }
  const track = URL.parse(input.alternate)
  if (!track || track.origin !== fixtureOrigin || track.username || track.password) return null
  if (track.pathname.endsWith('.m4a')) return { kind: 'audio', url: track.href }
  if (track.pathname.endsWith('.m3u8')) return { kind: 'hls', url: track.href }
  return null
}

async function readBounded(url: string, limit: number, signal: AbortSignal, range?: string) {
  const response = await mediaRequest(url, signal, range)
  if (response.statusCode !== (range ? 206 : 200) || Number(response.headers['content-length']) > limit) {
    response.destroy()
    throw Error('Invalid media response')
  }
  const parts: Buffer[] = []
  let bytes = 0
  for await (const chunk of response) {
    bytes += chunk.length
    if (bytes > limit) throw Error('Media limit')
    parts.push(Buffer.from(chunk))
  }
  return { data: Buffer.concat(parts), range: response.headers['content-range'] }
}

// FFmpeg can seek, but never receives a page URL or follows remote redirects.
async function withRanges(url: string, signal: AbortSignal, run: (url: string) => Promise<Buffer>) {
  const path = '/' + randomUUID()
  let remaining = maxBytes
  let bytes = 0
  const server = createServer(async (req, res) => {
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/)
    if (req.url !== path || !range || req.method !== 'GET') { res.writeHead(403).end(); return }
    try {
      const start = Number(range[1])
      const end = Math.min(start + 65535, range[2] ? Number(range[2]) : Infinity)
      if (remaining < end - start + 1) throw Error('Read budget exceeded')
      remaining -= end - start + 1
      const part = await readBounded(url, end - start + 1, signal, `bytes=${start}-${end}`)
      bytes += part.data.length
      const total = part.range?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
      if (!total || Number(total[1]) !== start || Number(total[2]) !== start + part.data.length - 1) throw Error('Invalid byte range')
      res.writeHead(206, { 'Content-Range': part.range!, 'Content-Length': part.data.length, 'Accept-Ranges': 'bytes' }).end(part.data)
    } catch { res.writeHead(502).end() }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw Error('Cannot bind media reader')
    const pcm = await run(`http://127.0.0.1:${addr.port}${path}`)
    return { pcm, bytes }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

function decode(input: string[], duration: number, signal: AbortSignal, data?: Buffer) {
  const ffmpeg = process.env.HEARCLEAR_FFMPEG
  if (!ffmpeg || !isAbsolute(ffmpeg)) throw Error('Missing FFmpeg')
  return new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', ...input,
      '-t', String(duration), '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
    { windowsHide: true, signal, stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks: Buffer[] = []
    let size = 0
    proc.stdin.on('error', () => proc.kill())
    proc.stdin.end(data)
    proc.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 8 * 32000) proc.kill()
      else chunks.push(chunk)
    })
    proc.once('error', reject)
    proc.once('close', code => {
      if (code !== 0 || size < 2 || size < (duration - 0.15) * 32000) reject(Error('Audio decode failed'))
      else resolve(Buffer.concat(chunks))
    })
  })
}

export async function readWindow(source: Source, input: SpeechInput, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(8000)])
  const startMs = Math.max(input.startMs - overlapMs, 0)
  const endMs = Math.min(input.durationMs, input.startMs + blockMs + overlapMs)
  const duration = (endMs - startMs) / 1000
  const seek = ['-ss', String(startMs / 1000), '-f', 'mov', '-enable_drefs', '0']
  if (source.kind === 'local') {
    const { path, modified, size } = source.file
    const info = await stat(path)
    if (modified !== info.mtimeMs || size !== info.size) throw Error('Media changed')
    const args = [...seek, '-protocol_whitelist', 'file', '-i', path]
    const pcm = await decode(args, duration, signal).catch(async error => {
      // A valid MP4 can end on a held video frame. Only pad a tail confirmed by the audio stream metadata.
      const binary = process.env.HEARCLEAR_FFMPEG
      if (signal.aborted || !binary || endMs < input.durationMs - 2000) throw error
      const { stdout } = await promisify(execFile)(join(dirname(binary), 'ffprobe.exe'), ['-v', 'error', '-protocol_whitelist', 'file',
        '-f', 'mov', '-enable_drefs', '0', '-select_streams', 'a:0', '-show_entries', 'stream=start_time,duration', '-of', 'json', path],
      { signal, windowsHide: true, maxBuffer: 65536 })
      const stream = JSON.parse(stdout).streams?.[0]
      const end = Math.round((Number(stream?.start_time) + Number(stream?.duration)) * 1000)
      if (!Number.isFinite(end) || end >= endMs || end <= 0 || input.durationMs - end > 2000) throw error
      const padded = Buffer.alloc((endMs - startMs) * 32)
      if (end > startMs) (await decode(args, (end - startMs) / 1000, signal)).copy(padded)
      return padded
    })
    return { pcm, startMs, bytes: null }
  }
  if (source.kind !== 'hls' && source.kind !== 'dash') {
    const result = await withRanges(source.url, signal, url => decode([...seek, '-protocol_whitelist', 'http,tcp',
      '-request_size', '65536', '-initial_request_size', '65536', '-i', url], duration, signal))
    return { ...result, startMs }
  }
  const manifest = await readBounded(source.url, 64 * 1024, signal)
  const dash = source.kind === 'dash' ? dashAudio(manifest.data.toString(), source.url) : undefined
  const segments = dash?.segments ?? parsePlaylist(manifest.data.toString(), source.url)
  if (Math.abs(segments.at(-1)!.end * 1000 - input.durationMs) > 200) throw Error('Audio timeline mismatch')
  const selected = segments.filter(s => s.end * 1000 > startMs && s.start * 1000 < endMs)
  if (!selected.length || selected.length > 8) throw Error('Invalid segment window')
  let bytes = manifest.data.length
  const parts = []
  if (dash) {
    const init = await readBounded(dash.initialization, 512 * 1024, signal)
    bytes += init.data.length
    parts.push(init.data)
  }
  for (const segment of selected) {
    const part = await readBounded(segment.url, maxBytes - bytes, signal)
    bytes += part.data.length
    parts.push(part.data)
  }
  // The demuxer rebases the first PTS. EXTINF locates that fragment on the playback clock.
  const offset = Math.max(0, startMs / 1000 - selected[0].start)
  const demux = dash ? ['-f', 'mov', '-enable_drefs', '0'] : ['-f', 'mpegts']
  const pcm = await decode(['-protocol_whitelist', 'pipe', ...demux, '-i', 'pipe:0', '-ss', String(offset)], duration, signal, Buffer.concat(parts))
  return { pcm, startMs, bytes }
}
