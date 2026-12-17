export const blockMs = 5000
export const overlapMs = 600
export type Segment = { startMs: number; endMs: number; text: string; zh: string }
export type SpeechBlock = { fromMs?: number; toMs?: number; startMs: number; endMs: number; segments: Segment[]; backend: 'cuda' | 'cpu' }
export type SpeechLanguage = 'en' | 'ja' | 'ko' | 'auto'
export type SpeechInput = { src: string; alternate: string; startMs: number; durationMs: number; language: SpeechLanguage }

export function validSegment(row: Segment) {
  return !!row && Number.isSafeInteger(row.startMs) && Number.isSafeInteger(row.endMs) && row.startMs >= 0 &&
    row.endMs > row.startMs && row.endMs <= 86400000 && typeof row.text === 'string' && row.text.length > 0 &&
    row.text.length <= 500 && typeof row.zh === 'string' && row.zh.length <= 1500
}

export function validInput(x: SpeechInput) {
  return x && ['en', 'ja', 'ko', 'auto'].includes(x.language) && typeof x.src === 'string' && x.src.length <= 2048 && typeof x.alternate === 'string' &&
    x.alternate.length <= 2048 && Number.isSafeInteger(x.startMs) && x.startMs >= 0 && x.startMs % blockMs === 0 &&
    Number.isSafeInteger(x.durationMs) && x.durationMs > x.startMs && x.durationMs <= 24 * 3600 * 1000
}

// Stop counting at the first gap, even when a later seek has populated the cache.
export function speechWindow(blocks: ReadonlyMap<number, SpeechBlock>, now: number, duration: number, filling: boolean) {
  let start = Math.floor(now / blockMs) * blockMs
  const here = blocks.get(start)
  if (now < duration && here && (here.fromMs ?? start) > now && start > 0) start -= blockMs
  else if (here && (here.toMs ?? start + blockMs) <= now) start += blockMs
  let next = start, through = now
  while (next < duration) {
    const block = blocks.get(next)
    if (!block || !block.segments.every(s => s.zh)) break
    through = block.toMs ?? next + blockMs
    next += blockMs
  }
  const ahead = Math.max(0, Math.min(through, duration) - now)
  const more = next < duration && ahead < (filling ? 45000 : 15000)
  return { start, ahead: Math.min(60, Math.floor(ahead / 1000)), next: more ? next : null }
}

export function sameSpeech(a: Segment, b: Segment) {
  const overlap = Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs)
  if (overlap <= 0) return false
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '')
  const left = normalize(a.text), right = normalize(b.text)
  return left === right || (overlap >= 0.6 * Math.min(a.endMs - a.startMs, b.endMs - b.startMs) &&
    (left.endsWith(right) || right.startsWith(left)))
}

// Accept only a master and its one observed rendition, in either arrival order.
export function observedRendition(master: string, url: string, observed: string) {
  if (new URL(url).origin !== new URL(observed).origin || !master.trim().startsWith('#EXTM3U') ||
    /#EXT(?:INF|-X-(?:SESSION-KEY|KEY|MEDIA|CONTENT-STEERING)):/i.test(master)) return false
  const rows = master.trim().split(/\r?\n/)
  return rows.some((row, i) => row.startsWith('#EXT-X-STREAM-INF:') && !!rows[i + 1] && new URL(rows[i + 1], url).href === observed)
}

export function parsePlaylist(text: string, url: string) {
  const rows = text.trim().split(/\r?\n/)
  if (rows.shift() !== '#EXTM3U' || rows.pop() !== '#EXT-X-ENDLIST') throw Error('Expected VOD playlist')
  const segments: { url: string; start: number; end: number; initialization?: string }[] = []
  const directory = new URL('.', url).href
  function sibling(path: string) {
    const resolved = new URL(path, url)
    if (!resolved.href.startsWith(directory) || /[%\\?#]|(?:^|\/)\.{1,2}\//.test(path) ||
      !/^(?:[\w-]+\/)*[\w.-]+$/.test(resolved.href.slice(directory.length))) throw Error('Invalid segment path')
    return resolved.href
  }
  let start = 0, initialization: string | undefined
  for (const row of rows) {
    if (!row || row === '#EXT-X-INDEPENDENT-SEGMENTS' || /^#EXT-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|PLAYLIST-TYPE|PROGRAM-DATE-TIME|ALLOW-CACHE):/.test(row)) continue
    const map = row.match(/^#EXT-X-MAP:URI="([^"]+\.(?:mp4|m4s))"$/i)
    if (map && !initialization && !segments.length) { initialization = sibling(map[1]); continue }
    const info = row.match(/^#EXTINF:([\d.]+),/)
    if (info) {
      const length = Number(info[1])
      if (!Number.isFinite(length) || length <= 0 || length > 12 || segments.at(-1)?.url === '') throw Error('Invalid duration')
      if (segments.length >= 4096 || start + length > 86400) throw Error('Playlist too long')
      segments.push({ url: '', start, end: start + length, initialization })
      start += length
    } else {
      const last = segments.at(-1)
      if (!last || last.url || !(initialization ? /\.(?:m4s|mp4)$/i : /\.ts$/i).test(row)) throw Error('Unsupported playlist entry')
      last.url = sibling(row)
    }
  }
  if (!segments.at(-1)?.url) throw Error('Incomplete playlist')
  return segments
}
