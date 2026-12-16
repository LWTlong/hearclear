import test from 'node:test'
import assert from 'node:assert/strict'
import { collect, cut, subtitles, validExport } from '../src/shared/export.mts'

const a = { startMs: 5000, endMs: 10000 }
const b = { startMs: 25000, endMs: 30000 }
const first = { startMs: 5600, endMs: 8666, text: 'first', zh: '第一句' }
const second = { startMs: 25600, endMs: 27682, text: 'second', zh: '第二句' }
const options = { mode: 'bilingual', format: 'srt', clips: [a, b] }

test('export intersects both clips and maps repeats and reverse order to a new timeline', () => {
  const lines = cut([first, second], [a, b])
  assert.deepEqual(lines.map(c => [c.startMs, c.endMs]), [[600, 3666], [5600, 7682]])
  assert.match(subtitles(lines, options), /00:00:05,600 --> 00:00:07,682\nsecond\n第二句/)
  assert.equal(cut([first, second], [b, a])[0].text, 'second')
  assert.equal(cut([first], [a, a])[1].startMs, 5600)
  assert.deepEqual(cut([first], [{ startMs: 6000, endMs: 7000 }]), [{ ...first, startMs: 0, endMs: 1000 }])
  assert.match(subtitles(lines, { ...options, format: 'vtt', mode: 'chinese' }), /^WEBVTT\n\n1\n00:00:00.600 --> 00:00:03.666\n第一句/)
  assert.ok(!validExport(options, 20000))
})

test('closed viewing session cannot invalidate a save, gaps must be completed explicitly', async () => {
  const view = new Map([[5000, { ...a, segments: [first] }]])
  const cache = new Map(view)
  view.clear()
  const reads = []
  const output = await collect(options, 60000, cache, async startMs => {
    reads.push(startMs)
    return { startMs, endMs: startMs + 5000, segments: startMs === 25000 ? [second] : [] }
  }, () => {})
  assert.deepEqual(output.map(s => s.text), ['first', 'second'])
  assert.ok(!reads.includes(5000) && reads.includes(25000))
  await assert.rejects(collect(options, 60000, cache, async () => ({ startMs: 1000 }), () => {}), /Incomplete/)
})
