import type { WebContents } from 'electron'
import type { Tab } from '../shared/browser'
import type { CaptionInfo } from '../shared/diagnostics.mts'
import { CaptionQueue, pairTracks, type CaptionTrack } from './caption-queue.mts'
import { maxRows, normalize, type RawCue } from './caption-parser.mts'
import { watchCaptions, watchId } from './youtube.mts'
import { translate, translator } from './translator'

const trackCode = /^(?:a|t|u)?\.[a-z]{2,3}(?:-[a-z\d]{2,8}){0,2}$/i
const chinese = (key: string) => /^\w?\.zh($|-)/i.test(key)
type Candidate = CaptionTrack & { dropped:number; estimated:number }
type Update = {
  watch:string; kind:'state'|'rows'|'paint'; part:CaptionInfo['part']; audio:number; audioLang:string
  tracks:string[]; cc:boolean | null; selected:string; before:number; reason:string; key:string
  source:'transcript'|'texttrack'|'player'; rows:RawCue[]; loaded:boolean; render:string; revision:number
}
let mediaNumber = 0

export function youtubeSession(wc: WebContents, session: number, tab: Tab, remote: boolean, publish: () => void) {
  const id = watchId(wc.getURL())
  if (!id) return
  const start = performance.now()
  const info: CaptionInfo = {
    media:++mediaNumber, site:'YouTube', part:'waiting', audio:'未知', tracks:[], cc:null, selected:'', before:0,
    observer:'STARTING', requests:0, response:'NONE', parsed:0, dropped:0, estimated:0, fractional:0, source:'', language:'',
    total:0, complete:false, completed:0, failed:0, paired:0, provider:remote?'远程服务':'Hy-MT3', ahead:0,
    render:'等待', reason:'', pending:false
  }
  tab.captions = info
  let closed = false, bound = false, generation = 0, revision = 0, epoch = 0
  let audio = 0, selected = '', explicit = '', lastWindow = '', sent = false
  let delivery: ReturnType<typeof setTimeout> | undefined, attempts = 0
  let queue: CaptionQueue | undefined, original: Candidate | undefined, parallel: Candidate | undefined
  const candidates = new Map<string,Candidate>()
  // Only model results travel across source upgrades. Site-provided Chinese is paired afresh.
  const translations = new Map<string,string>()
  const active = () => !closed && !wc.isDestroyed() && !wc.isCrashed() && watchId(wc.getURL()) === id && tab.captions === info
  const elapsed = () => Math.round(performance.now() - start)
  if (!remote && tab.mode === 'bilingual') translator.prepare()

  function deliver() {
    if (!active() || !bound || !queue || !tab.media?.duration) return
    const now = Math.round(tab.media.seconds * 1000)
    const s = queue.snapshot(now)
    info.completed = s.completed
    info.pending = s.pending
    info.failed = s.failed
    info.lastStart = s.lastStart
    if (s.firstMs != null) info.firstMs ??= elapsed()
    info.ahead = Math.max(0, Math.floor((Math.min(tab.media.duration * 1000,s.through) - now)/1000))
    tab.rows = s.recent
    tab.futureLines = tab.mode === 'bilingual' ? s.future || undefined : undefined
    tab.subtitleStatus = !s.window.length ? 'gap' : tab.mode === 'original' ? 'ready' : chinese(queue.track.key) ? 'chinese' :
      s.window[0].zh ? 'ready' : s.nextFailed ? 'failed' : 'translating'
    const signature = `${s.window[0]?.startMs}/${s.window.at(-1)?.startMs}/${s.window.filter(r => r.zh).length}`
    if (!sent || signature !== lastWindow) {
      lastWindow = signature
      sent = true
      wc.send('guest:youtube-window',session,generation,id,revision,s.window)
      if (info.render === '等待' && !delivery) delivery = setTimeout(() => {
        delivery = undefined
        if (!active() || info.render !== '等待' || !bound || !queue) return
        if (++attempts >= 3) { info.reason = 'RENDER_TIMEOUT'; publish(); return }
        sent = false
        deliver()
      }, 900)
    }
  }
  function changed() { if (active()) { deliver(); publish() } }
  function move() {
    if (!active()) return
    if (!tab.media?.duration) {
      // YouTube can empty the same element while playabilityStatus still says OK.
      if (queue && info.part === 'video') {
        queue.cancel()
        resetDelivery()
        info.render = '等待画面'
        info.ahead = 0
        tab.rows = tab.futureLines = undefined
        tab.subtitleStatus = 'waiting'
      }
      return
    }
    if (!bound) return
    if (!sent) info.render = '等待'
    if (!queue) { if (candidates.size) choose(); return }
    if (tab.mode === 'bilingual') queue.move(Math.round(tab.media.seconds * 1000))
    else queue.cancel()
    deliver()
  }
  function resetDelivery() {
    clearTimeout(delivery)
    delivery = undefined
    attempts = 0
    sent = false
    info.pending = false
    info.render = '等待'
  }
  function reset() {
    resetDelivery()
    queue?.cancel()
    bound = false
    info.ahead = 0
    tab.rows = tab.futureLines = undefined
  }
  function clear() {
    revision++
    queue?.cancel()
    queue = original = parallel = undefined
    tab.rows = tab.futureLines = undefined
    tab.subtitleStatus = 'waiting'
    Object.assign(info,{source:'',language:'',total:0,complete:false,completed:0,failed:0,paired:0,ahead:0,
      firstMs:undefined,acquiredMs:undefined,lastStart:undefined,start:undefined,end:undefined,estimated:0,fractional:0,dropped:0,provider:''})
    if (sent && active()) wc.send('guest:youtube-window',session,generation,id,revision,null)
    resetDelivery()
  }
  function choose() {
    const duration = (tab.media?.duration ?? 0)*1000
    if (!duration || !bound) return
    const tracks = [...candidates.values()].filter(c => c.rows[0].startMs < duration && c.rows.at(-1)!.startMs < duration + 1000)
    const score = (c: Candidate) => {
      const span = c.rows.at(-1)!.endMs - c.rows[0].startMs
      return (c.complete && span >= duration * .8 ? 10 : 0) + Math.min(1,span/duration)*5 + (c.key === selected ? 1 : 0) +
        (c.source === 'timedtext' ? 2 : c.source === 'player' ? 1 : 0) + Math.min(1,c.rows.length/100)
    }
    tracks.sort((a,b) => score(b) - score(a))
    const zh = tracks.find(t => chinese(t.key) && (!chinese(explicit) || t.key === explicit))
    const preferred = tracks.find(t => t.language.split('-')[0] === tab.language)
    const source = preferred ?? tracks.find(t => !chinese(t.key) && (!zh || score(t) + 5 >= score(zh)))
    // A deliberate CC change takes precedence. Keep both languages when Chinese is selected.
    const next = !explicit ? source ?? zh : chinese(explicit) ? zh && (source ?? zh) : tracks.find(t => t.key === explicit)
    if (!next) { if (queue) clear(); return }
    const pair = next !== zh ? zh : undefined
    if (original === next && parallel === pair) return
    if (queue?.track.key !== next.key) info.firstMs = undefined
    queue?.cancel()
    original = next
    parallel = pair
    revision++
    resetDelivery()
    const rows = pair ? pairTracks(next.rows,pair.rows) : next.rows.map(r => ({...r}))
    info.paired = rows.filter(r => r.zh).length
    info.source = next.source
    info.provider = chinese(next.key) || info.paired === rows.length ? '站点中文' : remote ? '远程服务' : 'Hy-MT3'
    info.language = next.key
    info.total = rows.length
    info.start = rows[0].startMs
    info.end = rows.at(-1)!.endMs
    info.estimated = next.estimated
    info.fractional = rows.reduce((n,row) => n + Number(row.startMs % 1000 !== 0),0)
    info.dropped = next.dropped
    // A valid short response may contain only a moving window of the film.
    const complete = next.complete && rows[0].startMs < duration * .1 && rows.at(-1)!.endMs >= duration * .9
    info.complete = complete
    info.acquiredMs = elapsed()
    info.reason = ''
    const language = next.language === 'und' && tab.language !== 'auto' ? tab.language : next.language
    queue = new CaptionQueue({...next,language,complete,rows},remote,(text,signal,lang,context) => translate(text,signal,lang,undefined,context),changed,translations)
    move()
  }
  function add(track: Candidate) {
    if (!track.rows.length) return
    const slot = `${track.source}/${track.key}`
    const old = candidates.get(slot)
    // Late partial responses and a closing panel can repeat only a slice of the same track.
    if (old && track.rows.length <= old.rows.length) {
      const offset = old.rows.findIndex(row => row.startMs === track.rows[0].startMs)
      if (offset >= 0 && (old.rows.length > track.rows.length || (old.complete || !track.complete) && old.estimated <= track.estimated) &&
          track.rows.every((row,i) => {
            const prev = old.rows[offset+i]
            return prev?.startMs === row.startMs && prev.text === row.text && prev.endMs === row.endMs
          })) return
    }
    if (candidates.size >= 6 && !candidates.has(slot)) {
      const evict = [...candidates.entries()].find(([,t]) => t !== original && t !== parallel)
      if (evict) candidates.delete(evict[0])
    }
    candidates.set(slot,track)
    choose()
    publish()
  }
  let started = false
  function begin() {
    if (!started && active()) { started = true; wc.send('guest:youtube-start',session,id) }
  }
  const timer = setTimeout(begin,1000)
  const closeNetwork = watchCaptions(wc,id,() => epoch,(state,code) => {
    if (!active()) return
    if (code != null) { info.requests++; info.http = code; info.response = code === 200 ? 'READING' : 'HTTP_ERROR' }
    else if (['LISTENING','DETACHED','BUSY','ATTACH_FAILED','NETWORK_FAILED'].includes(state)) { info.observer = state; begin() }
    else info.response = state
    publish()
  },(meta,parsed) => {
    info.response = parsed.error || parsed.format
    info.parsed = parsed.rows.length
    if (info.part === 'ad' || !parsed.rows.length) { publish(); return }
    const key = meta.transcript && info.tracks.length === 1 ? info.tracks[0] : meta.key
    add({...parsed,source:meta.transcript ? 'player' : 'timedtext',language:key.split('.')[1],key,complete:!parsed.dropped && !parsed.estimated && parsed.rows.length > 1})
  })
  function update(rev: number, data: Update) {
    if (!active() || !data || data.watch !== id) return
    if (data.kind === 'state') {
      if (!['video','ad','waiting'].includes(data.part) || !Number.isSafeInteger(data.audio) || data.audio < 0 || data.audio > 10000 ||
          !Array.isArray(data.tracks) || data.tracks.length > 160 || !data.tracks.every(t => typeof t === 'string' && trackCode.test(t)) ||
          typeof data.selected !== 'string' || (data.selected && !trackCode.test(data.selected))) return
      generation = rev
      if (data.part !== 'video') {
        if (info.part === 'video') {
          epoch++
          clear()
          bound = false
          candidates.clear()
          selected = explicit = info.selected = ''
          info.cc = null
          info.tracks = []
          info.audio = '未知'
        }
        info.part = data.part
        info.reason = ['LOGIN_REQUIRED','UNPLAYABLE','MEDIA_ERROR'].includes(data.reason) ? data.reason : 'WAITING_FOR_PLAYER'
        publish()
        return
      }
      if (audio && data.audio && audio !== data.audio) {
        epoch++; clear(); candidates.clear(); translations.clear(); selected = explicit = ''
      }
      if (data.selected && selected && data.selected !== selected) {
        // A request for the new track can start before the player reports the switch.
        explicit = data.selected; clear()
      }
      audio = data.audio || audio
      selected = data.selected || selected
      bound = true
      info.part = 'video'
      info.selected = selected
      info.audio = audio ? `#${audio} ${typeof data.audioLang === 'string' && trackCode.test('.'+data.audioLang) ? data.audioLang : '语言未知'}` : '未知'
      info.tracks = data.tracks
      info.cc = typeof data.cc === 'boolean' ? data.cc : null
      if (Number.isSafeInteger(data.before) && data.before >= 0) info.before = data.before
      if (!queue) info.reason = ['NO_TRANSCRIPT','PLAYER_UNAVAILABLE','TRACK_UNKNOWN','LIMIT','MEDIA_ERROR'].includes(data.reason) ? data.reason : explicit ? 'WAITING_FOR_TRACK' : ''
      choose(); move(); publish()
    } else if (bound && rev === generation && data.kind === 'rows') {
      if (!['transcript','texttrack','player'].includes(data.source) || typeof data.key !== 'string' || !trackCode.test(data.key) ||
          !Array.isArray(data.rows) || !data.rows.length || data.rows.length > maxRows) return
      const result = normalize(data.rows,false,data.source === 'transcript')
      if (!result.rows.length) { info.reason = 'NO_VALID_CUES'; publish(); return }
      add({...result,source:data.source,key:data.key,language:data.key.split('.')[1],
        complete:data.loaded === true && !result.dropped && !result.estimated && result.rows.length > 1})
    } else if (bound && rev === generation && data.kind === 'paint' && data.revision === revision && ['可见','空档','等待画面','不可见'].includes(data.render)) {
      info.render = data.render
      if (info.reason === 'RENDER_TIMEOUT') info.reason = ''
      attempts = 0
      clearTimeout(delivery)
      delivery = undefined
      publish()
    }
  }
  function changeLanguage() {
    explicit = ''
    if (original?.language === 'und') original = undefined
    choose()
  }
  return { id, update, move, reset, changeLanguage, get owns() { return bound && !!queue }, close() {
    closed = true
    clearTimeout(timer)
    closeNetwork()
    reset()
    candidates.clear()
    translations.clear()
    if (tab.captions === info) tab.captions = undefined
  } }
}
