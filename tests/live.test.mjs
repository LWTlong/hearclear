import test from 'node:test'
import assert from 'node:assert/strict'
import { frameSamples, speechGain, spokenLanguage, utterances, validPCM, trimOverlap } from '../src/shared/live.mts'

test('only substantive speech establishes the language for short replies', () => {
  assert.equal(spokenLanguage('en','Huh? (upbeat music) [music playing]'),undefined)
  assert.equal(spokenLanguage('ko','너는 왜?'),undefined)
  assert.equal(spokenLanguage('ja','もしもし、お母さん？'),'ja')
  assert.equal(spokenLanguage('ko','어디로 가세요?'),'ko')
  assert.equal(spokenLanguage('en','How are you today?'),'en')
})

test('gain lifts quiet speech without clipping peaks or lifting steady noise', () => {
  const samples = new Int16Array(32 * frameSamples)
  assert.equal(speechGain(samples), 1)
  samples.fill(20)
  assert.equal(speechGain(samples), 1)
  samples.fill(0, 0, 8 * frameSamples)
  assert.equal(speechGain(samples), 16)
  samples[0] = -4000
  assert.equal(speechGain(samples), 8)
  samples[0] = -32768
  assert.equal(speechGain(samples), 1)
})

function stream() {
  const feed = utterances()
  return (frames, volume) => Array.from({ length: frames }, () => feed(new Float32Array(frameSamples).fill(volume))).filter(Boolean)
}

test('silence produces no work, a pause closes speech within 256 ms', () => {
  const send = stream()
  assert.deepEqual(send(200, 0), [])
  assert.deepEqual(send(30, 0.05), [])
  const chunks = send(8, 0)
  assert.equal(chunks.length, 1)
  assert.ok(validPCM(chunks[0]))
  assert.ok(chunks[0].length < 16000 * 2)
  assert.deepEqual(send(100, 0), [])
})

test('low-volume speech survives a transition from loud speech', () => {
  const send = stream()
  send(45, 0.12)
  send(90, 0.00004)
  send(32, 0.0008)
  assert.equal(send(8, 0.00004).length, 1)
})

test('continuous speech retains context with bounded IPC and no undersized requests', () => {
  const send = stream()
  const chunks = send(220, 0.03)
  assert.equal(chunks.length, 2)
  assert.ok(chunks.every(validPCM))
  assert.deepEqual(chunks[0].slice(-7 * frameSamples), chunks[1].slice(0, 7 * frameSamples))
  for (const invalid of [null, [], new Float32Array(16000), new Int16Array(10), new Int16Array(64000), new Int16Array(16000).subarray(0, 8192)]) assert.equal(validPCM(invalid), false)
  assert.equal(trimOverlap('Use Amazon S3.', 'Amazon S3 to store files.'), 'to store files.')
  assert.equal(trimOverlap('We can', 'cancel now.'), 'cancel now.')
})
