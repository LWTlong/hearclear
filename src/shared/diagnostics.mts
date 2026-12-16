import type { Tab } from './browser'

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
    capabilities: tab.checks ?? initialChecks()
  }
}
