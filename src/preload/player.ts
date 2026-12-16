type PlayerState = 'playing' | 'returned' | 'failed'
let current: HTMLVideoElement | undefined
let close: ((failed: boolean, resume: boolean) => void) | undefined

export function controlledVideo() { return current }
export function returnToPage(failed = false, resume = false) { close?.(failed, resume) }

export function openPlayer(original: HTMLVideoElement, src: string, changed: (state: PlayerState) => void) {
  if (close || original.currentSrc !== src || original.mediaKeys || original.srcObject) return changed('failed')
  const player = document.createElement('video')
  const events = new AbortController()
  const options = { signal: events.signal }
  const fail = () => returnToPage(true)
  const timeout = setTimeout(fail, 8000)
  let starting = false
  close = (failed, resume) => {
    const switched = current === player
    const playing = starting || resume || !player.paused
    const playerTime = player.currentTime
    const rate = player.playbackRate
    clearTimeout(timeout)
    events.abort()
    close = current = undefined
    player.pause()
    player.remove()
    player.removeAttribute('src')
    player.load()
    if (switched && original.isConnected && original.currentSrc === src) {
      original.currentTime = playerTime
      original.playbackRate = rate
      original.volume = player.volume
      original.muted = player.muted
      if (playing) void original.play().catch(() => {})
    }
    changed(failed ? 'failed' : 'returned')
  }
  player.addEventListener('error', fail, options)
  original.addEventListener('emptied', fail, options)
  player.addEventListener('loadedmetadata', async () => {
    if (!original.isConnected || original.currentSrc !== src || !Number.isFinite(player.duration) ||
      Math.abs(player.duration - original.duration) > 0.2) return fail()
    clearTimeout(timeout)
    starting = !original.paused
    original.pause()
    original.addEventListener('play', () => original.pause(), options)
    player.currentTime = original.currentTime
    player.playbackRate = original.playbackRate
    player.muted = original.muted
    player.volume = original.volume
    player.controls = true
    player.setAttribute('aria-label', 'HearClear 内置播放器')
    Object.assign(player.style, { position: 'fixed', inset: '0', zIndex: '2147483647', width: '100vw', height: '100vh', background: '#090e15', objectFit: 'contain' })
    current = player
    document.body.append(player)
    changed('playing')
    if (starting) {
      try { await player.play() } catch { if (!events.signal.aborted && !player.paused) fail() }
      starting = false
    }
  }, { ...options, once: true })
  player.preload = 'metadata'
  player.src = src
}
