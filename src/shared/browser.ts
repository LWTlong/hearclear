import type { Asset, AssetType, Creation, CreationMode } from './creation.mts'

export type Media = {
  playing: boolean
  seconds: number
  duration: number | null
  rate: number
  tracks: number
}

export type SubtitleMode = 'off' | 'original' | 'bilingual'
export type SubtitleStatus = 'line' | 'waiting' | 'missing' | 'gap' | 'translating' | 'ready' | 'failed' | 'chinese' | 'listening' | 'speechError' | 'silence' | 'live' | 'awaitingAudio' | 'restricted' | 'lagging'

export type Workflow = {
  stage: 'starting' | 'running' | 'done' | 'failed' | 'cancelled'
  done: number
  total: number
  elapsed: number
  speech?: 'cpu' | 'cuda'
  translation?: 'cpu' | 'cuda'
  reason?: string
}

export type Tab = {
  workflow?: Workflow
  browser?: boolean
  settings?: boolean
  panel?: boolean
  login?: { origin: string; saved: boolean; available: boolean }
  editor?: 'srt' | 'mp4'
  checks?: import('./diagnostics.mjs').Checks
  captions?: import('./diagnostics.mjs').CaptionInfo
  launch?: 'demo' | 'watch' | 'srt' | 'mp4' | 'comfy'
  rows?: import('./speech.mjs').Segment[]
  imported?: string
  inline?: boolean
  candidate?: 'audio' | 'dash' | 'hls' | 'mixed' | 'cache'
  checking?: boolean
  mismatch?: boolean
  rebuffer?: boolean
  language: import('./speech.mjs').SpeechLanguage
  detected?: 'ja' | 'ko' | 'en'
  canSave?: boolean
  buffering?: boolean
  player?: 'available' | 'opening' | 'playing' | 'failed'
  speech?: { backend: 'cuda' | 'cpu'; ahead: number }
  futureLines?: number
  mode: SubtitleMode
  subtitleStatus: SubtitleStatus
  id: number
  title: string
  url: string
  loading: boolean
  back: boolean
  forward: boolean
  error: string
  media: Media | null
}

export type VideoGeneration = {
  id: number
  phase: 'starting' | 'pose' | 'reference' | 'edit' | 'text' | 'sample' | 'decode' | 'encode' | 'cancelling' | 'done' | 'failed' | 'cancelled'
  step?: number
  mode?: CreationMode
  cpu?: boolean
  ramMiB?: number
  minFreeMiB?: number
  minCommitMiB?: number
  usage?: Record<string, number>
  fallback?: boolean
  reusedPose?: boolean
  reusedShots?: number
  previewShot?: number
  failedStage?: string
  steps?: number
  shot?: number
  count?: number
  hits?: number
  size?: number[]
  elapsedMs?: number
  seed?: number
  peakMiB?: number
  reason?: string
}

export type ComfyStudioProfile = 'compact' | 'balanced'
export type ComfyStudioState = {
  phase: 'starting' | 'ready' | 'stopping' | 'failed'
  profile: ComfyStudioProfile
  gpu?: { name: string; total: number; free: number }
  ramFree?: number
  commitFree?: number
  running?: number
  pending?: number
  node?: string
  connected?: boolean
  stoppedForMemory?: boolean
  reason?: string
  notice?: string
}

export type BrowserState = { hardware?: { name: string; total: number; free: number }; comfy?: boolean; model?: 'small' | 'turbo'; cpu?: boolean; demo?: boolean; cpuFallback?: boolean; tabs: Tab[]; active: number; fullscreen: boolean; remoteHost?: string; saving?: boolean; exportStatus?: string;
  studioAvailable?: boolean
  studio?: ComfyStudioState
  video?: { cast: Asset[]; storyHost?: string; creation: Record<CreationMode, string>; unavailable: string; blocked: boolean; busy: boolean; preset: { width: number; height: number; frames: number; fps: number; steps: number }; job?: VideoGeneration }
}
export type Command =
  | { action: 'openComfyStudio'; profile: ComfyStudioProfile }
  | { action: 'closeComfyStudio' | 'freeComfyStudio' | 'comfyStudioFiles' }
  | { action: 'videoStatus' | 'cancelGeneration' }
  | { action: 'createClip'; creation: Creation }
  | { action: 'generateVideo'; prompt: string }
  | { action: 'language'; language: Tab['language'] }
  | { action: 'settings' | 'player' | 'live' | 'playNow' | 'local' | 'new' | 'back' | 'forward' | 'reload' | 'stop' | 'home' | 'exitFullscreen' }
  | { action: 'launch'; task: 'watch' | 'srt' | 'mp4' | 'comfy'; language?: Tab['language'] }
  | { action: 'browser' | 'cancelWorkflow' | 'runWorkflow' }
  | { action: 'login'; id: number }
  | { action: 'editor'; id: number; open: boolean }
  | { action: 'seek'; id: number; startMs: number }
  | { action: 'demo' | 'panel' | 'rebuffer' | 'inline' | 'importCaptions' | 'removeCaptions' }
  | { action: 'open'; url: string }
  | { action: 'subtitles'; mode: SubtitleMode }
  | { action: 'select' | 'close'; id: number }

export type LoginAction = { action: 'fill' | 'remove' } | { action: 'save'; username: string; password: string }
export type LoginResult = 'filled' | 'username' | 'removed' | 'unavailable' | 'noForm'
export interface BrowserBridge {
  siteLogin(id: number, origin: string, request: LoginAction): Promise<LoginResult>
  diagnostic(id: number): Promise<boolean>
  saveOriginal(id: number): Promise<void>
  exportLocal(id: number, options: import('./export.mjs').ExportOptions): Promise<void>
  cancelExport(): void
  planStory(brief: import('./story.mts').StoryBrief): Promise<import('./story.mts').StoryBoard | null>
  rememberPhoto(id: string, keep: boolean): Promise<string>
  pickAsset(kind: AssetType): Promise<Asset | string | null>
  generatedPreview(id: number): Promise<Uint8Array | null>
  saveGenerated(id: number): Promise<'saved' | 'cancelled' | 'failed'>
  webCache(clear: boolean): Promise<number>
  chooseModel(name: 'small' | 'turbo'): Promise<boolean>
  settings(): Promise<import('./terms.mjs').Settings>
  save(preferences: import('./terms.mjs').Preferences, key: string): Promise<void>
  testService(): Promise<string>
  importRules(): Promise<import('./terms.mjs').Rule[] | null>
  exportRules(rules: import('./terms.mjs').Rule[]): Promise<boolean>
  send(command: Command): void
  subscribe(callback: (state: BrowserState) => void): void
  clipPosition(id: number): Promise<number | null>
  focusAddress(callback: () => void): void
}

declare global {
  interface Window { browser: BrowserBridge }
}
