// Custom players can suppress ::cue or replace the native captions menu.
export function customPlayer(video: HTMLVideoElement) {
  return !video.controls || !!video.closest('.plyr,.video-js,.jwplayer,.html5-video-player')
}

export function videoOverlay(video: HTMLVideoElement, track: TextTrack, replacesCC: () => boolean, paint?: (state:string) => void) {
  const doc = video.ownerDocument
  const win = doc.defaultView!
  const host = doc.createElement('div')
  const root = host.attachShadow({ mode: 'closed' })
  const box = doc.createElement('div')
  root.append(box)
  host.style.cssText = 'all:initial;position:fixed!important;display:flex!important;justify-content:center!important;align-items:flex-end!important;pointer-events:none!important;z-index:2147483647!important;transform:translateY(-100%)!important'
  box.style.cssText = 'box-sizing:border-box;max-width:100%;padding:.25em .65em;border-radius:.32em;background:rgba(5,9,14,.82);color:white;text-align:center;line-height:1.36;font-family:"Segoe UI","Microsoft YaHei UI",sans-serif;white-space:pre-line;overflow-wrap:anywhere;text-shadow:0 1px 2px black'
  let last = ''
  let suppressed: { node:HTMLElement; opacity:string } | undefined
  function suppressCC(node?: HTMLElement | null) {
    if (suppressed?.node === node) return
    if (suppressed?.node.style.opacity === '0') suppressed.node.style.opacity = suppressed.opacity
    suppressed = node ? { node, opacity:node.style.opacity } : undefined
    if (node) node.style.opacity = '0'
  }
  function hide() {
    if (!controller.signal.aborted) paint?.(track.activeCues?.length ? '不可见' : '空档')
    host.remove()
    suppressCC()
  }
  function draw() {
    if (controller.signal.aborted) return
    const full = doc.fullscreenElement
    if (full === video || doc.pictureInPictureElement === video) {
      hide()
      if (track.mode !== 'showing') track.mode = 'showing'
      return
    }
    if (track.mode !== 'hidden') track.mode = 'hidden'
    const now = video.currentTime
    const text = Array.from(track.activeCues ?? []).filter((c): c is VTTCue =>
      c.startTime <= now && now < c.endTime && 'getCueAsHTML' in c && typeof c.getCueAsHTML === 'function')
      .map(c => c.getCueAsHTML().textContent).join('\n')
    if (!text || !video.isConnected || video.seeking || (full && !full.contains(video))) { hide(); return }
    const rect = video.getBoundingClientRect()
    if (rect.width < 120 || rect.height < 70 || !video.checkVisibility({ visibilityProperty:true, opacityProperty:true })) { hide(); return }
    suppressCC(replacesCC() ? video.closest('.html5-video-player')?.querySelector<HTMLElement>('.ytp-caption-window-container') : undefined)
    if (text !== last) {
      last = text
      box.replaceChildren()
      const lines = text.split('\n')
      for (const [index, line] of lines.entries()) {
        const row = doc.createElement('div')
        row.textContent = line
        row.style.cssText = index === lines.length - 1 ? 'font-weight:600' : 'font-size:.78em;color:#e1e9f0'
        box.append(row)
      }
    }
    const parent = full ?? doc.documentElement
    if (host.parentElement !== parent) parent.append(host)
    const width = rect.width * .92
    host.style.left = `${rect.left + (rect.width - width) / 2}px`
    const bottom = rect.bottom - Math.min(rect.height * .22, Math.max(44, rect.height * .105))
    const original = !replacesCC() && video.closest('.html5-video-player')?.querySelector('.ytp-caption-segment')?.getBoundingClientRect()
    host.style.top = `${original && original.top > rect.top + rect.height / 2 ? Math.min(bottom, original.top - 8) : bottom}px`
    host.style.width = `${width}px`
    host.style.maxHeight = `${rect.height * .72}px`
    host.style.overflow = 'hidden'
    box.style.fontSize = `${Math.max(13, Math.min(42, rect.width / 36, rect.height / 18))}px`
    if (paint) {
      const bounds = box.getBoundingClientRect()
      paint(bounds.width && bounds.height && bounds.top < win.innerHeight && bounds.bottom > 0 && !doc.hidden ? '可见' : '不可见')
    }
  }
  const controller = new AbortController()
  const options = { signal: controller.signal, capture: true }
  const resize = new ResizeObserver(draw)
  resize.observe(video)
  win.addEventListener('scroll', draw, options)
  win.addEventListener('resize', draw, options)
  doc.addEventListener('fullscreenchange', draw, options)
  video.addEventListener('enterpictureinpicture', draw, options)
  video.addEventListener('leavepictureinpicture', draw, options)
  track.addEventListener('cuechange', draw, options)
  return { track, draw, close() { controller.abort(); resize.disconnect(); hide() } }
}
