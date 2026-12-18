import type { Tab } from './browser'

export type CaptionInfo = {
  site: 'YouTube'; media: number; part: 'waiting' | 'video' | 'ad'; audio: string; tracks: string[]
  cc: boolean | null; selected: string; before: number; observer: string; requests: number; http?: number
  response: string; parsed: number; dropped: number; estimated: number; fractional: number; source: string; language: string
  total: number; complete: boolean; start?: number; end?: number; completed: number; failed: number
  paired: number; provider: string; ahead: number; pending: boolean; acquiredMs?: number; firstMs?: number; lastStart?: number
  render: string; reason: string
}

export type Check = { state: 'yes' | 'no' | 'unknown'; reason: string; at: number | null }
export type Checks = Record<'observed' | 'read' | 'decoded' | 'aligned' | 'saved', Check>

export function initialChecks(): Checks {
  const unknown: Check = { state: 'unknown', reason: '尚未验证', at: null }
  return { observed: { ...unknown }, read: { ...unknown }, decoded: { ...unknown }, aligned: { ...unknown }, saved: { ...unknown } }
}

export function checked(state: Check['state'], reason: string): Check {
  return { state, reason, at: Date.now() }
}

// Keep this an allowlist. Do not serialize the tab, location, page title, subtitles or service configuration.
export function diagnostic(tab: Tab, version: string) {
  return {
    version, time: new Date().toISOString(), source: tab.url.startsWith('hc-video:') ? 'local' : 'web',
    language: tab.language, mode: tab.mode, status: tab.mode === 'off' ? 'off' : tab.subtitleStatus,
    playing: tab.media?.playing ?? null, rate: tab.media?.rate ?? null, tracks: tab.media?.tracks ?? null,
    backend: tab.speech?.backend ?? null, aheadSeconds: tab.speech?.ahead ?? null,
    capabilities: tab.checks ?? initialChecks(),
    ...(tab.captions && { seconds:tab.media?.seconds, captions:tab.captions })
  }
}
