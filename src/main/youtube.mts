import type { WebContents } from 'electron'
import type { Segment } from '../shared/speech.mts'

export function watchId(href: string) {
  const url = URL.parse(href)
  const id = url?.searchParams.get('v') ?? ''
  if (url?.origin === 'https://www.youtube.com' && url.pathname === '/watch' && /^[\w-]{11}$/.test(id)) return id
}

export function captionLanguage(href: string, id: string) {
  const url = URL.parse(href)
  if (url?.origin !== 'https://www.youtube.com' || url.pathname !== '/api/timedtext' ||
    url.searchParams.get('v') !== id || url.searchParams.get('fmt') !== 'json3') return
  const lang = url.searchParams.get('tlang') || url.searchParams.get('lang')
  if (lang && /^[a-z]{2,3}(-[\w-]{1,16})?$/i.test(lang)) return lang
}

export function captionRows(body: string) {
  if (Buffer.byteLength(body) > 2 * 1024 * 1024) return []
  const { events } = JSON.parse(body)
  const rows: Segment[] = []
  if (!Array.isArray(events) || events.length > 16000) return []
  for (const event of events) {
    if (!Array.isArray(event?.segs)) continue
    const text = event.segs.map((part: { utf8?: string }) => typeof part?.utf8 === 'string' ? part.utf8 : '').join('').replace(/\s+/gu,' ').trim()
    if (!text) continue
    const { tStartMs: startMs, dDurationMs: duration } = event
    if (!Number.isSafeInteger(startMs) || startMs < 0 || !Number.isSafeInteger(duration) || duration <= 0 ||
      startMs + duration > 86400000 || text.length > 500 || rows.length >= 4000) return []
    const previous = rows.at(-1)
    if (previous) {
      if (startMs <= previous.startMs) return []
      // Auto captions keep the preceding line in a rolling window. Render each phrase once.
      previous.endMs = Math.min(previous.endMs, startMs)
    }
    rows.push({ startMs, endMs: startMs + duration, text, zh: '' })
  }
  return rows
}

// Observe one normal CC response after translation is enabled. Never request a timedtext URL ourselves.
export function watchCaptions(wc: WebContents, session: number) {
  const id = watchId(wc.getURL())
  const debug = wc.debugger
  if (!id || debug.isAttached()) return
  let frame = '', closed = false
  const pending = new Map<string,string>()
  function close() {
    if (closed) return
    closed = true
    clearTimeout(timer)
    pending.clear()
    debug.removeListener('message', message)
    debug.removeListener('detach', close)
    if (!wc.isDestroyed() && debug.isAttached()) debug.detach()
  }
  function active() { return !closed && !wc.isDestroyed() && watchId(wc.getURL()) === id }
  function message(_event: Electron.Event, method: string, params: Record<string, unknown>) {
    const key = params.requestId
    if (typeof key !== 'string' || !active()) return
    if (method === 'Network.responseReceived' && params.frameId === frame && ['XHR','Fetch'].includes(String(params.type))) {
      const response = params.response as { url: string; status: number; mimeType: string }
      const language = captionLanguage(response.url, id!)
      if (language && response.status === 200 && /^(application\/json|text\/plain)$/i.test(response.mimeType) && pending.size < 4) pending.set(key,language)
    } else if (method === 'Network.loadingFailed') pending.delete(key)
    else if (method === 'Network.loadingFinished') {
      const language = pending.get(key)
      pending.delete(key)
      if (!language || Number(params.encodedDataLength) > 2 * 1024 * 1024) return
      void debug.sendCommand('Network.getResponseBody',{requestId:key}).then(result => {
        if (!active() || typeof result.body !== 'string') return
        const rows = captionRows(result.base64Encoded ? Buffer.from(result.body,'base64').toString() : result.body)
        if (!rows.length) return
        wc.send('guest:youtube-timeline', session, id, language, rows)
        close()
      }).catch(() => {})
    }
  }
  try { debug.attach('1.3') } catch { return }
  const timer = setTimeout(close, 30000)
  debug.once('detach', close)
  debug.on('message', message)
  void debug.sendCommand('Page.getFrameTree').then(async tree => {
    if (!active()) return
    frame = tree.frameTree.frame.id
    await debug.sendCommand('Network.enable', {maxTotalBufferSize:4194304, maxResourceBufferSize:2097152})
    if (active()) wc.send('guest:youtube-cc', session, id)
  }).catch(close)
  return close
}
