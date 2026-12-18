import { ipcRenderer } from 'electron'
import { mediaIdentity, playerCaption } from './page-captions'
import { observeYouTube } from './youtube'
import { captureVideo } from './live'
import { customPlayer, videoOverlay } from './video-overlay'
import { trimOverlap } from '../shared/live.mjs'
import { controlledVideo, openPlayer, returnToPage } from './player'
import type { SubtitleMode, SubtitleStatus } from '../shared/browser'
import { sameSpeech, speechWindow, type Segment, type SpeechBlock, type SpeechLanguage } from '../shared/speech.mjs'
import { escapeCue, maxSourceLength, windowCues } from '../shared/timeline.mjs'

let mode: SubtitleMode = 'off'
let session = 0
let generation = 0
let video: HTMLVideoElement | undefined
let mediaUrl = ''
let contentId = ''
let fromPlayer = false
let displayed = ''
let changedAt = 0
let captionStart = 0
let settle: ReturnType<typeof setTimeout> | undefined
let source: TextTrack | undefined
let timeline: { cues: VTTCue[]; language: string; owner?: TextTrack } | undefined
let youtube: ReturnType<typeof observeYouTube> | undefined
let nearby: Segment[] | undefined
let mountedRows: Segment[] | undefined
const mounted = new Map<number,VTTCue>()
function clearNearby() {
  for (const cue of mounted.values()) cue.track?.removeCue(cue)
  mounted.clear()
  nearby = mountedRows = undefined
}
let prepared: Segment[] | undefined
let parallel: TextTrack | undefined
let parallelElement: HTMLTrackElement | undefined
let sourceElement: HTMLTrackElement | undefined
let output: HTMLTrackElement | undefined
let outputUrl = ''
const fallback = new WeakMap<HTMLVideoElement, TextTrack>()
function outputTrack() {
  if (output?.readyState === HTMLTrackElement.LOADED) return output.track
  if (video) return fallback.get(video)
}
let status: SubtitleStatus | undefined
let offeredSrc = ''
let futureLines = 0
let deadline: ReturnType<typeof setTimeout> | undefined
let busy = false
let failed = false
const modes = new Map<TextTrack, TextTrackMode>()
const lines = new Map<VTTCue, { cue: VTTCue; text: string }>()
const cache = new Map<string, string>()
const blocks = new Map<number, SpeechBlock>()
const rendered = new Map<Segment, VTTCue>()
let canRead = false
let language: SpeechLanguage = 'en'
let listening = false
let live = false
let inline = false
let verifying = false
let reloading: AbortController | undefined
let restorePreload: (() => void) | undefined

function stopBuffer() {
  reloading?.abort()
  reloading = undefined
  restorePreload?.()
  restorePreload = undefined
}
let stopCapture: (() => void) | undefined
let liveCue: VTTCue | undefined

function reportRows(rows: Segment[]) {
  for (let i = 0; i < rows.length; i += 40) ipcRenderer.send('guest:lines', session, generation, rows.slice(i, i + 40))
}

let overlay: ReturnType<typeof videoOverlay> | undefined
function closeOverlay() {
  overlay?.close()
  overlay = undefined
}

function endCapture(keepCaption = false) {
  stopCapture?.()
  stopCapture = undefined
  if (keepCaption) return
  liveCue?.track?.removeCue(liveCue)
  liveCue = undefined
}

export function liveVideo() {
  return live && video?.currentSrc === mediaUrl && mediaIdentity(video) === contentId ? video : undefined
}

function liveSpeech(element: HTMLVideoElement, track: TextTrack) {
  if (stopCapture) return
  if (element.paused || element.ended || element.readyState < 3) { notify('awaitingAudio'); return }
  notify('live')
  const revision = generation
  function restricted() {
    if (revision !== generation) return
    invalidate(element.paused && !element.seeking && !element.ended)
    // The captured track may mute before the player's pause or waiting event arrives.
    if (element.paused || element.seeking || element.readyState < 3) { notify('awaitingAudio'); return }
    live = false
    notify('restricted')
  }
  const rate = element.playbackRate
  const chunks: { pcm: Int16Array; end: number }[] = []
  const pending: { row: Segment; lang: SpeechLanguage; cue: VTTCue }[] = []
  let decoding = false, translating = false
  let previous: Segment | undefined
  const active = () => revision === generation && live && element.currentSrc === mediaUrl && !element.seeking && !element.paused
  const expired = (end: number) => element.currentTime - end > 4 * rate

  async function translateLive() {
    translating = true
    while (pending.length && active()) {
      const { row, lang, cue } = pending.shift()!
      if (expired(row.endMs / 1000)) { notify('lagging'); continue }
      const zh = await ipcRenderer.invoke('guest:translate', session, revision, row.text, lang).catch(() => null)
      if (!active()) return
      if (!zh) {
        live = false
        stopCapture?.()
        stopCapture = undefined
        notify('failed')
        return
      }
      row.zh = zh
      reportRows([row])
      if (cue === liveCue && !expired(row.endMs / 1000)) {
        cue.endTime = Math.max(cue.endTime, element.currentTime + 1.6 * rate)
        cue.text = translated(row.text, zh)
        overlay?.draw()
      }
    }
    translating = false
  }

  async function pump() {
    decoding = true
    while (chunks.length && active()) {
      const { pcm, end } = chunks.shift()!
      if (expired(end)) { notify('lagging'); continue }
      const block: (SpeechBlock & { language: SpeechLanguage }) | null = await ipcRenderer.invoke('guest:pcm', session, revision, pcm).catch(() => null)
      if (!active()) return
      if (!block) { restricted(); return }
      if (expired(end)) { notify('lagging'); continue }
      notify('live')
      if (!block.segments.length) continue
      const origin = end * 1000 - pcm.length / 16 * rate
      const startMs = Math.max(0, Math.round(origin + block.segments[0].startMs * rate))
      const endMs = Math.round(origin + block.segments.at(-1)!.endMs * rate)
      let text = block.segments.map(s => s.text).join(' ')
      if (previous && previous.endMs > startMs) text = trimOverlap(previous.text, text)
      if (!text || startMs >= endMs || text.length > maxSourceLength) continue
      const row = { startMs, endMs, text, zh: '' }
      previous = row
      reportRows([row])
      liveCue?.track?.removeCue(liveCue)
      // Preserve the actual media interval for replay. Give late text reading time on screen.
      liveCue = new VTTCue(startMs / 1000, Math.max(endMs / 1000 + 3 * rate, element.currentTime + 2 * rate), escapeCue(text))
      track.addCue(liveCue)
      if (mode === 'bilingual') {
        if (pending.length >= 3) { pending.shift(); notify('lagging') }
        pending.push({ row, lang: block.language, cue: liveCue })
        if (!translating) void translateLive()
      }
    }
    decoding = false
  }
  try {
    stopCapture = captureVideo(element, (pcm, end) => {
      if (!active()) return
      if (chunks.length >= 3) { chunks.shift(); notify('lagging') }
      chunks.push({ pcm, end })
      if (!decoding) void pump()
    }, restricted)
  } catch { restricted() }
}
let filling = true
let lastAhead = -1
let demoPlay = false
let hold: ReturnType<typeof setTimeout> | undefined

function releasePlayback(resume: boolean) {
  if (!hold) return
  clearTimeout(hold)
  hold = undefined
  ipcRenderer.send('guest:buffering', session, false)
  if (resume && video?.paused && !video.ended && video.currentSrc === mediaUrl && video.isConnected) {
    void video.play().catch(() => {})
  }
}

function waitForSpeech(element: HTMLVideoElement) {
  if (element.paused || element.ended || hold) return
  element.pause()
  ipcRenderer.send('guest:buffering', session, true)
  hold = setTimeout(() => releasePlayback(true), 10000)
}

export function subtitleTracks(element: HTMLVideoElement) {
  return Array.from(element.textTracks).filter(t => t !== output?.track && t !== fallback.get(element) && ['subtitles', 'captions'].includes(t.kind))
}

function notify(next: SubtitleStatus, ahead = 0) {
  const src = next === 'missing' && video && !source?.cues?.length && permitsRead(video) ? mediaUrl : ''
  if (mode === 'off' || (status === next && src === offeredSrc && futureLines === ahead)) return
  status = next
  offeredSrc = src
  futureLines = ahead
  ipcRenderer.send('guest:status', session, next, src, ahead)
}

function invalidate(keepCaption = false) {
  clearTimeout(settle)
  settle = undefined
  displayed = ''
  if (verifying) {
    verifying = false
    clearTimeout(deadline)
    notify('missing')
  }
  generation++
  endCapture(keepCaption)
  if (!keepCaption) closeOverlay()
  busy = false
  filling = true
  lastAhead = -1
  for (const cue of rendered.values()) cue.track?.removeCue(cue)
  rendered.clear()
  for (const { cue } of lines.values()) cue.track?.removeCue(cue)
  lines.clear()
  clearNearby()
  if (session) ipcRenderer.send('guest:reset', session, generation)
  youtube?.reset()
}

function playbackEvent(event: Event) {
  if (event.target !== video || reloading) return
  if (event.type === 'play' || event.type === 'seeking') demoPlay = false
  if (event.type === 'emptied') detach()
  else if (event.type === 'play') releasePlayback(false)
  else if (event.type === 'seeking' || live || verifying) {
    invalidate(live && event.type === 'pause' && !!video && !video.seeking && !video.ended)
  }
}
const playbackEvents = ['play', 'pause', 'ratechange', 'waiting', 'seeking', 'emptied']

function clearSourceTracks() {
  parallel?.removeEventListener('cuechange', refreshSource)
  parallelElement?.removeEventListener('load', refreshSource)
  parallel = undefined
  parallelElement = undefined
  source?.removeEventListener('cuechange', refreshSource)
  sourceElement?.removeEventListener('load', refreshSource)
  sourceElement = undefined
  source = undefined
}

function detach() {
  stopBuffer()
  demoPlay = false
  for (const name of playbackEvents) video?.removeEventListener(name, playbackEvent)
  releasePlayback(false)
  blocks.clear()
  fromPlayer = inline = verifying = false
  listening = live = false
  clearTimeout(deadline)
  deadline = undefined
  invalidate()
  if (session) ipcRenderer.send('guest:source', session, generation)
  timeline = undefined
  clearSourceTracks()
  const alternate = video && fallback.get(video)
  if (alternate) alternate.mode = 'disabled'
  if (output) {
    URL.revokeObjectURL(outputUrl)
    output.remove()
    output = undefined
  }
  for (const [track, original] of modes) track.mode = original
  modes.clear()
  cache.clear()
  video = undefined
  failed = false
  status = undefined
}

function setMode(track: TextTrack, next: TextTrackMode) {
  if (track.mode === next) return
  if (!modes.has(track)) modes.set(track, track.mode)
  track.mode = next
}

function translated(text: string, zh: string) {
  if (!zh) return escapeCue(text)
  return `${escapeCue(text)}\n<b>${escapeCue(zh)}</b>`
}

async function request(text: string) {
  const revision = generation
  busy = true
  const result: unknown = await ipcRenderer.invoke('guest:translate', session, revision, text, (timeline?.language ?? source?.language)?.split('-')[0] || language).catch(() => null)
  if (generation !== revision) return
  busy = false
  if (typeof result !== 'string' || !result) {
    failed = true
    notify('failed')
    return
  }
  // Session-only cache: 1,000 entries × at most 2,000 UTF-16 units per pair.
  if (cache.size >= 1000) cache.delete(cache.keys().next().value!)
  cache.set(text, result)
  for (const row of lines.values()) {
    if (row.text === text) {
      row.cue.text = translated(text, result)
      reportRows([trackRow(row.cue, text, result)])
    }
  }
  fill()
  overlay?.draw()
}

function trackRow(cue: VTTCue, text: string, zh: string): Segment {
  return { startMs: Math.round(cue.startTime * 1000), endMs: Math.round(cue.endTime * 1000), text, zh }
}

function isVtt(cue: TextTrackCue): cue is VTTCue {
  return 'getCueAsHTML' in cue && typeof cue.getCueAsHTML === 'function'
}

function fillPair(zh: TextTrack, original: TextTrack, target: TextTrack, now: number) {
  if (!zh.cues || !original.cues) return
  const sourceRows = [...windowCues(original.cues, original.activeCues, now)].filter(isVtt)
  const chineseRows = windowCues(zh.cues, zh.activeCues, now)
  for (const [row, value] of lines) {
    if (!chineseRows.has(row)) { value.cue.track?.removeCue(value.cue); lines.delete(row) }
  }
  const added: Segment[] = []
  for (const line of chineseRows) {
    if (!isVtt(line) || lines.has(line) || !Number.isFinite(line.endTime) || line.endTime <= line.startTime) continue
    const chinese = line.getCueAsHTML().textContent?.trim()
    if (!chinese) continue
    const match = sourceRows.find(s => Math.abs(s.startTime-line.startTime) <= 0.35 && Math.abs(s.endTime-line.endTime) <= 0.5 &&
      s.endTime > line.startTime && s.startTime < line.endTime)
    const text = match?.getCueAsHTML().textContent?.trim() ?? ''
    const cue = new VTTCue(line.startTime, line.endTime, text ? translated(text, chinese) : escapeCue(chinese))
    lines.set(line, { cue, text })
    target.addCue(cue)
    if (text && text.length <= maxSourceLength && chinese.length <= 1500) added.push(trackRow(cue, text, chinese))
  }
  reportRows(added)
  notify('ready')
}

function fill() {
  const target = outputTrack()
  const chinese = /^zh($|-)/i.test(timeline?.language ?? '')
  const cues = timeline?.cues ?? source?.cues
  if (!video || !cues || !target || video.seeking || mode !== 'bilingual') return
  const window = windowCues<TextTrackCue>(cues, timeline?.cues ?? source?.activeCues ?? null, video.currentTime)
  for (const [original, row] of lines) {
    if (!window.has(original)) {
      row.cue.track?.removeCue(row.cue)
      lines.delete(original)
    }
  }
  const added: Segment[] = []
  let first = true
  let ready = false
  let ahead = 0
  for (const original of window) {
    if (!isVtt(original) || !Number.isFinite(original.endTime) || original.endTime <= original.startTime) continue
    let row = lines.get(original)
    if (!row) {
      const text = original.getCueAsHTML().textContent?.trim() ?? ''
      if (!text) continue
      const zh = chinese ? text : prepared?.[Number(original.id) - 1]?.zh ?? cache.get(text)
      const cue = new VTTCue(original.startTime, original.endTime, zh && !chinese ? translated(text, zh) : escapeCue(text))
      target.addCue(cue)
      row = { cue, text }
      lines.set(original, row)
      if (text.length <= maxSourceLength) added.push(trackRow(cue, text, zh ?? ''))
    }
    const hit = chinese || !!prepared?.[Number(original.id) - 1]?.zh || cache.has(row.text)
    if (hit && row.cue.startTime > video.currentTime) ahead++
    if (first) { ready = hit; first = false }
    if (!hit && !busy && !failed && row.text.length <= maxSourceLength) void request(row.text)
  }
  reportRows(added)
  if (ready || failed || !busy) releasePlayback(true)
  notify(failed ? 'failed' : ready ? 'ready' : busy ? 'translating' : lines.size ? 'failed' : 'waiting', ahead)
}

function cancelInline() {
  stopBuffer()
  inline = verifying = listening = false
  releasePlayback(true)
  blocks.clear()
  invalidate()
  notify('missing')
}

function permitsRead(element: HTMLVideoElement) {
  return !element.mediaKeys && !element.srcObject && !element.matches('[controlslist~="nodownload" i]') && Number.isFinite(element.duration) && element.duration > 0
}

async function listen(startMs: number, durationMs: number) {
  const revision = generation
  busy = true
  const alternate = document.querySelector<HTMLLinkElement>('link[rel="alternate"][type="audio/mp4"], link[rel="alternate"][type="application/vnd.apple.mpegurl"]')?.href ?? ''
  const block: SpeechBlock | 'waiting' | null = await ipcRenderer.invoke('guest:listen', session, revision, {
    src: mediaUrl, alternate, startMs, durationMs, language
  }).catch(() => null)
  if (generation !== revision) return
  if (block === 'waiting') {
    // The player may buffer less than our 45-second target. Keep completed captions at the edge.
    setTimeout(() => {
      if (generation !== revision) return
      busy = false
      if (!video?.paused) refreshSource()
    }, 1000)
    return
  }
  busy = false
  if (!block) {
    if (inline) return cancelInline()
    if (controlledVideo() && !blocks.size) return returnToPage(true, !!hold)
    failed = true
    releasePlayback(true)
    notify('speechError')
    return
  }
  blocks.set(startMs, block)
  if (blocks.size > 32) {
    const now = (video?.currentTime ?? 0) * 1000
    const farthest = [...blocks.keys()].sort((a, b) => Math.abs(b - now) - Math.abs(a - now))[0]
    blocks.delete(farthest)
  }
  refreshSource()
}

function fillSpeech(element: HTMLVideoElement, track: TextTrack) {
  const now = Math.floor(element.currentTime * 1000)
  const duration = Math.round(element.duration * 1000)
  const { start, ahead, next } = speechWindow(blocks, now, duration, filling)
  filling = next !== null
  const current = blocks.get(start)
  const visible: Segment[] = []
  for (const block of [...blocks.values()].sort((a, b) => a.startMs - b.startMs)) {
    for (const segment of block.segments) {
      if (segment.endMs <= now - 15000 || segment.startMs > now + 60000) continue
      const previous = visible.at(-1)
      if (previous && sameSpeech(previous, segment)) {
        if (previous.text.length >= segment.text.length) continue
        visible.pop()
      }
      visible.push(segment)
    }
  }
  for (const [segment, cue] of rendered) {
    if (!visible.includes(segment)) { cue.track?.removeCue(cue); rendered.delete(segment) }
  }
  const added: Segment[] = []
  for (const segment of visible) {
    if (rendered.has(segment)) continue
    const text = mode === 'original' ? escapeCue(segment.text) : translated(segment.text, segment.zh)
    const cue = new VTTCue(segment.startMs / 1000, segment.endMs / 1000, text)
    track.addCue(cue)
    rendered.set(segment, cue)
    added.push(segment)
  }
  reportRows(added)
  if (current) {
    releasePlayback(true)
    if (demoPlay && element.paused) {
      demoPlay = false
      void element.play().catch(() => {})
    }
  }
  const backend = current?.backend ?? blocks.values().next().value?.backend
  if (backend && lastAhead !== ahead) {
    lastAhead = ahead
    ipcRenderer.send('guest:ahead', session, generation, backend, ahead)
  }
  if (next !== null && blocks.has(next)) { notify('failed'); return }
  const future = visible.filter(s => s.zh && s.startMs > now && s.startMs < now + ahead * 1000).length
  notify(failed ? 'speechError' : !current ? 'listening' : current.segments.length ? 'ready' : 'silence', future)
  if (next !== null && !busy && !failed) void listen(next, duration)
}

function refreshSource() {
  syncSubtitles(video)
}

async function translatePlayerLine(element: HTMLVideoElement, target: TextTrack, text: string) {
  if (!text || busy || failed || displayed === text) return
  displayed = text
  changedAt = performance.now()
  captionStart = element.currentTime
  const revision = generation
  if (settle) return
  // Rolling captions keep growing. Sample the latest words without restarting the timer on every repaint.
  settle = setTimeout(async () => {
    settle = undefined
    if (revision !== generation || !fromPlayer || mode !== 'bilingual') return
    const line = playerCaption(element)
    if (!line) { displayed = ''; return }
    displayed = line
    busy = true
    const zh = cache.get(line) ?? await ipcRenderer.invoke('guest:translate', session, revision, line, language).catch(() => null)
    if (revision !== generation || !fromPlayer) return
    busy = false
    if (!zh) { failed = true; notify('failed'); return }
    if (cache.size >= 1000) cache.delete(cache.keys().next().value!)
    cache.set(line, zh)
    if (element.currentSrc !== mediaUrl) return
    const visible = playerCaption(element)
    if (visible.includes(line)) {
      liveCue?.track?.removeCue(liveCue)
      const until = Math.max(captionStart + 0.5, element.currentTime + 3 * element.playbackRate)
      liveCue = new VTTCue(captionStart, until, escapeCue(zh))
      liveCue.line = -5
      target.addCue(liveCue)
      reportRows([trackRow(liveCue, line, zh)])
    }
    if (visible !== line) refreshSource()
  }, 260)
}

export function syncSubtitles(element: HTMLVideoElement | undefined) {
  if (mode === 'off' || reloading) return
  const identity = mediaIdentity(element)
  if (identity !== contentId || element !== video || mediaUrl !== (element?.currentSrc ?? '') || (!live && source && video && !subtitleTracks(video).includes(source))) {
    detach()
    contentId = identity
    video = element
    for (const name of playbackEvents) video?.addEventListener(name, playbackEvent)
    mediaUrl = element?.currentSrc ?? ''
  }
  if (!video || video.seeking || identity.endsWith(':ad')) return
  if ((inline || verifying) && !permitsRead(video)) return cancelInline()
  const tracks = subtitleTracks(video)
  if (nearby && youtube && identity === `${youtube.watch}:video`) {
    const target = fallback.get(video) ?? video.addTextTrack('subtitles', 'HearClear · 双语', 'zh-Hans')
    fallback.set(video,target)
    for (const track of tracks) if (track.mode === 'showing') setMode(track,'hidden')
    if (overlay?.track !== target) closeOverlay()
    overlay ??= videoOverlay(video,target,() => true, state => youtube?.paint(state))
    if (target.mode === 'disabled') target.mode = 'hidden'
    if (mountedRows === nearby && target.cues?.length === mounted.size) { overlay.draw(); return }
    mountedRows = nearby
    const keep = new Set(nearby.map(row => row.startMs))
    for (const [start,cue] of mounted) if (!keep.has(start)) { cue.track?.removeCue(cue); mounted.delete(start) }
    for (const row of nearby) {
      const value = mode === 'original' ? escapeCue(row.text) : translated(row.text,row.zh)
      let cue = mounted.get(row.startMs)
      if (!cue || !cue.track) {
        cue = new VTTCue(row.startMs/1000,row.endMs/1000,value)
        target.addCue(cue)
        mounted.set(row.startMs,cue)
      } else {
        if (cue.text !== value) cue.text = value
        if (cue.endTime !== row.endMs/1000) cue.endTime = row.endMs/1000
      }
    }
    overlay.draw()
    return
  }
  if (!source || !tracks.includes(source) || !source.cues?.length) {
    const readable = tracks.filter(track => track.cues?.length)
    const choices = readable.length ? readable : tracks
    const chinese = choices.find(track => /^zh($|-)/i.test(track.language))
    const other = choices.find(track => !/^zh($|-)/i.test(track.language) && track.mode === 'showing') ??
      choices.find(track => track.language.split('-')[0] === language) ?? choices.find(track => !/^zh($|-)/i.test(track.language)) ??
      tracks.find(track => !/^zh($|-)/i.test(track.language))
    const preferred = (mode === 'bilingual' ? chinese : undefined) ?? other ?? choices[0]
    if (source !== preferred) clearSourceTracks()
    source = preferred
    if (source && source === chinese && other) {
      parallel = other
      parallelElement = Array.from(video.querySelectorAll('track')).find(el => el.track === other)
      parallelElement?.addEventListener('load', refreshSource)
      parallel.addEventListener('cuechange', refreshSource)
      if (parallel.mode === 'disabled') setMode(parallel, 'hidden')
    }
    sourceElement = Array.from(video.querySelectorAll('track')).find(el => el.track === source)
    sourceElement?.addEventListener('load', refreshSource)
    source?.addEventListener('cuechange', refreshSource)
  }
  if (source && source.mode === 'disabled') {
    // Some MSE players fetch subtitle segments only when their empty track is selected.
    const lazy = sourceElement && !sourceElement.src && mediaUrl.startsWith('blob:') && !modes.has(source) && !live && !listening && !verifying
    setMode(source, lazy ? 'showing' : 'hidden')
  }
  // Some players disable the selected track again when we hide its native rendering.
  if (source?.cues?.length && sourceElement && !sourceElement.src && mediaUrl.startsWith('blob:') &&
    source.cues.length <= 2000 && mode === 'bilingual' && !/^zh($|-)/i.test(source.language) &&
    (!timeline || (timeline.owner === source && timeline.cues.length !== source.cues.length))) {
    timeline = { cues: Array.from(source.cues).filter(isVtt), language: source.language, owner: source }
  }
  // The adapter validates cue ownership even when CDP takes a moment to attach after SPA navigation.
  if (source?.cues?.length && !live && !listening && location.origin === 'https://www.youtube.com' && location.pathname === '/watch' && /^[\w-]{11}:video$/.test(identity)) return
  const caption = !timeline && !source?.cues?.length && !listening && !verifying && mode === 'bilingual' ? playerCaption(video) : ''
  if (timeline || source?.cues?.length) {
    clearTimeout(deadline)
    deadline = undefined
    if (listening || live || verifying || fromPlayer) {
      if (inline || verifying) ipcRenderer.send('guest:source', session, generation)
      stopBuffer()
      fromPlayer = verifying = inline = false
      invalidate()
      blocks.clear()
      listening = live = failed = false
    }
  } else if (caption) {
    if (live) {
      live = false
      invalidate()
    }
    fromPlayer = true
    clearTimeout(deadline)
    deadline = undefined
    if (!failed) notify('line')
  } else if (fromPlayer) {
    liveCue?.track?.removeCue(liveCue)
    liveCue = undefined
    if (performance.now() - changedAt < 4000) return
    fromPlayer = false
    invalidate()
  } else if (verifying) return
  else if (!listening && !live) {
    const controlled = controlledVideo() === video
    const readable = (canRead || controlled) && mediaUrl && Number.isFinite(video.duration) && video.duration > 0
    if (!deadline) {
      if (readable) waitForSpeech(video)
      notify('waiting')
      if (readable && (controlled || location.protocol === 'hc-video:')) listening = true
      else deadline = setTimeout(() => {
        if (source?.cues?.length) return refreshSource()
        if (!canRead || !video || !mediaUrl || !Number.isFinite(video.duration)) { notify('missing'); return }
        listening = true
        refreshSource()
      }, 2500)
    }
    if (!listening) {
      // Metadata can arrive after the initial subtitle wait has expired.
      if (status === 'missing') notify('missing')
      return
    }
  }
  const alreadyChinese = !timeline && !fromPlayer && !listening && /^zh($|-)/i.test(source?.language ?? '')
  const paired = alreadyChinese && !!parallel?.cues?.length && tracks.includes(parallel)
  const native = !live && !listening && (mode === 'original' || (alreadyChinese && !paired))
  const custom = !native && (!fromPlayer || !!contentId) && customPlayer(video)
  if (custom && !output && !fallback.has(video)) {
    fallback.set(video, video.addTextTrack('subtitles', 'HearClear · 双语', 'zh-Hans'))
  }
  if (!native && !output && !fallback.has(video)) {
    // Chromium clears programmatic cues if an empty <track> fails its initial load.
    const track = document.createElement('track')
    output = track
    track.kind = 'subtitles'
    track.label = 'HearClear · 双语'
    outputUrl = URL.createObjectURL(new Blob(['WEBVTT\n\n'], { type: 'text/vtt' }))
    track.src = outputUrl
    track.onload = () => { if (track === output) syncSubtitles(video) }
    track.onerror = () => {
      if (track !== output || !video) return
      // A page's media CSP may disallow blob: tracks. The native programmatic track is reusable.
      fallback.set(video, video.addTextTrack('subtitles', track.label, 'zh-Hans'))
      track.remove()
      refreshSource()
    }
    video.append(track)
    track.track.mode = 'hidden'
  }
  const target = outputTrack()
  if (!native && !target) return
  for (const track of tracks) {
    if (track === source) setMode(track, native ? 'showing' : 'hidden')
    else if (track.mode === 'showing') setMode(track, 'hidden')
  }
  if (!custom || overlay?.track !== target) closeOverlay()
  if (native) {
    if (target) target.mode = 'disabled'
    releasePlayback(true)
    notify(alreadyChinese ? 'chinese' : 'ready')
    return
  }
  if (!target) return
  if (custom) {
    overlay ??= videoOverlay(video, target, () => !!timeline && !timeline.owner)
    overlay.draw()
  } else target.mode = 'showing'
  if (fromPlayer) void translatePlayerLine(video, target, caption)
  else if (paired && source && parallel && !live) fillPair(source, parallel, target, video.currentTime)
  else if (live) liveSpeech(video, target)
  else if (listening) fillSpeech(video, target)
  else fill()
}

export function connectSubtitles(refresh: (fromToolbar?: boolean) => void) {
  ipcRenderer.on('guest:youtube-start', (_event, id: number, watch: string) => {
    if (session !== id || mode === 'off' || location.origin !== 'https://www.youtube.com') return
    youtube?.close()
    youtube = observeYouTube(id,watch,() => ({video,generation,tracks:video ? subtitleTracks(video) : [],hasWindow:(nearby?.length ?? 0) > 1}),refresh)
  })
  ipcRenderer.on('guest:youtube-window', (_event, id: number, rev:number, watch:string, version:number, rows:Segment[] | null) => {
    if (session !== id || generation !== rev || mode === 'off' || !video || youtube?.watch !== watch ||
        contentId !== `${watch}:video` || mediaIdentity(video) !== contentId || video.currentSrc !== mediaUrl) return
    if (!nearby || !rows) {
      clearTimeout(deadline)
      deadline = undefined
      clearTimeout(settle)
      settle = undefined
      fromPlayer = listening = live = verifying = failed = busy = false
      displayed = ''
      endCapture()
      closeOverlay()
      clearNearby()
      for (const {cue} of lines.values()) cue.track?.removeCue(cue)
      lines.clear()
      for (const cue of rendered.values()) cue.track?.removeCue(cue)
      rendered.clear()
      status = undefined
      releasePlayback(true)
    }
    youtube.window(version)
    nearby = rows ?? undefined
    if (rows && video.seeking) youtube.paint('等待画面')
    refresh()
  })
  let imported: HTMLTrackElement | undefined
  ipcRenderer.on('guest:import', (_event, vtt: string, translatedRows?: Segment[]) => {
    if (location.protocol !== 'hc-video:') return
    prepared = translatedRows
    if (imported) {
      URL.revokeObjectURL(imported.src)
      imported.remove()
      imported = undefined
    }
    const target = document.querySelector('video')
    if (target && vtt) {
      imported = document.createElement('track')
      imported.kind = 'subtitles'
      imported.label = '外挂字幕'
      imported.src = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }))
      target.append(imported)
      imported.track.mode = 'showing'
    }
    refresh()
  })
  ipcRenderer.on('guest:demo', (_event, id: number) => {
    if (location.protocol === 'hc-video:' && session === id && video?.paused && mode !== 'off') demoPlay = true
  })
  ipcRenderer.on('guest:seek', (_event, id: number, revision: number, startMs: number) => {
    if (id === session && revision === generation && video && video.currentSrc === mediaUrl && Number.isFinite(video.duration) && startMs < video.duration * 1000) {
      video.currentTime = startMs / 1000
    }
  })
  ipcRenderer.on('guest:player', (_event, id: number, src: string) => {
    if (id !== session) return
    if (!src) return returnToPage(false, !!hold)
    if (status !== 'missing' || !video || !permitsRead(video) || source?.cues?.length || mediaUrl !== src) return ipcRenderer.send('guest:player', id, 'failed')
    openPlayer(video, src, state => {
      ipcRenderer.send('guest:player', id, state)
      if (id === session) refresh()
    })
  })
  ipcRenderer.on('guest:rebuffer', (_event, id: number, revision: number, src: string) => {
    if (id !== session || revision !== generation || status !== 'missing' || reloading) return
    const target = video
    notify('listening')
    if (!target || target.ownerDocument !== document || target.currentSrc !== src || mediaUrl !== src ||
      !permitsRead(target) || source?.cues?.length) return cancelInline()
    const time = target.currentTime, rate = target.playbackRate, playing = !target.paused
    const duration = target.duration, preload = target.getAttribute('preload')
    const controller = reloading = new AbortController()
    const signal = controller.signal
    const timeout = setTimeout(() => finish(false), 35000)
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
    restorePreload = () => {
      if (target.getAttribute('preload') !== 'auto') return
      if (preload === null) target.removeAttribute('preload')
      else target.setAttribute('preload', preload)
    }
    function finish(ok: boolean) {
      if (reloading !== controller || !target) return
      reloading = undefined
      controller.abort()
      if (!ok || !target.isConnected || !permitsRead(target) || target.currentSrc !== src || revision !== generation) return cancelInline()
      ipcRenderer.send('guest:buffer-loaded', id, revision)
      inline = listening = true
      clearTimeout(deadline)
      refresh()
    }
    target.addEventListener('error', () => finish(false), { once: true, signal })
    target.addEventListener('loadedmetadata', () => {
      if (target.currentSrc !== src || !permitsRead(target) || Math.abs(target.duration - duration) > 0.2) return finish(false)
      if (!target.seeking && Math.abs(target.currentTime - time) < 0.05) return finish(true)
      target.addEventListener('seeked', () => finish(true), { once: true, signal })
      if (!target.seeking) target.currentTime = time
    }, { once: true, signal })
    target.preload = 'auto'
    target.load()
    // Set the default playback position even if the user stops translation during loading.
    target.currentTime = time
    target.playbackRate = rate
    if (playing) void target.play().catch(() => {})
  })
  ipcRenderer.on('guest:inline', async (_event, id: number, revision: number, src: string, check: boolean) => {
    if (id !== session || revision !== generation || status !== 'missing' || !video || mediaUrl !== src || video.currentSrc !== src || source?.cues?.length) return
    const target = video
    notify('listening')
    if (!permitsRead(target)) return cancelInline()
    function start() {
      if (revision !== generation || target.currentSrc !== src) return
      clearTimeout(deadline)
      verifying = false
      inline = listening = true
      waitForSpeech(target)
      refresh()
    }
    if (!check) return start()
    if (target.paused || target.playbackRate !== 1) return cancelInline()
    verifying = true
    deadline = setTimeout(() => { if (verifying && revision === generation) cancelInline() }, 14000)
    let comparing = false
    try {
      stopCapture = captureVideo(target, async (pcm, end) => {
        if (!verifying || revision !== generation || comparing || pcm.length < 10400) return
        comparing = true
        const matches = await ipcRenderer.invoke('guest:verify', session, revision, src, pcm, Math.round(end * 1000), Math.round(target.duration * 1000)).catch(() => false)
        if (revision !== generation || !verifying) return
        comparing = false
        if (matches === 'more') return
        endCapture()
        if (matches === true) start()
        else cancelInline()
      }, () => { if (verifying && revision === generation) cancelInline() })
    } catch { cancelInline() }
  })
  ipcRenderer.on('guest:live', (_event, id: number, revision: number) => {
    if (id !== session || revision !== generation || status !== 'missing' || !video || video.currentSrc !== mediaUrl) return
    mode = 'bilingual'
    live = true
    notify('awaitingAudio')
    refresh(true)
  })
  ipcRenderer.on('guest:language', (_event, id: number, next: SpeechLanguage) => {
    if (id !== session || language === next) return
    language = next
    if (live || listening) {
      invalidate()
      blocks.clear()
      failed = false
    }
    refresh(true)
  })
  ipcRenderer.on('guest:display', (_event, id: number, next: SubtitleMode) => {
    if (id !== session) return
    mode = next
    mountedRows = undefined
    for (const [segment, cue] of rendered) {
      cue.text = mode === 'original' ? escapeCue(segment.text) : translated(segment.text, segment.zh)
    }
    refresh()
  })
  ipcRenderer.on('guest:playNow', (_event, id: number) => {
    if (id === session) releasePlayback(true)
  })
  ipcRenderer.on('guest:subtitles', (_event, next: SubtitleMode, id: number, allowed: boolean, lang: SpeechLanguage) => {
    youtube?.close()
    youtube = undefined
    returnToPage(false, !!hold)
    releasePlayback(true)
    detach()
    mode = next
    session = id
    canRead = allowed
    language = lang
    if (next !== 'off') refresh(!allowed)
  })
  window.addEventListener('pagehide', () => { youtube?.close(); youtube = undefined; detach(); mode = 'off'; session = 0 })
}
