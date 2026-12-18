import { ipcRenderer, webFrame } from 'electron'
import type { RawCue } from '../main/caption-parser.mts'

const segments = 'transcript-segment-view-model,ytd-transcript-segment-renderer'
// SPA navigation can retain both the player and individual cues from the previous watch page.
const owners = new WeakMap<Element | TextTrackCue,string>()
const lang = /^[a-z]{2,3}(?:-[a-z\d]{2,8}){0,2}$/i
const text = (el: Element, selector: string) => el.querySelector(selector)?.textContent?.trim() ?? ''

// Read only player state in the page world. No bridge, credentials, URL or executable page input.
const playerState = `(() => {
  const p = document.querySelector('#movie_player')
  const r = p?.getPlayerResponse?.(), audio = p?.getAudioTrack?.(), selected = p?.getOption?.('captions','track')
  const key = t => (t?.kind === 'asr' ? 'a.' : '.') + String(t?.languageCode || '').slice(0,20)
  const tags = typeof audio?.xtags === 'string' ? new URLSearchParams(audio.xtags) : null
  return { id:r?.videoDetails?.videoId, status:r?.playabilityStatus?.status, blocked:!!r?.playabilityStatus?.status && r.playabilityStatus.status !== 'OK',
    tracks:(r?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []).slice(0,160).map(key),
    selected:selected?.languageCode ? key(selected) : '', audio:String(audio?.id || '').slice(0,256),
    audioLang:String(audio?.languageCode || audio?.getLanguageCode?.() || tags?.get('lang') || '').slice(0,20) }
})()`

// YouTube rounds the displayed clock. Its own transcript seek action can carry milliseconds.
const modelTimes = String.raw`(() => {
  const nodes = document.querySelectorAll('${segments}')
  if (!nodes.length || nodes.length > 12000) return []
  const watch = new URL(location.href).searchParams.get('v')
  const sections = new Map()
  const clean = text => text.replace(/\s+/gu,' ').trim()
  let budget = 16000
  return Array.from(nodes, node => {
    const section = node.closest('yt-item-section-renderer')
    if (section && !sections.has(section)) {
      const byText = new Map()
      sections.set(section,byText)
      const contents = section.data?.contents
      if (Array.isArray(contents)) for (const entry of contents) {
        if (--budget < 0) break
        const marker = entry?.macroMarkersPanelItemViewModel
        const endpoint = marker?.onTap?.innertubeCommand?.watchEndpoint
        const items = marker?.item?.timelineItemViewModel?.contentItems
        if (!endpoint || !Array.isArray(items)) continue
        const line = items.slice(0,8).find(c=>c?.transcriptSegmentViewModel)?.transcriptSegmentViewModel
        if (typeof line?.simpleText !== 'string' || line.simpleText.length > 1000) continue
        if (endpoint.videoId !== watch) { sections.set(section,null); break }
        const ms = Math.round(Number(endpoint.startTimeSeconds)*1000)
        if (!Number.isSafeInteger(ms) || ms<0 || ms>=86400000) continue
        const key = line.timestamp+' '+clean(line.simpleText)
        byText.set(key,byText.has(key) ? undefined : ms)
      }
    }
    const times = sections.get(section)
    if (times === null) return null
    const d = node.data ?? node.model ?? node.__data?.data
    const m = d?.transcriptSegmentRenderer ?? d?.transcriptSegmentViewModel ?? d
    if (m?.startMs != null) return [Number(m.startMs),Number(m.endMs)]
    if (!times?.size) return []
    const stamp = node.querySelector('.ytwTranscriptSegmentViewModelTimestamp')?.textContent?.trim()
    const text = node.querySelector('.ytAttributedStringHost')?.textContent
    return text && text.length<=1000 ? [times.get(stamp+' '+clean(text))] : []
  })
})()`

function transcriptKey(root: Element, tracks: string[], sample: string) {
  if (tracks.length === 1) return tracks[0]
  const label = text(root,'yt-dropdown-menu, .ytwTranscriptFooterViewModelHost button, button[aria-haspopup="listbox"],button[aria-haspopup="menu"]')
  const names = new Intl.DisplayNames([document.documentElement.lang || 'en'], {type:'language'})
  const matches = tracks.filter(t => {
    try { return label.includes(names.of(t.split('.')[1]) || '\0') } catch { return false }
  })
  if (matches.length === 1) return matches[0]
  if (matches.length && /自动|auto.generated/i.test(label)) return matches.find(t => t.startsWith('a.')) ?? 'u.und'
  if (/\p{Script=Han}/u.test(sample) && !/[ぁ-ヿ]/u.test(sample)) return 'u.zh'
  // A translated transcript can differ from the CC menu. Don't infer its language from CC.
  return 'u.und'
}

export function observeYouTube(session: number, watch: string, current: () => {
  video?: HTMLVideoElement; generation:number; tracks:TextTrack[]; hasWindow:boolean
}, refresh: () => void) {
  const events = new AbortController()
  const before = performance.getEntriesByType('resource').filter(r => {
    const u = URL.parse(r.name)
    return u?.pathname === '/api/timedtext' && u.searchParams.get('v') === watch
  }).length
  let ccOwner: HTMLButtonElement | undefined, triedCC = false, opened = false, interacted = false
  let seq = 0, dirty = true, last = '', lastAudio = '', lastSelected = '', lastVideo: HTMLVideoElement | undefined
  let lastPart = ''
  let openedAt = 0, attempt = 0, reason = '', reading = false, audio = 0, revision = 0, painted = ''
  let receivedTranscript = false, closeTimer: ReturnType<typeof setTimeout> | undefined
  let timingChecks = 0
  const fingerprints = new Map<TextTrack, string>()
  const send = (data: object) => ipcRenderer.send('guest:youtube', session, current().generation, { watch,...data })
  const same = () => !events.signal.aborted && new URL(location.href).searchParams.get('v') === watch
  function touch(event: Event) {
    if (!event.isTrusted) return
    const target = event.target as Element | null
    if (target?.closest?.('.ytp-subtitles-button,.ytp-settings-menu') || (event as KeyboardEvent).key?.toLowerCase() === 'c') {
      ccOwner = undefined
      triedCC = true
    }
    if (target?.closest?.('transcript-view-model,ytd-transcript-renderer,[target-id*="transcript"],yt-sheet-view-model')) interacted = true
  }
  for (const name of ['click','keydown']) document.addEventListener(name,touch,{signal:events.signal,capture:true})
  function closePanel() {
    if (!opened || interacted || !same()) return
    const panel = document.querySelector(segments)?.closest('ytd-engagement-panel-section-list-renderer,yt-sheet-view-model,transcript-view-model')
    const close = panel?.querySelector<HTMLButtonElement>('#visibility-button button,button[aria-label*="关闭"],button[aria-label^="Close"]')
    if (close && close.getBoundingClientRect().width) { opened = false; close.click() }
  }
  function nativeTracks(tracks: TextTrack[], video: HTMLVideoElement) {
    for (const track of tracks.slice(0,8)) {
      const cues = track.cues
      if (!cues?.length) continue
      if (cues.length > 12000) { reason = 'LIMIT'; continue }
      const sample = [cues[0],cues[cues.length >> 1],cues[cues.length-1]].map(c => `${c.startTime}/${c.endTime}/${(c as VTTCue).text?.slice(0,80)}`)
      const signature = `${track.language}/${cues.length}/${sample.join('/')}`
      if (fingerprints.get(track) === signature && owners.has(cues[0]) && owners.has(cues[cues.length-1])) continue
      fingerprints.set(track,signature)
      const rows: RawCue[] = []
      for (const cue of Array.from(cues)) {
        if (owners.has(cue) && owners.get(cue) !== watch) continue
        if (!('getCueAsHTML' in cue) || typeof cue.getCueAsHTML !== 'function') continue
        owners.set(cue,watch)
        const value = cue.getCueAsHTML().textContent
        if (value && value.length <= 500) rows.push({startMs: Math.round(cue.startTime * 1000),endMs: Math.round(cue.endTime * 1000),text:value})
      }
      const loaded = Array.from(video.querySelectorAll('track')).some(el => el.track === track && !!el.src && el.readyState === HTMLTrackElement.LOADED)
      if (rows.length) send({kind:'rows',source:'texttrack',key:`.${lang.test(track.language) ? track.language : 'und'}`,rows,loaded})
    }
  }
  async function readTranscript(video: HTMLVideoElement, tracks: string[], token:number) {
    const watchPage = video.closest('ytd-watch-flexy')
    if (!watchPage || watchPage.getAttribute('video-id') !== watch) return
    const elements = document.querySelectorAll(segments)
    if (!elements.length) {
      if (receivedTranscript || interacted || attempt >= 2 || performance.now() - openedAt < (attempt ? 3500 : 0)) return
      const selector = attempt ? 'button[aria-label="转写文稿"],button[aria-label="Show transcript"]' : 'ytd-video-description-transcript-section-renderer button,transcript-section-view-model button'
      const button = watchPage.querySelector<HTMLButtonElement>(selector)
      if (button && !button.disabled) {
        attempt++
        openedAt = performance.now()
        opened = true
        button.click()
      } else reason = 'NO_TRANSCRIPT'
      return
    }
    if (!dirty) return
    dirty = false
    if (elements.length > 12000) { reason = 'LIMIT'; return }
    const first = elements[0]
    if (first.closest('ytd-watch-flexy') !== watchPage) return
    const times = await webFrame.executeJavaScript(modelTimes).catch(() => undefined)
    if (token !== seq || !same() || !first.isConnected || current().video !== video) { dirty = true; return }
    // KEEP: YouTube populates section.data after the visible text, without a DOM mutation.
    const invalid = !Array.isArray(times) || times.includes(null) || times.length !== elements.length
    if (invalid || (first.closest('yt-item-section-renderer') && times.some((pair:unknown) => !Array.isArray(pair) || !Number.isSafeInteger(pair[0])))) {
      if (timingChecks++ < 3) dirty = true
      if (invalid || dirty) { reason = 'TRACK_UNKNOWN'; return }
    }
    timingChecks = 0
    if (reason === 'TRACK_UNKNOWN') reason = ''
    const rows: RawCue[] = []
    for (const [i,el] of elements.entries()) {
      if ((owners.has(el) && owners.get(el) !== watch) || el.closest('ytd-watch-flexy') !== watchPage) continue
      owners.set(el,watch)
      const stamp = text(el,'.ytwTranscriptSegmentViewModelTimestamp,.segment-timestamp')
      const value = text(el,'.ytAttributedStringHost,.segment-text,[role="text"]')
      if (!/^\d{1,3}(:[0-5]\d){1,2}$/.test(stamp) || !value || value.length > 500) continue
      const start = stamp.split(':').reduce((sum,part) => sum*60+Number(part),0)*1000
      const [ms,end] = Array.isArray(times?.[i]) ? times[i] : []
      const precise = Number.isSafeInteger(ms) && Math.abs(ms-start)<1000
      rows.push({startMs:precise ? ms : start, endMs:precise && Number.isSafeInteger(end) && end>ms ? end : undefined,text:value})
    }
    const root = first.closest('ytd-transcript-renderer,transcript-view-model,yt-sheet-view-model,ytd-engagement-panel-section-list-renderer') ?? first.parentElement!
    const key = transcriptKey(root,tracks,rows.slice(0,4).map(r => r.text).join(' '))
    if (rows.length) {
      send({kind:'rows',source:'transcript',key,rows,loaded:rows.length === elements.length && !!video.duration && rows.at(-1)!.startMs > video.duration * 900})
      receivedTranscript = true
      clearTimeout(closeTimer)
      if (opened && rows.at(-1)!.startMs > video.duration * 850) closeTimer = setTimeout(closePanel,1200)
    }
  }
  async function scan() {
    if (reading || !same()) return
    const {video,generation,tracks,hasWindow} = current()
    const player = document.querySelector('#movie_player') ?? video?.closest('.html5-video-player')
    // The player can remove its video on a site error. Keep observing its status until recovery.
    if (video && !player?.contains(video)) return
    const token = seq
    reading = true
    try {
      const state = await webFrame.executeJavaScript(playerState).catch(() => null)
      if (token !== seq || !same() || generation !== current().generation || video !== current().video) return
      const owner = video?.closest('ytd-watch-flexy')?.getAttribute('video-id')
      const ad = player?.matches('.ad-showing,.ad-interrupting')
      // emptied releases the preload binding before the next frame reports the same video.
      if (!video && !ad && !state?.blocked && state?.id === watch && lastVideo && player?.contains(lastVideo)) return
      const part = ad ? 'ad' : !video || video.error || state?.blocked || (state?.id && state.id !== watch) || (owner && owner !== watch) ? 'waiting' : 'video'
      const choices: string[] = Array.isArray(state?.tracks) ? state.tracks.slice(0,160).filter((t:unknown) => typeof t === 'string' && /^a?\./.test(t) && lang.test(t.split('.')[1])) : []
      const selected = choices.includes(state?.selected) ? state.selected : ''
      if (state?.blocked) reason = state.status === 'LOGIN_REQUIRED' ? 'LOGIN_REQUIRED' : 'UNPLAYABLE'
      else if (video?.error) reason = 'MEDIA_ERROR'
      else if (!state) reason = 'PLAYER_UNAVAILABLE'
      else if (['LOGIN_REQUIRED','UNPLAYABLE','MEDIA_ERROR','PLAYER_UNAVAILABLE'].includes(reason)) reason = ''
      if (part === 'video' && typeof state?.audio === 'string' && state.audio && state.audio !== lastAudio) {
        audio++; lastAudio = state.audio; dirty = true; fingerprints.clear()
      }
      const cc = player?.querySelector<HTMLButtonElement>('button.ytp-subtitles-button')
      const data = {kind:'state',part,tracks:choices,selected,audio,audioLang:state?.audioLang,cc:cc ? cc.ariaPressed === 'true' : null,before,reason}
      const key = JSON.stringify(data)
      if (key !== last || lastVideo !== video) { last = key; lastVideo = video; send(data) }
      if (part !== lastPart) {
        lastPart = part
        dirty = true
        fingerprints.clear()
        if (part !== 'video') { triedCC = false; attempt = 0; receivedTranscript = false }
      }
      if (part !== 'video' || !video) return
      if (lastSelected && selected && selected !== lastSelected) { dirty = true; fingerprints.clear(); ccOwner = undefined }
      if (selected) lastSelected = selected
      nativeTracks(tracks,video)
      if (!triedCC && !hasWindow && cc?.ariaPressed === 'false' && !cc.disabled && cc.getAttribute('aria-disabled') !== 'true' && cc.checkVisibility()) {
        triedCC = true; ccOwner = cc; cc.click()
      }
      if (!triedCC && !hasWindow && cc?.ariaPressed === 'true' && choices.length) {
        triedCC = true
        // Reload through the site's own caption module. It owns the request and CC preference.
        await webFrame.executeJavaScript(`(() => {
          const p = document.querySelector('#movie_player')
          if (p?.getOptions?.('captions')?.includes('reload') && p?.querySelector('.ytp-subtitles-button')?.ariaPressed === 'true')
            p.setOption?.('captions','reload',true)
        })()`).catch(() => { reason = 'PLAYER_UNAVAILABLE' })
      }
      if (same() && token === seq && dirty) await readTranscript(video,choices,token)
    } catch { reason = 'PLAYER_UNAVAILABLE' } finally { reading = false }
  }
  const observer = new MutationObserver(records => {
    for (const r of records) {
      if (r.type === 'attributes' && (r.target as Element).matches('.html5-video-player')) {
        if ((r.oldValue ?? '').includes('ad-showing') !== (r.target as Element).classList.contains('ad-showing')) refresh()
      } else if (r.target.parentElement?.closest(segments) || (r.target as Element).closest?.(segments) ||
          [...r.addedNodes].some(n => n.nodeType === 1 && ((n as Element).matches(segments) || (n as Element).querySelector(segments)))) dirty = true
    }
  })
  observer.observe(document,{subtree:true,childList:true,characterData:true})
  const player = current().video?.closest('.html5-video-player')
  if (player) observer.observe(player,{attributes:true,attributeFilter:['class'],attributeOldValue:true})
  for (const event of ['seeked','loadedmetadata','yt-navigate-finish']) document.addEventListener(event,scan,{signal:events.signal,capture:true})
  const timer = setInterval(scan,600)
  queueMicrotask(scan)
  return {
    watch,
    reset() { seq++; last = painted = ''; queueMicrotask(scan) },
    window(next:number) { revision = next; painted = '' },
    paint(render:string) { if (render !== painted && same()) { painted = render; send({kind:'paint',revision,render}) } },
    close() {
      clearInterval(timer); clearTimeout(closeTimer); observer.disconnect(); closePanel()
      if (same() && ccOwner?.isConnected && ccOwner.ariaPressed === 'true') ccOwner.click()
      events.abort()
    }
  }
}
