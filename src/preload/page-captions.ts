// Only visible text belonging to the selected player. No requests to a site's private caption API.
export function playerCaption(video: HTMLVideoElement) {
  const player = video.closest('.html5-video-player,.plyr,.video-js')
  if (!player || player.querySelector('video') !== video || player.classList.contains('ad-showing')) return ''
  const selector = player.classList.contains('plyr') ? '.plyr__captions .plyr__caption'
    : player.classList.contains('video-js') ? '.vjs-text-track-display .vjs-text-track-cue' : '.ytp-caption-window-container .ytp-caption-segment'
  const text = Array.from(player.querySelectorAll(selector)).filter(el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    el.getBoundingClientRect().width > 0).map(el => el.textContent?.trim()).filter(Boolean).join(' ')
  return text.length <= 500 ? text : ''
}

const transcriptOwners = new WeakMap<Element, string>()
// A transcript already displayed by the current watch page can outlive its CC request.
export function youtubeTranscript(video: HTMLVideoElement, identity: string) {
  const watch = video.closest('ytd-watch-flexy')
  if (!watch || `${watch.getAttribute('video-id')}:video` !== identity || !Number.isFinite(video.duration)) return
  const panel = watch.querySelector('[target-id="engagement-panel-searchable-transcript"]')
  if (!panel?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || !panel.getBoundingClientRect().width) return
  const elements = panel.querySelectorAll('ytd-transcript-segment-renderer')
  if (elements.length < 2 || elements.length > 4000) return
  const previous = transcriptOwners.get(elements[0])
  if (previous && previous !== identity) return
  transcriptOwners.set(elements[0], identity)
  const rows: { start: number; text: string }[] = []
  for (const el of elements) {
    const stamp = el.querySelector('.segment-timestamp')?.textContent?.trim()
    const text = el.querySelector('.segment-text')?.textContent?.trim()
    if (!stamp || !/^\d{1,3}(:[0-5]\d){1,2}$/.test(stamp) || !text || text.length > 500) return
    const start = stamp.split(':').reduce((sum, part) => sum * 60 + Number(part), 0)
    if (start >= video.duration || (rows.length && start <= rows.at(-1)!.start)) return
    rows.push({ start, text })
  }
  return rows
}

export function mediaIdentity(video?: HTMLVideoElement) {
  if (!video || !/(^|\.)youtube\.com$/.test(location.hostname)) return ''
  const url = new URL(location.href)
  const id = url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname
  return `${id}:${video.closest('.html5-video-player')?.classList.contains('ad-showing') ? 'ad' : 'video'}`
}
