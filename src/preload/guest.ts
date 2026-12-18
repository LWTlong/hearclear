import './site-login'
import { ipcRenderer } from 'electron'
import type { Media } from '../shared/browser'
import { connectSubtitles, liveVideo, subtitleTracks, syncSubtitles } from './captions'
import { mediaIdentity } from './page-captions'
import { controlledVideo } from './player'

ipcRenderer.on('guest:exit-fullscreen', () => {
  if (document.fullscreenElement) void document.exitFullscreen()
})

ipcRenderer.on('guest:clip-seek', (_event, startMs: number) => {
  if (location.protocol !== 'hc-video:') return
  const video = document.querySelector('video')
  if (video && startMs >= 0 && startMs < video.duration * 1000) video.currentTime = startMs / 1000
})

const observed = new WeakSet<Document>()
const visible = (node: Element) => node.checkVisibility({ visibilityProperty: true, opacityProperty: true })

// Some players pause synchronously when a click transfers focus to the toolbar.
let interrupted: { video: HTMLVideoElement; src: string; identity: string; until: number } | undefined
window.addEventListener('blur', event => {
  if (event.target !== window || !event.isTrusted || controlledVideo() || location.protocol === 'hc-video:') return
  interrupted = undefined
  const video = primaryVideo()
  if (!video || video.paused || video.ended || !video.currentSrc || video.srcObject) return
  const snapshot = interrupted = { video, src: video.currentSrc, identity: mediaIdentity(video), until: performance.now() + 600 }
  const cancel = () => { if (interrupted === snapshot) interrupted = undefined }
  const events = new AbortController()
  for (const name of ['play', 'emptied', 'seeking']) video.addEventListener(name, cancel, { signal: events.signal })
  for (const name of ['pointerdown', 'keydown', 'pagehide']) window.addEventListener(name, cancel, { capture: true, signal: events.signal })
  setTimeout(() => { if (!video.paused) cancel() }, 0)
  setTimeout(() => { events.abort(); cancel() }, 600)
}, true)

// The top-level isolated preload can inspect same-origin children without enabling Node in frames.
function primaryVideo() {
  if (location.origin === 'https://www.youtube.com' && location.pathname === '/watch') {
    const player = document.querySelector('#movie_player')
    const main = player?.querySelector<HTMLVideoElement>('video.html5-main-video') ?? player?.querySelector('video')
    if (player) return main && visible(main) && main.getBoundingClientRect().width ? main : undefined
  }
  const preferred = liveVideo() ?? interrupted?.video
  let best: HTMLVideoElement | undefined
  let bestScore = 0
  const area = innerWidth * innerHeight
  function scan(doc: Document, left: number, top: number, right: number, bottom: number, depth: number) {
    observe(doc)
    for (const el of doc.querySelectorAll('video,iframe')) {
      if (!visible(el)) continue
      const r = el.getBoundingClientRect()
      const x = Math.max(left, r.left), y = Math.max(top, r.top)
      const endX = Math.min(right, r.right), endY = Math.min(bottom, r.bottom)
      if (x >= endX || y >= endY) continue
      if (el.localName === 'iframe') {
        const child = (el as HTMLIFrameElement).contentDocument
        if (child && depth < 3) scan(child, x-r.left, y-r.top, endX-r.left, endY-r.top, depth+1)
      } else if (el.localName === 'video') {
        const video = el as HTMLVideoElement
        // A playing thumbnail must not replace the visible main player during a live pause.
        const score = (endX-x)*(endY-y) + (video.paused && video !== preferred ? 0 : area)
        if (score > bestScore) { best = video; bestScore = score }
      }
    }
  }
  scan(document, 0, 0, innerWidth, innerHeight, 0)
  return best
}

let previous = ''
function report(fromToolbar = false) {
  const video = controlledVideo() ?? primaryVideo()
  if (fromToolbar && interrupted) {
    const snapshot = interrupted
    interrupted = undefined
    if (video === snapshot.video && video.paused && !video.ended && !video.seeking && !video.srcObject &&
      video.currentSrc === snapshot.src && mediaIdentity(video) === snapshot.identity && !snapshot.identity.endsWith(':ad') &&
      document.hasFocus() && !document.hidden && performance.now() < snapshot.until) void video.play().catch(() => {})
  }
  syncSubtitles(video)
  const media: Media | null = video ? {
    playing: !video.paused && !video.ended,
    seconds: Math.round(video.currentTime * 1000) / 1000,
    duration: Number.isFinite(video.duration) ? video.duration : null,
    rate: video.playbackRate,
    tracks: subtitleTracks(video).length
  } : null
  const key = JSON.stringify(media)
  if (key !== previous) {
    previous = key
    ipcRenderer.send('guest:media', media)
  }
}

let pending = false
function schedule() {
  if (pending) return
  pending = true
  requestAnimationFrame(() => { pending = false; report() })
}
function observe(doc: Document) {
  if (observed.has(doc) || !doc.defaultView) return
  observed.add(doc)
  if (doc === document && location.origin === 'https://www.youtube.com') doc.addEventListener('seeking',schedule,true)
  for (const name of ['play', 'playing', 'waiting', 'pause', 'seeked', 'ratechange', 'loadedmetadata', 'durationchange', 'emptied', 'ended', 'timeupdate', 'scroll', 'resize', 'pageshow']) {
    doc.defaultView.addEventListener(name, schedule, { capture: true, passive: true })
  }
  doc.addEventListener('load', event => { if (['iframe', 'track'].includes((event.target as Element)?.localName)) schedule() }, true)
  const observer = new MutationObserver(records => {
    if (records.some(r => r.attributeName === 'controlslist' || (r.target.nodeType === 1 &&
      (r.target as Element).closest('.ytp-caption-window-container,.plyr__captions,.vjs-text-track-display,[target-id="engagement-panel-searchable-transcript"]')) || [...r.addedNodes, ...r.removedNodes].some(node =>
      node.nodeType === 1 && ((node as Element).matches('video,track,iframe,.ytp-caption-window-container') || (node as Element).querySelector('video,track,iframe,.ytp-caption-window-container'))))) schedule()
  })
  observer.observe(doc, { childList: true, subtree: true, attributeFilter: ['controlslist'] })
}
window.addEventListener('DOMContentLoaded', () => {
  observe(document)
  connectSubtitles(report)
  document.addEventListener('visibilitychange',schedule)
  schedule()
})
