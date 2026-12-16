import { blockMs, type SpeechBlock, type SpeechInput } from '../shared/speech.mjs'
import { stat } from 'node:fs/promises'
import { voiceRange } from '../shared/boundary.mjs'
import { speechGain } from '../shared/live.mjs'
import { readWindow, type Source } from './audio'
import { ModelRuntime } from './runtime'
import { translate } from './translator'

export const recognizer = new ModelRuntime('speech')

function wave(pcm: Buffer) {
  const h = Buffer.alloc(44)
  h.write('RIFF'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28)
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  const data = new Uint8Array(pcm)
  const samples = new Int16Array(data.buffer)
  const gain = speechGain(samples)
  if (gain > 1) {
    for (let i = 0; i < samples.length; i++) samples[i] = Math.round(samples[i] * gain)
  }
  return new Blob([h, data], { type: 'audio/wav' })
}

type RawBlock = SpeechBlock & { language: SpeechInput['language'] }
export type SpeechCache = Map<string, RawBlock>

export async function recognize(source: Source, input: SpeechInput, signal: AbortSignal, bilingual = true, raw?: SpeechCache): Promise<SpeechBlock> {
  const key = [input.language, input.durationMs, input.startMs].join('/')
  let block = raw?.get(key)
  if (block && source.kind === 'local') {
    const info = await stat(source.file.path)
    if (info.mtimeMs !== source.file.modified || info.size !== source.file.size) throw Error('Media changed')
  } else {
    const audio = await readWindow(source, input, signal)
    const pcm = new Int16Array(audio.pcm.buffer, audio.pcm.byteOffset, audio.pcm.length / 2)
    const range = voiceRange(pcm, audio.startMs, input.startMs, input.durationMs)
    block = await transcribe({ pcm: audio.pcm.subarray(range.first * 2, range.last * 2), startMs: audio.startMs + range.first / 16 }, input, signal)
    block.segments = block.segments.filter(row => row.endMs > range.startMs)
    for (const row of block.segments) row.startMs = Math.max(row.startMs, range.startMs)
    block.fromMs = range.startMs
    block.toMs = Math.min(input.durationMs, Math.round(audio.startMs + range.last / 16))
    signal.throwIfAborted()
    if (source.kind === 'local' && raw) {
      raw.set(key, block)
      if (raw.size > 48) raw.delete(raw.keys().next().value!)
    }
  }
  signal.throwIfAborted()
  if (!bilingual) return block
  const segments = []
  for (const row of block.segments) {
    const zh = await translate(row.text, signal, block.language).catch(() => {
      signal.throwIfAborted()
      return ''
    })
    segments.push({ ...row, zh })
  }
  return { ...block, segments }
}

export async function transcribe(audio: { pcm: Buffer; startMs: number }, input: Pick<SpeechInput, 'startMs' | 'durationMs' | 'language'>, signal: AbortSignal): Promise<RawBlock> {
  const form = new FormData()
  form.set('file', wave(audio.pcm), 'window.wav')
  form.set('language', input.language)
  form.set('response_format', 'verbose_json')
  const result = await recognizer.post(form, signal)
  if (!Array.isArray(result.segments) || result.segments.length > 32) throw Error('Invalid ASR result')
  const endMs = Math.min(input.durationMs, input.startMs + blockMs)
  const lang = input.language === 'auto' ? ({ japanese: 'ja', korean: 'ko', english: 'en' } as const)[result.language as 'japanese' | 'korean' | 'english'] ?? 'auto' : input.language
  const segments = []
  for (const part of result.segments) {
    if (!Number.isFinite(part.start) || !Number.isFinite(part.end) || typeof part.text !== 'string' || part.text.length > 500) throw Error('Invalid ASR segment')
    const text = part.text.trim()
    const start = Math.max(audio.startMs, audio.startMs + Math.round(part.start * 1000))
    const end = Math.min(audio.startMs + Math.round(audio.pcm.length / 32), audio.startMs + Math.round(part.end * 1000))
    if (!text || start >= end) continue
    segments.push({ startMs: start, endMs: end, text, zh: '' })
  }
  return { startMs: input.startMs, endMs, segments, language: lang, backend: recognizer.cuda ? 'cuda' : 'cpu' }
}
