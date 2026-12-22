import { validCreation } from './creation.mts'
import type { Command, Media } from '../shared/browser'

export function webUrl(value: string): string | null {
  if (value.length > 8192 || /[\r\n\t\\]/.test(value)) return null
  const url = URL.parse(value)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null
  return url.href
}

export function address(input: string): string | null {
  const text = input.trim()
  if (!text || /\s/.test(text)) return null
  if (/^https?:\/\//i.test(text)) return webUrl(text)
  if (!/^(?:localhost|[^/:?#]+\.[^/:?#]+|\[[\da-f:]+\])(?::\d+)?(?:[/?#]|$)/i.test(text)) return null
  return webUrl(`https://${text}`)
}

export function isCommand(value: unknown): value is Command {
  if (!value || typeof value !== 'object' || !('action' in value)) return false
  switch (value.action) {
    case 'subtitles': return 'mode' in value && (value.mode === 'off' || value.mode === 'original' || value.mode === 'bilingual')
    case 'launch': return 'task' in value && ['watch', 'srt', 'mp4', 'comfy'].some(s => s === value.task) &&
      (!('language' in value) || ['en', 'ja', 'ko', 'auto'].some(lang => lang === value.language))
    case 'createClip': return 'creation' in value && validCreation(value.creation)
    case 'generateVideo': return 'prompt' in value && typeof value.prompt === 'string' && value.prompt.length <= 720 && !!value.prompt.trim()
    case 'openComfyStudio': return 'profile' in value && (value.profile === 'compact' || value.profile === 'balanced')
    case 'closeComfyStudio': case 'freeComfyStudio': case 'comfyStudioFiles': return true
    case 'videoStatus': case 'cancelGeneration': case 'browser': case 'cancelWorkflow': case 'runWorkflow': return true
    case 'editor': return 'id' in value && Number.isSafeInteger(value.id) && 'open' in value && typeof value.open === 'boolean'
    case 'seek': return 'id' in value && Number.isSafeInteger(value.id) && 'startMs' in value && typeof value.startMs === 'number' && Number.isSafeInteger(value.startMs) && value.startMs >= 0 && value.startMs < 86400000
    case 'demo': case 'panel': case 'rebuffer': case 'inline': case 'importCaptions': case 'removeCaptions': return true
    case 'open': return 'url' in value && typeof value.url === 'string' && value.url.length <= 8192
    case 'login': case 'close': case 'select': return 'id' in value && Number.isSafeInteger(value.id)
    case 'language': return 'language' in value && ['en', 'ja', 'ko', 'auto'].some(lang => value.language === lang)
    case 'settings': case 'player': case 'live': case 'playNow': case 'local': case 'new': case 'back': case 'forward': case 'reload': case 'stop': case 'home': case 'exitFullscreen': return true
    default: return false
  }
}

function nonnegative(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x >= 0
}

export function isMedia(value: unknown): value is Media | null {
  if (value === null) return true
  if (typeof value !== 'object') return false
  const m = value as Partial<Media>
  return typeof m.playing === 'boolean' && nonnegative(m.seconds) &&
    (m.duration === null || nonnegative(m.duration)) && nonnegative(m.rate) &&
    nonnegative(m.tracks) && Number.isInteger(m.tracks)
}
