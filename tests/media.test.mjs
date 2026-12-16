import test from 'node:test'
import assert from 'node:assert/strict'
import { dashAudio } from '../src/shared/dash.mts'
import { observedMedia, matchesAudio } from '../src/shared/media.mts'
import { parseSubtitles } from '../src/shared/subtitle-file.mts'

import { allowedMediaOrigin, setMediaTestOrigin, mediaRequest } from '../src/main/media-request.mts'

test('only a configured test server can supply loopback media', async () => {
  const local = 'http://127.0.0.1:4178'
  const signal = new AbortController().signal
  await assert.rejects(mediaRequest(local + '/a.mp4', signal), /Invalid media address/)
  await assert.rejects(mediaRequest('https://127.0.0.1/a.mp4', signal), /Private media address/)
  setMediaTestOrigin(local)
  try {
    assert.ok(allowedMediaOrigin(local))
    assert.ok(!allowedMediaOrigin('http://127.0.0.1:4179'))
    assert.ok(!allowedMediaOrigin('http://localhost:4178'))
  } finally { setMediaTestOrigin() }
  assert.ok(!allowedMediaOrigin(local))
})

const origin = 'https://media.example'
test('offers require observed same-origin, public typed media', () => {
  const offer = path => observedMedia(origin,path,206,'media','video/mp4',1000)
  assert.equal(offer(origin+'/play')?.kind,'mixed')
  for (const url of ['https://user@media.example/a.mp4',origin+'/a?token=a','https://other.example/clip.mp4','file:///clip.mp4']) assert.equal(offer(url),undefined)
  assert.equal(observedMedia(origin,origin+'/audio.mpd',200,'xhr','text/html',0),undefined)
  assert.equal(observedMedia(origin,origin+'/audio.m3u8',200,'xhr','application/vnd.apple.mpegurl',0).kind,'hls')
})

test('alignment rejects quiet, unrelated and shifted tracks', () => {
  const a = Int16Array.from({length:32000},(_,i)=>Math.round(Math.sin(i)*(5000 + 4000 * Math.sin(i*i/1000000))))
  assert.ok(matchesAudio(a,a,2000))
  assert.ok(!matchesAudio(a,new Int16Array(a.length),2000))
  assert.ok(!matchesAudio(a,a.slice().reverse(),2000))
  assert.ok(!matchesAudio(a,a,3000))
})

test('simple DASH maps repeats and rejects encryption, external references and time gaps', () => {
  const xml = '<MPD type="static"><Period><Representation mimeType="audio/mp4" id="a" codecs="mp4a.40.2"><SegmentTemplate timescale="1000" initialization="init.mp4" media="$RepresentationID$-$Number%03d$.m4s"><SegmentTimeline><S t="0" d="2000" r="1"/><S d="1000"/></SegmentTimeline></SegmentTemplate></Representation></Period></MPD>'
  const parse = s => dashAudio(s,origin+'/stream.mpd')
  assert.deepEqual(parse(xml).segments.at(-1),{url:origin+'/a-003.m4s',start:4,end:5})
  for(const data of ['<ContentProtection/>','<BaseURL>','<!ENTITY x>']) assert.throws(()=>parse(data+xml))
  for(const [a,b] of [['static','dynamic'],['init.mp4','../init.mp4'],['t="0"','t="1"'],['r="1"','r="-1"'],['r="1"','r="100000000"']]) assert.throws(()=>parse(xml.replace(a,b)))
})

test('SRT and VTT load as bounded plain text, malformed files never partially replace captions', () => {
  const srt = '1\r\n00:00:01,200 --> 00:00:02,350\r\n<i>one</i>\r\ntwo'
  const vtt = 'WEBVTT\n\nNOTE glossary\n\nA\n00:01.200 --> 00:02.350 align:start\none two'
  assert.deepEqual(parseSubtitles(srt,3000),parseSubtitles(vtt,3000))
  assert.equal(parseSubtitles(srt,3000)[0].text,'one two')
  for (const text of [srt+'\n\n2\ninvalid',srt.replace('02,350','01,100'),srt.replace('two','x'.repeat(501))]) assert.throws(()=>parseSubtitles(text,3000))
  assert.throws(()=>parseSubtitles(srt,1000))
})
