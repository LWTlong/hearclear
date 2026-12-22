export const creativeWeights = {
  pose: ['pose', 'keypointrcnn_resnet50_fpn_coco-fc266e95.pth', 237034793, 'fc266e953d2b302cdcbb9ae66f71f6b0d4649928bf02dc573961e361e4918926'],
  text: ['text_encoders', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', 6735906897, 'c3355d30191f1f066b26d93fba017ae9809dce6c627dda5f6a66eaa651204f68'],
  vace: ['diffusion_models', 'wan2.1_vace_1.3B_fp16.safetensors', 4309519800, '640ccc0577e6a5d4bb15cd91b11b699ef914fc55f126c5a1c544e152130784f2'],
  vae: ['vae', 'wan_2.1_vae.safetensors', 253815318, '2fc39d31359a4b0a64f55876d8ff7fa8d780956ae2cb13463b0223e15148976b']
} as const
export type CreationMode = 'pose' | 'motion' | 'story'
export type AssetType = 'source' | 'photo'
export type Asset = { id: string; name: string; kind: AssetType }
export type Creation = {
  mode: CreationMode
  size: 'portrait' | 'landscape'
  seconds: number
  start: number
  anchor: number | null
  source?: string
  photo?: string
  audio: boolean
  cpu: boolean
  profile: 'compact' | 'detail' | 'native'
  prompts: string[]
  seed: number
  previewShot?: number
}
export const shotCount = (seconds: number) => Math.ceil(seconds / 2)
const token = (value: unknown) => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)
export function validCreation(input: unknown): input is Creation {
  if (!input || typeof input !== 'object') return false
  const c = input as Creation
  if (!['portrait', 'landscape'].includes(c.size) || !['pose', 'motion', 'story'].includes(c.mode) ||
    typeof c.audio !== 'boolean' || typeof c.cpu !== 'boolean' || !['compact', 'detail', 'native'].includes(c.profile) ||
    !Number.isFinite(c.start) || c.start < 0 || c.start > 3600 ||
    !Number.isInteger(c.seed) || c.seed < 0 || c.seed >= 2 ** 32 ||
    (c.anchor !== null && !(Number.isFinite(c.anchor) && c.anchor >= 0 && c.anchor <= 1)) ||
    !Array.isArray(c.prompts) || c.prompts.length > 15 ||
    (c.photo !== undefined && !token(c.photo)) || (c.source !== undefined && !token(c.source))) return false
  for (const text of c.prompts) if (typeof text !== 'string' || !text.trim() || text.length > 480 || text.includes('\0')) return false
  if (c.previewShot !== undefined && (c.mode !== 'story' || !Number.isInteger(c.previewShot) ||
    c.previewShot < 0 || c.previewShot >= c.prompts.length)) return false
  if (c.mode === 'story') return c.profile !== 'native' && !c.source && !c.audio &&
    [15, 20, 30].includes(c.seconds) && c.prompts.length === shotCount(c.seconds)
  if (!c.source || ![2, 4].includes(c.seconds)) return false
  return c.mode === 'pose' ? !c.photo && !c.audio && !c.prompts.length : !!c.photo && c.prompts.length === 1
}

// The project timeline is measured in output frames. Wan needs one extra boundary sample per window.
export function creationPlan(request: Creation) {
  const { profile, mode, seconds } = request
  const size = profile === 'native' ? [832, 480] : profile === 'compact' ? [256, 144] : [320, 192]
  if (request.size === 'portrait') size.reverse()
  // Trade additional serial windows for pixels. Keep the optional 480p experiment to one second per pass.
  const frames = mode === 'story' || profile === 'detail' ? 33 : 17
  const count = mode === 'story' ? shotCount(seconds) : seconds * 16 / (frames - 1)
  const keep = seconds * 16 / count
  return { size, count, frames, keep, steps: profile === 'compact' ? 16 : 24 }
}

export function shotIndices(request: Creation) {
  return request.previewShot === undefined
    ? Array.from({ length: creationPlan(request).count }, (_, index) => index)
    : [request.previewShot]
}

// Editable first pass for scripts. Keep every sentence, even when the story has more beats than cuts.
export function splitStory(script: string, seconds: number) {
  const beats = script.trim().split(/(?<=[。！？!?；;])|\n+/u).map(t => t.trim()).filter(Boolean)
  if (!beats.length) return []
  const count = shotCount(seconds)
  return Array.from({ length: count }, (_, i) => {
    const first = Math.floor(i * beats.length / count)
    return beats.slice(first, Math.max(first + 1, Math.floor((i + 1) * beats.length / count))).join(' ')
  })
}

export function editArguments(seconds: number, audio?: { path: string; start: number }) {
  const args = ['-nostdin', '-v', 'error', '-n', '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', 'shots.txt']
  if (audio) args.push('-ss', String(audio.start), '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm', '-i', audio.path)
  args.push('-map', '0:v:0', '-c:v', 'copy')
  if (audio) args.push('-map', '1:a:0?', '-c:a', 'aac', '-b:a', '128k')
  return [...args, '-map_metadata', '-1', '-t', String(seconds), '-movflags', '+faststart', 'result.mp4']
}
