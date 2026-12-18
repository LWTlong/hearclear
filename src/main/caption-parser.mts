import { validSegment, type Segment } from '../shared/speech.mts'
import { parseSubtitles } from '../shared/subtitle-file.mts'

export const captionBytes = 6 * 1024 * 1024
export const maxRows = 12000
export type RawCue = { startMs: number; endMs?: number; text: string; append?: boolean }

// A malformed line cannot invalidate later cues. Never interpolate text into a gap.
export function normalize(rows: RawCue[], rolling = false, fallbackEnd = false) {
  const output: Segment[] = []
  let dropped = 0, estimated = 0
  const sorted: RawCue[] = []
  for (const row of rows) {
    if (!row || typeof row.text !== 'string') { dropped++; continue }
    const text = row.text.replace(/\s+/gu,' ').trim()
    if (!text) continue
    if (text.length > 500 || text.includes('\0') || !Number.isSafeInteger(row.startMs) || row.startMs < 0 || row.startMs >= 86400000 ||
        (row.endMs != null && (!Number.isSafeInteger(row.endMs) || row.endMs <= row.startMs || row.endMs > 86400000))) { dropped++; continue }
    sorted.push({ ...row, text })
  }
  sorted.sort((a,b) => a.startMs - b.startMs)
  let nextIndex = 0
  for (let i = 0; i < sorted.length; i++) {
    const row = sorted[i]
    const last = output.at(-1)
    if (last && last.startMs === row.startMs) {
      if (last.text !== row.text) {
        const text = row.text.startsWith(last.text) ? row.text : last.text.startsWith(row.text) ? last.text : `${last.text} ${row.text}`
        if (text.length > 500) { dropped++; continue }
        last.text = text
      }
      last.endMs = Math.max(last.endMs, row.endMs ?? 0)
      continue
    }
    let endMs = row.endMs
    if (endMs == null) {
      nextIndex = Math.max(nextIndex, i + 1)
      while (sorted[nextIndex]?.startMs === row.startMs) nextIndex++
      const next = sorted[nextIndex]?.startMs
      if (next == null && !fallbackEnd) { dropped++; continue }
      endMs = Math.min(row.startMs + 6000, next ?? 86400000)
      estimated++
    }
    const cue = { startMs: row.startMs, endMs, text: row.text, zh: '' }
    if (!validSegment(cue) || output.length >= maxRows) { dropped++; continue }
    if (last && (rolling || row.append) && last.endMs > cue.startMs) {
      if (cue.text === last.text) { last.endMs = Math.max(last.endMs, cue.endMs); continue }
      if (cue.text.startsWith(last.text + ' ')) cue.text = cue.text.slice(last.text.length).trim()
      last.endMs = cue.startMs
    }
    output.push(cue)
  }
  return { rows: output, dropped, estimated }
}

function xmlText(value: string) {
  const names: Record<string,string> = { amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ' }
  return value.replace(/<br\s*\/?>/gi, ' ').replace(/<[^<>]{1,256}>/g,'').replace(/&(amp|lt|gt|quot|apos|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (entity, key: string) => {
    if (names[key]) return names[key]
    const code = Number(key.slice(1).replace(/^x/i,'0x'))
    return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
  })
}

// Accept only YouTube's flat timed text elements. No DTD, entity expansion or external resources.
function xmlRows(body: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(body)) return []
  const rows: RawCue[] = []
  const element = /<(text|p)\b([^>]{0,1024})>/gi
  let match
  while ((match = element.exec(body)) && rows.length < 32000) {
    const [,tag,attrs] = match
    const end = body.indexOf(`</${tag}>`,element.lastIndex)
    if (end < 0) break
    const text = xmlText(body.slice(element.lastIndex,end))
    element.lastIndex = end + tag.length + 3
    const scale = tag === 'text' ? 1000 : 1
    const startMs = Math.round(Number(/\b(?:t|start)=["']([\d.]+)["']/.exec(attrs)?.[1]) * scale)
    const duration = /\b(?:d|dur)=["']([\d.]+)["']/.exec(attrs)?.[1]
    rows.push({ startMs, endMs: duration ? startMs + Math.round(Number(duration) * scale) : undefined, text })
  }
  return rows
}

// The transcript endpoint is shared across videos. Match the outer protobuf's video ID only.
export function transcriptRequest(post: unknown, id: string) {
  if (typeof post !== 'string' || post.length > 131072) return false
  try {
    const params = JSON.parse(post)?.params
    if (typeof params !== 'string' || params.length > 8192) return false
    const bytes = Buffer.from(decodeURIComponent(params),'base64url')
    return bytes[0] === 10 && bytes[1] === 11 && bytes.subarray(2,13).toString() === id
  } catch { return false }
}

export function parseTranscript(body: string) {
  const raw: RawCue[] = []
  let selected = '', truncated = false
  if (Buffer.byteLength(body) > captionBytes) return { ...normalize([]), selected, truncated:true }
  const stack: unknown[] = [JSON.parse(body)?.actions]
  let budget = 100000
  while (stack.length && budget-- > 0) {
    const item = stack.pop()
    if (!item || typeof item !== 'object') continue
    const node = item as Record<string, unknown>
    const cue = (node.transcriptSegmentRenderer ?? node.transcriptSegmentViewModel) as {
      startMs?:string; endMs?:string; snippet?:{ runs?:{text:string}[]; simpleText?:string }; simpleText?:string; text?:{content?:string}
    } | undefined
    if (cue) {
      const text = cue.snippet?.simpleText ?? cue.text?.content ?? cue.simpleText ??
        (Array.isArray(cue.snippet?.runs) ? cue.snippet.runs.map(r => typeof r?.text === 'string' ? r.text : '').join('') : '')
      raw.push({ startMs:Number(cue.startMs), endMs:cue.endMs == null ? undefined : Number(cue.endMs), text })
      if (raw.length >= maxRows) { truncated = true; break }
    } else {
      if (node.continuationItemRenderer) truncated = true
      if (node.selected === true && typeof node.languageCode === 'string' && /^[a-z]{2,3}(-[a-z\d]{2,8})?$/i.test(node.languageCode)) selected = node.languageCode
      for (const child of Object.values(node)) if (child && typeof child === 'object') stack.push(child)
    }
  }
  return { ...normalize(raw), selected, truncated:truncated || budget <= 0 }
}

export function parseCaptions(input: string, rolling = false) {
  const fail = (error: string) => ({rows: [] as Segment[], dropped:0, estimated:0, error, format:''})
  if (Buffer.byteLength(input) > captionBytes) return fail('BODY_LIMIT')
  const body = input.trim()
  if (!body) return fail('EMPTY_BODY')
  const raw: RawCue[] = []
  let format: string, rejected = 0
  if (/^WEBVTT\b/.test(body)) {
    format = 'VTT'
    for (const block of body.replace(/\r\n?/g,'\n').split(/\n[ \t]*\n+/).slice(1,32001)) {
      if (!block.includes('-->')) continue
      try { raw.push(...parseSubtitles('WEBVTT\n\n' + block, 86400000)) } catch { rejected++ }
    }
  } else if (/^(?:<\?xml[^>]*>\s*)?<(?:transcript|timedtext)\b/i.test(body)) {
    format = 'XML'
    raw.push(...xmlRows(body))
  } else {
    format = 'JSON3'
    let events
    try { events = JSON.parse(body)?.events } catch { return fail('INVALID_FORMAT') }
    if (!Array.isArray(events)) return fail('NO_EVENTS')
    rejected = Math.max(0,events.length - 32000)
    for (const event of events.slice(0,32000)) {
      if (!Array.isArray(event?.segs)) continue
      const text = event.segs.map((s: {utf8?:string}) => typeof s?.utf8 === 'string' ? s.utf8 : '').join('')
      if (text === '\n' || event.aAppend || event.segs.some((s:{ tOffsetMs?:number }) => s?.tOffsetMs != null)) rolling = true
      const { tStartMs:start, dDurationMs:duration } = event
      const offset = event.segs.find((s:{utf8?:string}) => typeof s?.utf8 === 'string' && s.utf8.trim())?.tOffsetMs
      const startMs = Number.isSafeInteger(offset) && offset > 0 && offset < duration ? start + offset : start
      raw.push({ startMs, endMs: duration == null ? undefined : start + duration, text, append: !!event.aAppend })
    }
  }
  const result = normalize(raw,rolling)
  return { ...result, dropped:result.dropped + rejected, format, error:result.rows.length ? '' : 'NO_VALID_CUES' }
}
