import type { Net, Session } from 'electron'
import { webUrl } from '../shared/policy.mts'

export type Fragment = { url: string; tag: string; size: number }
export type Fragments = Map<string, Fragment>

// URLs, including any transient query, are opaque Chromium cache keys. Never pass them to mediaRequest.
export function publicFragment(url: string, status: number, header: (key: string) => string | undefined): Fragment | undefined {
  const parsed = URL.parse(url)
  const size = Number(header('content-length'))
  const tag = header('etag') ?? ''
  const cache = header('cache-control') ?? ''
  if (status !== 200 || !parsed || !webUrl(url) || url.length > 2048 || parsed.hash || !/\.m4s$/i.test(parsed.pathname) ||
    (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1') || !/^audio\/mp4(?:;|$)/i.test(header('content-type') ?? '') ||
    !Number.isSafeInteger(size) || size < 16 || size > 256 * 1024 || !/^"[^"\r\n]{1,200}"$/.test(tag) ||
    header('access-control-allow-origin') !== '*' || header('set-cookie') || header('content-encoding') ||
    /cookie|authorization|\*/i.test(header('vary') ?? '') || /private|no-store|no-cache/i.test(cache) || !/\bmax-age=[1-9]\d*\b/i.test(cache)) return
  return { url, tag, size }
}

export function cacheRead(net: Net, session: Session, ref: Fragment, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<Buffer>((resolve, reject) => {
    const req = net.request({ session, url: ref.url, cache: 'only-if-cached', credentials: 'omit', redirect: 'error' })
    function fail() {
      signal.removeEventListener('abort', fail)
      reject(Error('Audio cache miss'))
      req.abort()
    }
    signal.addEventListener('abort', fail, { once: true })
    req.once('error', fail)
    req.once('response', response => {
      response.once('error', fail)
      const current = publicFragment(ref.url, response.statusCode, key => {
        const value = response.headers[key]
        return Array.isArray(value) ? value.join(',') : value
      })
      if (!current || current.tag !== ref.tag || current.size !== ref.size) return fail()
      const parts: Buffer[] = []
      let bytes = 0
      response.on('data', (data: Buffer) => {
        bytes += data.length
        if (bytes > ref.size) return fail()
        parts.push(data)
      })
      response.once('end', () => {
        if (bytes !== ref.size) return fail()
        signal.removeEventListener('abort', fail)
        resolve(Buffer.concat(parts))
      })
    })
    req.end()
  })
}

// Only single-track AAC fMP4 with explicit decode times and one run per fragment.
function box(data: Buffer, name: string) {
  let found: Buffer | undefined
  for (let i = 0; i < data.length;) {
    const size = data.readUInt32BE(i)
    if (size < 8 || i + size > data.length) throw Error('Invalid box')
    if (data.toString('latin1', i + 4, i + 8) === name) {
      if (found) throw Error('Ambiguous box')
      found = data.subarray(i + 8, i + size)
    }
    i += size
  }
  if (!found) throw Error('Missing box')
  return found
}

export function fragmentInfo(data: Buffer) {
  if (['pssh','tenc','senc','saiz','saio','enca','sinf'].some(key => data.includes(key))) throw Error('Protected audio')
  if (data.toString('latin1', 4, 8) === 'ftyp') {
    const trak = box(box(data, 'moov'), 'trak')
    const mdia = box(trak, 'mdia'), mdhd = box(mdia, 'mdhd'), tkhd = box(trak, 'tkhd')
    const scale = mdhd.readUInt32BE(mdhd[0] ? 20 : 12)
    const track = tkhd.readUInt32BE(tkhd[0] ? 20 : 12)
    const stsd = box(box(box(mdia, 'minf'), 'stbl'), 'stsd')
    if (!track || scale < 8000 || scale > 192000 || box(mdia, 'hdlr').toString('latin1',8,12) !== 'soun' ||
      stsd.readUInt32BE(4) !== 1 || !box(stsd.subarray(8), 'mp4a').length) throw Error('Unsupported audio')
    return { scale, track, data }
  }
  const traf = box(box(data, 'moof'), 'traf')
  const tfhd = box(traf, 'tfhd'), tfdt = box(traf, 'tfdt'), trun = box(traf, 'trun')
  const track = tfhd.readUInt32BE(4), flags = tfhd.readUInt32BE(0), run = trun.readUInt32BE(0)
  const start = tfdt[0] === 1 ? Number(tfdt.readBigUInt64BE(4)) : tfdt.readUInt32BE(4)
  const count = trun.readUInt32BE(4)
  if (!Number.isSafeInteger(start) || tfdt[0] > 1 || !count || count > 4096 || (flags & ~0x20038) || (run & ~0x705) || !box(data, 'mdat').length) throw Error('Unsupported run')
  let duration = 0
  if (run & 0x100) {
    const first = 8 + (run & 1 ? 4 : 0) + (run & 4 ? 4 : 0)
    const step = 4 + (run & 0x200 ? 4 : 0) + (run & 0x400 ? 4 : 0)
    for (let i = 0; i < count; i++) duration += trun.readUInt32BE(first + i * step)
  } else if (flags & 8) duration = count * tfhd.readUInt32BE(8)
  if (!duration) throw Error('Missing duration')
  return { track, start, end: start + duration, data }
}

export function cachedAudio(net: Net, session: Session, refs: Fragments, url: string) {
  const parsed = new Map<Fragment, ReturnType<typeof fragmentInfo>>()
  return { kind: 'cache' as const, url, async window(startMs: number, endMs: number, signal: AbortSignal) {
    const list = [...refs.values()]
    if (!list.length || new Set(list.map(ref => new URL(ref.url).origin)).size !== 1) throw Error('Ambiguous source')
    for (const ref of parsed.keys()) if (!list.includes(ref)) parsed.delete(ref)
    for (const ref of list) {
      if (parsed.has(ref)) continue
      const data = await cacheRead(net, session, ref, signal)
      signal.throwIfAborted()
      parsed.set(ref, fragmentInfo(data))
    }
    const parts = [...parsed.values()]
    const init = parts.filter(p => p.scale !== undefined)
    if (init.length !== 1 || !init[0].scale || parts.some(p => p.track !== init[0].track)) throw Error('Ambiguous track')
    const scale = init[0].scale
    const segments = parts.filter(p => p.start !== undefined).sort((a,b) => a.start - b.start)
    const first = startMs * scale / 1000, last = endMs * scale / 1000
    const selected = segments.filter(p => p.end > first && p.start < last)
    if (selected.length > 8 || segments.some((p,i) => p.end - p.start > 12 * scale || (i && p.start < segments[i-1].end))) throw Error('Ambiguous timeline')
    if (!selected.length || selected[0].start > first || selected.at(-1)!.end < last || selected.some((p,i) => i && p.start !== selected[i-1].end)) return
    return { data: Buffer.concat([init[0].data, ...selected.map(s => s.data)]), offset: (first - selected[0].start) / scale }
  } }
}

export type CachedAudio = ReturnType<typeof cachedAudio>
