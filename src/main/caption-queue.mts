import type { Segment } from '../shared/speech.mts'

type Translate = (text: string, signal: AbortSignal, language: string, context: string) => Promise<string>
export type CaptionSource = 'timedtext' | 'transcript' | 'texttrack' | 'player'
export type CaptionTrack = {
  key: string; language: string; source: CaptionSource; complete: boolean; rows: Segment[]
}

// Find the first possible overlap even for a seek into a long, overlapping cue.
function firstAfter(ends: number[], time: number) {
  let lo = 0, hi = ends.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (ends[mid] <= time) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function pairTracks(original: Segment[], chinese: Segment[]) {
  let j = 0
  return original.map(row => {
    while (j < chinese.length && chinese[j].endMs <= row.startMs) j++
    const parts = new Set<string>()
    for (let k = j; k < Math.min(chinese.length, j + 32) && chinese[k].startMs < row.endMs; k++) {
      const other = chinese[k]
      const overlap = Math.min(row.endMs, other.endMs) - Math.max(row.startMs, other.startMs)
      if (overlap >= 0.5 * Math.min(row.endMs - row.startMs, other.endMs - other.startMs)) parts.add(other.text)
    }
    const zh = [...parts].join(' ')
    return { ...row, zh: zh.length <= 1500 ? zh : '' }
  })
}

// One queue per selected track and configuration. No future task objects are allocated.
// The local model has a single inference slot. A seek reprioritizes that slot immediately.
export class CaptionQueue {
  private readonly ends: number[]
  private readonly failures = new Set<number>()
  private readonly memo: Map<string, string>
  private run?: AbortController
  private retry?: ReturnType<typeof setTimeout>
  private retryIndices = new Set<number>()
  private cursor = 0
  private through = 0
  private position = 0
  private ready = 0
  private completed = 0
  private stopped = true
  private last = -1
  private firstTime?: number
  private readonly started = performance.now()
  private readonly chinese: boolean

  readonly track: CaptionTrack
  private readonly remote: boolean
  private readonly translate: Translate
  private readonly changed: () => void

  constructor(track: CaptionTrack, remote: boolean, translate: Translate, changed: () => void, memo = new Map<string,string>()) {
    this.memo = memo
    this.track = track
    this.remote = remote
    this.translate = translate
    this.changed = changed
    this.chinese = /^zh($|-)/i.test(track.language)
    let end = 0
    this.ends = track.rows.map(row => {
      if (this.chinese || row.zh) this.completed++
      end = Math.max(end, row.endMs)
      return end
    })
  }

  private done(index: number) { return this.chinese || !!this.track.rows[index].zh }

  move(now: number, seek = false) {
    const backwards = now < this.position
    this.position = now
    const first = firstAfter(this.ends, now)
    if (this.stopped || seek || backwards || this.cursor < first) {
      this.cancel()
      this.stopped = false
      this.cursor = first
      this.ready = first
      this.through = now
    }
    this.pump()
  }

  cancel() {
    this.stopped = true
    this.run?.abort()
    this.run = undefined
    clearTimeout(this.retry)
    this.retry = undefined
  }

  private pump() {
    if (this.stopped || this.run) return
    const rows = this.track.rows
    const first = firstAfter(this.ends, this.position)
    // Remote translation stays within both a time budget and a cue budget.
    const limit = this.remote ? Math.min(first + 32, rows.length) : rows.length
    while (this.cursor < limit) {
      const i = this.cursor
      const row = rows[i]
      if (this.remote && row.startMs >= this.position + 90000) break
      if (row.endMs <= this.position || this.done(i) || this.failures.has(i) || this.retryIndices.has(i)) { this.cursor++; continue }
      const prev = rows[i-1]
      const context = !this.remote && prev && row.startMs - prev.endMs < 1500 && /^[a-z]/.test(row.text) && !/[.!?。！？]$/.test(prev.text) ? prev.text.slice(-100) : ''
      const key = `${this.track.key}\0${this.track.language}\0${context}\0${row.text}`
      const cached = this.memo.get(key)
      if (cached) {
        row.zh = cached
        this.completed++
        this.cursor++
        continue
      }
      const request = this.run = new AbortController()
      void this.translate(row.text, request.signal, this.track.language.split('-')[0], context).then(zh => {
        if (request.signal.aborted || this.run !== request) return
        if (typeof zh !== 'string' || !zh.trim() || zh.length > 1500) throw Error('Invalid translation')
        row.zh = zh
        if (this.memo.size >= 12000) this.memo.delete(this.memo.keys().next().value!)
        this.memo.set(key, zh)
        this.firstTime ??= Math.round(performance.now() - this.started)
        this.last = i
        this.completed++
      }).catch(() => {
        if (request.signal.aborted || this.run !== request) return
        if (this.remote || this.retried.has(i)) this.failures.add(i)
        else {
          this.retryIndices.add(i)
          this.scheduleRetry()
        }
      }).finally(() => {
        if (request.signal.aborted || this.run !== request) return
        this.run = undefined
        if (this.cursor === i) this.cursor++
        this.pump()
        this.changed()
      })
      return
    }
    if (this.retryIndices.size) this.scheduleRetry()
  }

  private readonly retried = new Set<number>()
  private scheduleRetry() {
    if (this.retry) return
    this.retry = setTimeout(() => {
      this.retry = undefined
      const first = firstAfter(this.ends, this.position)
      for (const i of this.retryIndices) {
        if (i < first) continue
        this.retried.add(i)
        this.cursor = Math.min(this.cursor, i)
      }
      this.retryIndices.clear()
      this.pump()
      this.changed()
    }, 700)
  }

  snapshot(now: number) {
    const { rows, complete } = this.track
    const first = firstAfter(this.ends, now)
    if (this.ready < first || this.through < now) {
      this.ready = first
      this.through = now
    }
    let gap: number | undefined
    while (this.ready < rows.length) {
      const row = rows[this.ready]
      if (row.endMs <= now) { this.ready++; continue }
      if (row.startMs > this.through && !complete) break
      // Keep the full extent of an earlier overlapping cue when a shorter cue is still pending.
      if (!this.done(this.ready)) { gap = Math.max(now, row.startMs); break }
      this.through = Math.max(this.through, row.endMs)
      this.ready++
    }
    const window: Segment[] = []
    let future = 0
    for (let i = first; i < rows.length && window.length < 96 && rows[i].startMs < now + 75000; i++) {
      if (rows[i].endMs <= now) continue
      window.push(rows[i])
      if (rows[i].startMs > now && this.done(i)) future++
    }
    const last = rows[this.last]
    // The panel keeps recent lines for seeking back without mounting past cues on the video.
    const recent = rows.slice(Math.max(0,first-64),first).concat(window)
    return { window, recent, future, nextFailed:this.failures.has(first), total: rows.length, completed: this.completed, failed: this.failures.size,
      pending: !!this.run || !!this.retry, firstMs: this.firstTime, lastStart: last?.startMs,
      start: rows[0]?.startMs, end: this.ends.at(-1), through: gap ?? this.through }
  }
}
