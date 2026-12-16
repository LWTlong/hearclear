import { validSegment, type Segment } from './speech.mts'

function timestamp(raw: string) {
  const stamp = /^(?:(\d{1,2}):)?([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(raw)
  if (!stamp) throw Error('Invalid timestamp')
  return ((Number(stamp[1] ?? 0) * 60 + Number(stamp[2])) * 60 + Number(stamp[3])) * 1000 + Number(stamp[4])
}

export function parseSubtitles(input: string, durationMs: number) {
  const blocks = input.replace(/^﻿/, '').trim().replace(/\r\n?/g, '\n').split(/\n[ \t]*\n+/)
  const vtt = /^WEBVTT(?:\s|$)/.test(blocks[0])
  if (vtt) blocks.shift()
  const rows: Segment[] = []
  for (const block of blocks) {
    if (vtt && /^NOTE(?:\s|$)/.test(block)) continue
    const lines = block.split('\n')
    if (!lines[0].includes('-->')) lines.shift()
    const times = lines.shift()?.trim().match(/^(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/)
    if (!times) throw Error('Invalid subtitles')
    const startMs = timestamp(times[1]), endMs = timestamp(times[2])
    const text = lines.join(' ').replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').trim()
    const row = { startMs, endMs, text, zh: '' }
    if (!validSegment(row) || endMs > durationMs + 200 || text.includes('\0') || rows.length >= 2000) throw Error('Invalid subtitle range')
    rows.push(row)
  }
  if (!rows.length) throw Error('No subtitles')
  return rows.sort((a,b) => a.startMs - b.startMs)
}
