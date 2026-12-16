import { webUrl } from './policy.mts'

export type Candidate = { kind: 'audio' | 'hls' | 'dash' | 'mixed'; url: string }

export function observedMedia(origin: string, href: string, status: number, type: string, mime: string, size: number): Candidate | undefined {
  const url = URL.parse(href)
  if (!url || url.origin !== origin || !webUrl(href) || href.length > 2048 || url.search || url.hash ||
    (url.protocol !== 'https:' && url.hostname !== '127.0.0.1') || !['media', 'xhr'].includes(type)) return
  const content = mime.split(';')[0].trim().toLowerCase()
  if (status === 206 && Number.isSafeInteger(size) && size > 0) {
    if (content === 'video/mp4' && type === 'media') return { kind: 'mixed', url: url.href }
    if (content === 'audio/mp4' && /\.m4a$/i.test(url.pathname)) return { kind: 'audio', url: url.href }
  }
  if (type !== 'xhr' || status !== 200) return
  if (/\.m3u8$/i.test(url.pathname) && ['application/vnd.apple.mpegurl', 'application/x-mpegurl'].includes(content)) return { kind: 'hls', url: url.href }
  if (/\.mpd$/i.test(url.pathname) && content === 'application/dash+xml') return { kind: 'dash', url: url.href }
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
