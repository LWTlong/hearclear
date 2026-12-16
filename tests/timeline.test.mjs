import { test } from 'node:test'
import assert from 'node:assert/strict'
import { windowCues, escapeCue } from '../src/shared/timeline.mts'
import { isCommand } from '../src/shared/policy.mts'

test('seek starts at active cues, ignores duplicate ids and respects half-open boundaries', () => {
  const cues = Array.from({ length: 100 }, (_, i) => ({ id: '', startTime: i * 5, endTime: i * 5 + 4 }))
  const at36 = [...windowCues(cues, [cues[7]], 36)]
  assert.equal(at36[0], cues[7])
  assert.equal(at36.at(-1), cues[16])
  assert.equal([...windowCues(cues, [cues[1]], 6)][0], cues[1])
  assert.equal([...windowCues(cues, [cues[1]], 9)][0], cues[2])
  assert.equal(windowCues(cues, [cues[0]], 0).size, 9)
})

test('dense tracks cannot build an unbounded queue', () => {
  const cues = Array.from({ length: 5000 }, (_, i) => ({ startTime: i / 1000, endTime: 10 }))
  assert.equal(windowCues(cues, null, 0).size, 40)
  assert.equal(windowCues(cues, cues, 6).size, 40)
})

test('web and model text cannot inject cue markup, commands require a known mode', () => {
  assert.equal(escapeCue('<b>A & B</b>'), '&lt;b&gt;A &amp; B&lt;/b&gt;')
  for (const mode of ['off', 'bilingual', 'original']) assert.ok(isCommand({ action: 'subtitles', mode }))
  assert.ok(!isCommand({ action: 'subtitles', mode: 'upload' }))
})
