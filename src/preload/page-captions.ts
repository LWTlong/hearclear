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

export function mediaIdentity(video?: HTMLVideoElement) {
  if (!video || !/(^|\.)youtube\.com$/.test(location.hostname)) return ''
  const url = new URL(location.href)
  const id = url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname
  const player = video.closest('.html5-video-player')
  return `${id}:${player?.matches('.ad-showing,.ad-interrupting') ? 'ad' : 'video'}`
}
