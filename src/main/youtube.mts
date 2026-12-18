import type { WebContents } from 'electron'
import { captionBytes, parseCaptions, parseTranscript, transcriptRequest } from './caption-parser.mts'

export function watchId(href: string) {
  const url = URL.parse(href)
  const id = url?.searchParams.get('v') ?? ''
  if (url?.origin === 'https://www.youtube.com' && url.pathname === '/watch' && /^[\w-]{11}$/.test(id)) return id
}

export function captionLanguage(href: string, id: string) {
  const url = URL.parse(href)
  if (url?.origin !== 'https://www.youtube.com' || url.pathname !== '/api/timedtext' || url.searchParams.get('v') !== id ||
    !['json3','vtt','srv1','srv2','srv3',''].includes(url.searchParams.get('fmt') ?? '')) return
  const lang = url.searchParams.get('tlang') || url.searchParams.get('lang')
  if (lang && /^[a-z]{2,3}(?:-[a-z\d]{2,8}){0,2}$/i.test(lang)) return lang
}

type Response = { language:string; key:string; auto:boolean; epoch:number; transcript?:boolean; accepted?:boolean }
type Parsed = ReturnType<typeof parseCaptions>

// One observer for this watch page, only after consent. Never replay a signed URL.
export function watchCaptions(wc: WebContents, id: string, epoch: () => number,
  status: (state: string, code?: number) => void, receive: (meta: Response, parsed: Parsed) => void) {
  const debug = wc.debugger
  let frame = '', closed = false, attached = false, reading = 0
  const pending = new Map<string,Response>()
  function active() { return !closed && !wc.isDestroyed() && watchId(wc.getURL()) === id }
  function close() {
    if (closed) return
    closed = true
    pending.clear()
    debug.removeListener('message', message)
    debug.removeListener('detach', detached)
    if (attached && !wc.isDestroyed() && debug.isAttached()) debug.detach()
  }
  function detached() {
    attached = false
    if (active()) status('DETACHED')
    close()
  }
  function message(_event: Electron.Event, method: string, params: Record<string, unknown>) {
    const key = params.requestId
    if (typeof key !== 'string' || !active()) return
    if (method === 'Network.requestWillBeSent' && params.frameId === frame) {
      pending.delete(key)
      const request = params.request as {url:string; method:string; postData?:string}
      const url = URL.parse(request.url)
      if (url?.origin !== 'https://www.youtube.com') return
      const transcript = url.pathname === '/youtubei/v1/get_transcript' && request.method === 'POST' && transcriptRequest(request.postData,id)
      const language = transcript ? 'und' : captionLanguage(request.url,id)
      if (!language) return
      if (pending.size + reading >= 4) { status('REQUEST_LIMIT'); return }
      const auto = url.searchParams.get('kind') === 'asr'
      const translated = url.searchParams.has('tlang')
      pending.set(key,{language, key: `${translated ? 't' : auto ? 'a' : ''}.${language}`,auto,epoch:epoch(),transcript})
    } else if (method === 'Network.responseReceived' && params.frameId === frame && ['XHR','Fetch'].includes(String(params.type))) {
      const response = params.response as { url: string; status: number }
      let meta = pending.get(key)
      const url = URL.parse(response.url)
      const language = captionLanguage(response.url,id)
      if (!meta && language && url && pending.size + reading < 4) {
        const auto = url.searchParams.get('kind') === 'asr'
        meta = { language,key:`${url.searchParams.has('tlang') ? 't' : auto ? 'a' : ''}.${language}`,auto,epoch:epoch() }
        pending.set(key,meta)
      }
      if (!meta) return
      status('RESPONSE', response.status)
      const valid = meta.transcript ? url?.origin === 'https://www.youtube.com' && url.pathname === '/youtubei/v1/get_transcript' : language === meta.language
      if (response.status !== 200 || !valid) pending.delete(key)
      else meta.accepted = true
    } else if (method === 'Network.loadingFailed' && pending.delete(key)) status('REQUEST_FAILED')
    else if (method === 'Network.loadingFinished') {
      const meta = pending.get(key)
      if (!meta) return
      pending.delete(key)
      if (!meta.accepted) return
      if (Number(params.encodedDataLength) > captionBytes) { status('BODY_LIMIT'); return }
      reading++
      void debug.sendCommand('Network.getResponseBody',{requestId:key}).then(result => {
        if (!active() || meta.epoch !== epoch()) return
        if (typeof result.body !== 'string') { status('BODY_UNAVAILABLE'); return }
        const body = result.base64Encoded ? Buffer.from(result.body,'base64').toString() : result.body
        if (!meta.transcript || !body.trim()) { receive(meta,parseCaptions(body,meta.auto)); return }
        const parsed = parseTranscript(body)
        const sample = parsed.rows.slice(0,4).map(r => r.text).join(' ')
        const language = parsed.selected || (/\p{Script=Han}/u.test(sample) && !/[ぁ-ヿ]/u.test(sample) ? 'zh' : 'und')
        receive({...meta,language,key:`u.${language}`},{...parsed,dropped:parsed.dropped + Number(parsed.truncated),format:'TRANSCRIPT',error:parsed.rows.length ? '' : 'NO_VALID_CUES'})
      }).catch(() => { if (active()) status('BODY_UNAVAILABLE') }).finally(() => { reading-- })
    }
  }
  if (debug.isAttached()) { status('BUSY'); return close }
  try { debug.attach('1.3'); attached = true } catch { status('ATTACH_FAILED'); return close }
  debug.once('detach', detached)
  debug.on('message', message)
  void debug.sendCommand('Page.getFrameTree').then(async tree => {
    if (!active()) return
    frame = tree.frameTree.frame.id
    await debug.sendCommand('Network.enable', { maxTotalBufferSize:captionBytes * 2, maxResourceBufferSize:captionBytes })
    if (active()) status('LISTENING')
  }).catch(() => { if (active()) status('NETWORK_FAILED'); close() })
  return close
}
