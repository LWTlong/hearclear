import { ipcRenderer } from 'electron'
import type { Media } from '../shared/browser'
import { connectSubtitles, subtitleTracks, syncSubtitles } from './captions'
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

// The top-level isolated preload can inspect same-origin children without enabling Node in frames.
function primaryVideo() {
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
        const score = (endX-x)*(endY-y) + (video.paused ? 0 : area)
        if (score > bestScore) { best = video; bestScore = score }
      }
    }
  }
  scan(document, 0, 0, innerWidth, innerHeight, 0)
  return best
}

let previous = ''
function report() {
  const video = controlledVideo() ?? primaryVideo()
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
  for (const name of ['play', 'playing', 'waiting', 'pause', 'seeked', 'ratechange', 'loadedmetadata', 'emptied', 'ended', 'timeupdate', 'scroll', 'resize', 'pageshow']) {
    doc.defaultView.addEventListener(name, schedule, { capture: true, passive: true })
  }
  doc.addEventListener('load', event => { if ((event.target as Element)?.localName === 'iframe') schedule() }, true)
  const observer = new MutationObserver(records => {
    if (records.some(r => [...r.addedNodes, ...r.removedNodes].some(node =>
      node.nodeType === 1 && ((node as Element).matches('video,track,iframe') || (node as Element).querySelector('video,track,iframe'))))) schedule()
  })
  observer.observe(doc, { childList: true, subtree: true })
}
window.addEventListener('DOMContentLoaded', () => {
  connectSubtitles(report)
  schedule()
})
