export const maxSourceLength = 500

export function escapeCue(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

// Native tracks are ordered by start time. Include overlapping active cues at a seek.
export function windowCues<T extends { startTime: number; endTime: number }>(
  cues: ArrayLike<T>, active: ArrayLike<T> | null, now: number
) {
  let lo = 0
  let hi = cues.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (cues[mid].startTime < now) lo = mid + 1
    else hi = mid
  }
  const selected = new Set<T>()
  for (let i = 0; active && i < active.length && selected.size < 40; i++) {
    const cue = active[i]
    if (cue.startTime <= now && now < cue.endTime) selected.add(cue)
  }
  for (let i = lo; i < cues.length && selected.size < 40 && cues[i].startTime < now + 45; i++) {
    selected.add(cues[i])
  }
  return selected
}
