import { webUrl } from './policy.mts'

export type Candidate = { kind: 'audio' | 'hls' | 'dash' | 'mixed'; url: string; otherPlaylist?: string }

// A cross-origin playlist must be explicitly public and still pass both audio comparisons.
export function publicMediaQuery(url: URL) {
  return !url.search || [...url.searchParams].every(([key, value]) =>
    /^(v|version|quality|resolution|format|lang|cache|t|_)$/i.test(key) && /^[\w.-]{1,48}$/.test(value))
}

export function observedMedia(origin: string, href: string, status: number, type: string, mime: string, size: number, publicCors = false): Candidate | undefined {
  const url = URL.parse(href)
  if (!url || !webUrl(href) || href.length > 2048 || url.hash || !publicMediaQuery(url) ||
    (url.protocol !== 'https:' && url.hostname !== '127.0.0.1') || !['media', 'xhr'].includes(type)) return
  const content = mime.split(';')[0].trim().toLowerCase()
  const ranged = status === 206 && Number.isSafeInteger(size) && size > 0
  if ((ranged || status === 200) && content === 'video/mp4' && type === 'media') {
    if (url.origin !== origin && (URL.parse(origin)?.protocol !== 'https:' || url.protocol !== 'https:')) return
    return { kind: 'mixed', url: url.href }
  }
  const same = url.origin === origin
  if (same && (ranged || status === 200) && content === 'audio/mp4' && /\.m4a$/i.test(url.pathname)) return { kind: 'audio', url: url.href }
  if (type !== 'xhr' || status !== 200 || (!same && !(publicCors && url.protocol === 'https:' && origin.startsWith('https://')))) return
  if (/\.m3u8$/i.test(url.pathname) && ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'].includes(content)) return { kind: 'hls', url: url.href }
  if (same && !url.search && /\.mpd$/i.test(url.pathname) && content === 'application/dash+xml') return { kind: 'dash', url: url.href }
}

export function matchMedia(origin: string, src: string, observed: Map<string, Candidate>) {
  const exact = observed.get(src)
  if (exact?.kind === 'mixed') return exact
  if (!src.startsWith('blob:' + origin + '/')) return
  const tracks = [...observed.values()].filter(c => c.kind !== 'mixed')
  // A playlist and its segments can coexist. Never guess between unrelated renditions.
  const manifests = tracks.filter(c => c.kind === 'dash' || c.kind === 'hls')
  if (manifests.length === 1) return manifests[0]
  if (manifests.length === 2 && manifests.every(c => c.kind === 'hls') &&
    new URL(manifests[0].url).origin === new URL(manifests[1].url).origin) {
    return { ...manifests[0], otherPlaylist: manifests[1].url }
  }
  return tracks.length === 1 ? tracks[0] : undefined
}

// Compare 10 ms energy envelopes. Restrict the time search to capture jitter, never shift the source clock.
export function matchesAudio(capture: Int16Array, decoded: Int16Array, endMs: number) {
  function envelope(samples: Int16Array) {
    return Array.from({ length: Math.floor(samples.length / 160) }, (_, i) => {
      let power = 0
      for (let j = 0; j < 160; j++) power += samples[i * 160 + j] ** 2
      return Math.sqrt(power / 160)
    })
  }
  const a = envelope(capture), b = envelope(decoded)
  const start = Math.round(endMs / 10) - a.length
  if (a.length < 65 || a.filter(v => v > 100).length < 25) return false
  for (let shift = -20; shift <= 20; shift++) {
    let x = 0, y = 0, xx = 0, yy = 0, xy = 0, n = 0
    for (let i = 0; i < a.length; i++) {
      const u = a[i], v = b[start + shift + i]
      if (v === undefined) continue
      n++; x += u; y += v; xx += u*u; yy += v*v; xy += u*v
    }
    if (n < Math.max(60, a.length * 0.75)) continue
    const vx = n * xx - x*x, vy = n * yy - y*y
    if (vx > n*n*2500 && vy > n*n*2500 && (n*xy - x*y) / Math.sqrt(vx*vy) >= 0.86) return true
  }
  return false
}
