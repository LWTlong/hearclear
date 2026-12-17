// 32 ms frames at 16 kHz. The local recognizer still runs Silero on each utterance.
export const frameSamples = 512
const limit = 112
const lead = 7
const silence = 8

export function validPCM(value: unknown): value is Int16Array {
  return value instanceof Int16Array && value.length >= 16 * frameSamples && value.length <= limit * frameSamples &&
    value.length % frameSamples === 0 && value.byteLength === value.buffer.byteLength
}

// Estimate the level of active speech without letting a short loud tail dominate the next voice.
export function speechGain(samples: Int16Array) {
  const levels = new Float32Array(Math.floor(samples.length / frameSamples))
  let peak = 0, energy = 0
  for (let i = 0; i < samples.length; i++) {
    peak = Math.max(peak, Math.abs(samples[i]))
    energy += samples[i] ** 2
    if ((i + 1) % frameSamples === 0) {
      levels[(i + 1) / frameSamples - 1] = Math.sqrt(energy / frameSamples)
      energy = 0
    }
  }
  if (levels.length < 8 || peak >= 16384) return 1
  levels.sort()
  const high = levels[Math.floor(levels.length * 0.9)]
  if (high < 12 || high < 3 * levels[Math.floor(levels.length * 0.1)]) return 1
  return Math.max(1, Math.min(16, 1024 / high, 32000 / peak))
}

export function utterances() {
  const buffer = new Int16Array(limit * frameSamples)
  const recent = new Float32Array(72)
  let count = 0, voiced = 0, quiet = 0, frames = 0, threshold = 0.00025
  return (samples: Float32Array) => {
    if (samples.length !== frameSamples) throw Error('Unexpected audio frame')
    let power = 0
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i]
      power += sample * sample
      buffer[count * frameSamples + i] = Math.max(-32768, Math.min(32767, sample * 32768))
    }
    count++
    const level = Math.sqrt(power / frameSamples)
    if (frames >= 16 && frames % 4 === 0) {
      const levels = recent.slice(0, Math.min(recent.length, frames)).sort()
      const low = levels[Math.floor(levels.length * 0.12)], high = levels[Math.floor(levels.length * 0.9)]
      // Quiet speakers and a steady background both defeat a fixed absolute threshold.
      threshold = Math.max(0.00013, Math.min(high * 0.5, Math.max(high * 0.08, low * 1.6)))
    }
    recent[frames++ % recent.length] = level
    if (level > threshold) {
      voiced++
      quiet = 0
    } else quiet++
    const cut = count === limit || (count >= 16 && quiet >= (count >= 80 ? 4 : silence))
    if (!cut) return
    const result = voiced >= 3 ? buffer.slice(0, count * frameSamples) : undefined
    // Keep onset context, including the tail when a long utterance hits the hard limit.
    buffer.copyWithin(0, (count - lead) * frameSamples, count * frameSamples)
    count = lead
    voiced = quiet = 0
    return result
  }
}

// Ignore brief interjections and sound labels when establishing the language of a conversation.
export function spokenLanguage(language: string, text: string) {
  if (language === 'ja' && (text.match(/[ぁ-ヺ]/gu)?.length ?? 0) >= 3) return 'ja'
  if (language === 'ko' && (text.match(/[가-힣]/gu)?.length ?? 0) >= 4) return 'ko'
  if (language === 'en' && (text.replace(/\([^)]*\)|\[[^\]]*\]/g, '').match(/[a-z]{2,}/gi)?.length ?? 0) >= 4) return 'en'
}

export function trimOverlap(previous: string, next: string) {
  const normalize = (s: string) => s.toLowerCase().replace(/[\p{P}\s]+$/gu, '')
  const left = normalize(previous)
  const words = next.split(/\s+/)
  for (let n = Math.min(5, words.length); n > 0; n--) {
    const head = normalize(words.slice(0, n).join(' '))
    if (head && (left === head || left.endsWith(' ' + head))) return words.slice(n).join(' ')
  }
  return next
}
