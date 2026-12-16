import { blockMs, overlapMs, sameSpeech, type Segment, type SpeechBlock } from './speech.mts'

export type Clip = { startMs: number; endMs: number }
export type ExportOptions = { format: 'srt' | 'vtt' | 'mp4'; mode: 'original' | 'chinese' | 'bilingual'; clips: Clip[] }

export function validExport(options: ExportOptions, durationMs: number) {
  return !!options && ['srt', 'vtt', 'mp4'].includes(options.format) && ['original', 'chinese', 'bilingual'].includes(options.mode) &&
    Number.isSafeInteger(durationMs) && durationMs > 0 && durationMs <= 86400000 && Array.isArray(options.clips) &&
    options.clips.length > 0 && options.clips.length <= 2 && options.clips.every(c => c && Number.isSafeInteger(c.startMs) &&
      Number.isSafeInteger(c.endMs) && c.startMs >= 0 && c.endMs > c.startMs && c.endMs <= durationMs)
}

// A job takes a copy before the viewing session can be released. An absent block is never silence.
export async function collect(options: ExportOptions, duration: number, cached: ReadonlyMap<number, SpeechBlock>,
  read: (start: number) => Promise<SpeechBlock>, progress: (finished: number, total: number) => void) {
  if (!validExport(options, duration)) throw Error('Invalid selection')
  const needed = new Set<number>()
  for (const clip of options.clips) {
    const first = Math.max(0, Math.floor((clip.startMs - overlapMs) / blockMs) * blockMs)
    for (let ms = first; ms < Math.min(duration, clip.endMs + overlapMs); ms += blockMs) needed.add(ms)
  }
  const segments: Segment[] = []
  let count = 0, bytes = 0
  for (const start of [...needed].sort((a, b) => a - b)) {
    const block = cached.get(start) ?? await read(start)
    if (block.startMs !== start || block.endMs !== Math.min(start + blockMs, duration)) throw Error('Incomplete audio')
    for (const segment of block.segments) {
      if (options.mode !== 'original' && !segment.zh) throw Error('Incomplete translation')
      const previous = segments.at(-1)
      if (previous && sameSpeech(previous, segment)) {
        if (previous.text.length >= segment.text.length) continue
        segments.pop()
      }
      bytes += (segment.text.length + segment.zh.length) * 2
      if (segments.length >= 2000 || bytes > 8 * 1024 ** 2) throw Error('Subtitle budget exceeded')
      segments.push(segment)
    }
    progress(++count, needed.size)
  }
  return cut(segments, options.clips)
}

export function cut(segments: Segment[], clips: Clip[]) {
  let elapsed = 0
  const output: Segment[] = []
  for (const clip of clips) {
    for (const segment of segments) {
      const start = Math.max(clip.startMs, segment.startMs)
      const end = Math.min(clip.endMs, segment.endMs)
      if (start >= end) continue
      output.push({ ...segment, startMs: elapsed + start - clip.startMs, endMs: elapsed + end - clip.startMs })
    }
    elapsed += clip.endMs - clip.startMs
  }
  return output
}

export function subtitles(segments: Segment[], options: ExportOptions) {
  const vtt = options.format === 'vtt'
  const pad = (value: number, size = 2) => String(value).padStart(size, '0')
  function clock(ms: number) {
    return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${vtt ? '.' : ','}${pad(ms % 1000, 3)}`
  }
  const escape = (text: string) => text.replace(/[\r\n]+/g, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  if (!segments.length) throw Error('No subtitles in selection')
  return (vtt ? 'WEBVTT\n\n' : '') + segments.map((s, index) => {
    const text = options.mode === 'bilingual' ? `${escape(s.text)}\n${escape(s.zh)}` : escape(options.mode === 'original' ? s.text : s.zh)
    return `${index + 1}\n${clock(s.startMs)} --> ${clock(s.endMs)}\n${text}\n`
  }).join('\n')
}
