import test from 'node:test'
import assert from 'node:assert/strict'
import { observedRendition, parsePlaylist, sameSpeech, speechWindow, validInput } from '../src/shared/speech.mts'
import { voiceRange } from '../src/shared/boundary.mts'
import { isCommand } from '../src/shared/policy.mts'

test('speech inputs use the media grid and a bounded duration and language', () => {
  const input = { src: 'https://example.org/a.mp4', alternate: '', startMs: 5000, durationMs: 5800, language: 'ja' }
  assert.ok(validInput(input))
  for (const changes of [{ startMs: 1 }, { startMs: -5000 }, { durationMs: 5000 }, { durationMs: 86400001 }, { language: 'invalid' }, { alternate: 'a'.repeat(2049) }]) {
    assert.ok(!validInput({ ...input, ...changes }))
  }
  assert.ok(isCommand({ action: 'language', language: 'ko' }))
  assert.ok(!isCommand({ action: 'language', language: 'cn' }))
})

test('VOD playlist uses actual fragment durations and rejects external or protected sources', () => {
  const url = 'http://127.0.0.1:4178/a/index.m3u8'
  const playlist = name => `#EXTM3U\n#EXTINF:4.9,\n${name}\n#EXTINF:5.1,\nb.ts\n#EXT-X-ENDLIST`
  assert.deepEqual(parsePlaylist(playlist('a.ts'), url).map(s => [s.start, s.end]), [[0, 4.9], [4.9, 10]])
  for (const name of ['../a.ts', 'https://other.org/a.ts', 'a.ts?key=x', '#EXT-X-KEY:METHOD=AES-128\na.ts', '#EXT-X-DISCONTINUITY\na.ts', 'a.m3u8', '']) {
    assert.throws(() => parsePlaylist(playlist(name), url))
  }
  assert.throws(() => parsePlaylist(playlist('a.ts').replace('#EXT-X-ENDLIST', ''), url))
})

test('HLS selects an observed rendition and restricts initialization and media to its directory', () => {
  const url = 'https://cdn.example/film/master.m3u8'
  const child = 'https://cdn.example/film/stream.m3u8?v=1'
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\nstream.m3u8?v=1'
  assert.ok(observedRendition(master,url,child))
  assert.ok(!observedRendition(master,url,child+'2'))
  assert.ok(!observedRendition(master+'\n#EXT-X-SESSION-KEY:METHOD=AES-128',url,child))
  const vod = '#EXTM3U\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MAP:URI="audio/init.mp4"\n#EXTINF:4,\naudio/part.1.m4s\n#EXT-X-ENDLIST'
  const [part] = parsePlaylist(vod,child)
  assert.equal(part.initialization,'https://cdn.example/film/audio/init.mp4')
  assert.equal(part.url,'https://cdn.example/film/audio/part.1.m4s')
  for (const bad of ['../init.mp4','/elsewhere/init.mp4','https://other.example/init.mp4','%2e%2e/init.mp4','audio/init.mp4?token=x']) {
    assert.throws(()=>parsePlaylist(vod.replace('audio/init.mp4',bad),child))
  }
})

test('pretranslation stops at a gap, resumes below 15s and fills to 45s', () => {
  const blocks = new Map(Array.from({ length: 9 }, (_, i) => [i * 5000, { segments: [] }]))
  assert.deepEqual(speechWindow(blocks, 0, 60000, true), { start: 0, ahead: 45, next: null })
  assert.equal(speechWindow(blocks, 30000, 60000, false).next, null)
  assert.equal(speechWindow(blocks, 30001, 60000, false).next, 45000)
  blocks.delete(10000)
  assert.deepEqual(speechWindow(blocks, 6000, 60000, false), { start: 5000, ahead: 4, next: 10000 })
  assert.equal(speechWindow(blocks, 36000, 38000, true).ahead, 2)
  assert.equal(speechWindow(blocks, 38000, 38000, true).next, null)
})

test('adjacent decodes choose the same low-energy cut and report actual coverage', () => {
  const pcm = new Int16Array(160000).fill(3500)
  pcm.fill(0, 5200*16, 5300*16)
  const left = voiceRange(pcm.subarray(0,5600*16),0,0,10000)
  const right = voiceRange(pcm.subarray(4400*16),4400,5000,10000)
  assert.ok(right.startMs >= 5200 && right.startMs <= 5300)
  assert.equal(left.last/16, right.startMs)
  assert.equal(4400 + right.first/16, right.startMs)
  const silence = voiceRange(new Int16Array(6200*16), 4400, 5000, 10000)
  assert.equal(silence.first, 0)
  assert.equal(silence.startMs, 5000)
  const block = { fromMs:right.startMs, toMs:10000, segments:[] }
  assert.equal(speechWindow(new Map([[5000,block]]),5100,10000,true).next,0)
  assert.equal(speechWindow(new Map([[0,{segments:[],toMs:4650}]]),0,10000,true).ahead,4)
})

test('suppress duplicate speech in overlapping windows but preserve repeated words', () => {
  const a = { startMs: 4500, endMs: 5300, text: 'Hello!' }
  assert.ok(sameSpeech(a, { ...a, startMs: 4700, text: 'hello' }))
  assert.ok(!sameSpeech(a, { ...a, startMs: 5300, endMs: 6100 }))
  assert.ok(!sameSpeech(a, { ...a, text: 'Goodbye' }))
})
