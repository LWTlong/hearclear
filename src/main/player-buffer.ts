import type { WebContents } from 'electron'
import { setTimeout as delay } from 'node:timers/promises'

export type PublicVideo = { url: string; size: number; tag: string }

export function publicVideo(url: string, status: number, header: (name: string) => string | undefined): PublicVideo | undefined {
  const cache = header('cache-control') ?? ''
  const tag = header('etag') ?? ''
  const size = Number(status === 206 ? header('content-range')?.match(/\/(\d+)$/)?.[1] : header('content-length'))
  if (!Number.isSafeInteger(size) || size <= 0 || !/^"[^"\r\n]{1,200}"$/.test(tag) ||
    /private|no-store/i.test(cache) || !(/\bpublic\b/i.test(cache) || header('access-control-allow-origin') === '*') ||
    header('set-cookie') || /cookie|authorization|\*/i.test(header('vary') ?? '') ||
    !/^video\/mp4(?:;|$)/i.test(header('content-type') ?? '') || ![200, 206].includes(status)) return
  return { url, tag, size }
}

// Only after an explicit reload of this player. Never ask the debugger to issue a request.
export function playerBuffer(wc: WebContents, video: PublicVideo) {
  const debug = wc.debugger
  const parts: { start: number; data: Buffer }[] = []
  const streams = new Map<string, { begin: number; start: number; end: number; ready: Promise<void> }>()
  let frame = ''
  let closed = false, held = 0
  const { url, size, tag } = video
  function close() {
    if (closed) return
    closed = true
    parts.length = 0
    streams.clear()
    debug.removeListener('message', message)
    debug.removeListener('detach', close)
    if (!wc.isDestroyed() && debug.isAttached()) debug.detach()
  }
  function append(id: string, data: string) {
    const stream = streams.get(id)
    if (!stream || !data) return
    const bytes = Buffer.from(data, 'base64')
    if (stream.start + bytes.length > stream.end || bytes.length > 8 * 1024 * 1024) return close()
    parts.push({ start: stream.start, data: bytes })
    stream.start += bytes.length
    held += bytes.length
    // Keep the MP4 header and tail index while the middle of the file rolls forward.
    while (held > 12 * 1024 * 1024 || parts.length > 4096) {
      const index = parts.findIndex(p => p.start >= 524288 && p.start < size - 524288)
      if (index < 0) return close()
      held -= parts.splice(index, 1)[0].data.length
    }
  }
  function message(_event: Electron.Event, method: string, params: Record<string, unknown>) {
    const id = params.requestId
    if (closed || typeof id !== 'string') return
    if (method === 'Network.responseReceived') {
      const response = params.response as { url: string; status: number; headers: Record<string, string> }
      if (params.type !== 'Media' || params.frameId !== frame || response.url !== url) return
      const header = (name: string) => Object.entries(response.headers).find(([k]) => k.toLowerCase() === name)?.[1]
      const current = publicVideo(url, response.status, header)
      if (!current || current.tag !== tag || current.size !== size) return close()
      const range = header('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i)
      if ((response.status === 206) !== !!range) return close()
      const start = range ? Number(range[1]) : 0
      const end = range ? Number(range[2]) + 1 : size
      if (start >= end || end > size || streams.size >= 8) return close()
      const ready = debug.sendCommand('Network.streamResourceContent', { requestId: id }).then(result => {
        append(id, result.bufferedData)
      }).catch(() => {})
      streams.set(id, { begin: start, start, end, ready })
      return
    }
    const stream = streams.get(id)
    if (!stream) return
    const data = params.data
    if (method === 'Network.dataReceived' && typeof data === 'string') {
      stream.ready = stream.ready.then(() => append(id, data))
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      void stream.ready.then(async () => {
        // A short tail range may already be complete when streaming starts.
        if (!closed && method === 'Network.loadingFinished' && stream.start === stream.begin && stream.end - stream.begin <= 1048576) {
          const result = await debug.sendCommand('Network.getResponseBody', { requestId: id })
          if (result.base64Encoded && Buffer.from(result.body, 'base64').length === stream.end - stream.start) append(id, result.body)
        }
      }).catch(() => {}).finally(() => streams.delete(id))
    }
  }
  if (debug.isAttached()) throw Error('Debugger busy')
  debug.attach('1.3')
  debug.on('message', message)
  debug.once('detach', close)
  return {
    close,
    async prepare() {
      frame = (await debug.sendCommand('Page.getFrameTree')).frameTree.frame.id
      if (closed || !frame) throw Error('Player unavailable')
      await debug.sendCommand('Network.enable', { maxTotalBufferSize: 1048576, maxResourceBufferSize: 1048576 })
      if (!closed) await debug.sendCommand('Network.setCacheDisabled', { cacheDisabled: true })
    },
    loaded() {
      if (!closed) void debug.sendCommand('Network.setCacheDisabled', { cacheDisabled: false }).catch(close)
    },
    async read(start: number, end: number, signal: AbortSignal) {
      const limit = Math.min(size, end + 1)
      if (start < 0 || start >= limit || limit - start > 65536) throw Error('Invalid range')
      const data = Buffer.alloc(limit - start)
      let pos = start
      while (pos < limit) {
        if (closed) throw Error('Buffer closed')
        signal.throwIfAborted()
        const part = parts.find(p => p.start <= pos && p.start + p.data.length > pos)
        if (part) pos += part.data.copy(data, pos - start, pos - part.start)
        else await delay(60, undefined, { signal })
      }
      return { data, range: `bytes ${start}-${limit - 1}/${size}` }
    }
  }
}

export type PlayerBuffer = ReturnType<typeof playerBuffer>
