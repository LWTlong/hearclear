import { blockMs, overlapMs } from './speech.mts'

// Both adjacent reads contain the same 1.2 s of PCM. Choose one low-energy boundary on the media clock.
export function voiceBoundary(samples: Int16Array, centerMs: number) {
  const first = (centerMs - overlapMs) * 16, last = (centerMs + overlapMs) * 16
  if (first < 0 || last > samples.length) return centerMs
  let energy = 0, best = Infinity, cut = centerMs
  const width = 80 * 16
  for (let i = first; i < last; i++) {
    energy += samples[i] ** 2
    if (i >= first + width) energy -= samples[i-width] ** 2
    if ((i + 1) % 160) continue
    const ms = (i + 1 - width / 2) / 16
    const distance = Math.abs(ms - centerMs)
    if (distance > 400) continue
    const score = (energy / width + 1) * (1 + distance / 400)
    if (score < best) { best = score; cut = ms }
  }
  return cut
}

export function voiceRange(pcm: Int16Array, offset: number, start: number, duration: number) {
  const end = Math.min(start + blockMs, duration)
  const from = start === 0 ? 0 : voiceBoundary(pcm, start-offset)
  const to = end === duration ? pcm.length / 16 : voiceBoundary(pcm, end-offset)
  // Keep the available silent lead for VAD, but never feed speech from the preceding block twice.
  const first = pcm.subarray(0, from * 16).every(s => Math.abs(s) <= 3) ? 0 : from * 16
  return { startMs: offset + from, first, last: to * 16 }
}
