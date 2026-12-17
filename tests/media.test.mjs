import test from 'node:test'
import assert from 'node:assert/strict'
import { dashAudio } from '../src/shared/dash.mts'
import { observedMedia, matchesAudio, matchMedia } from '../src/shared/media.mts'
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
  for (const url of ['https://user@media.example/a.mp4',origin+'/a?token=a','http://other.example/clip.mp4','file:///clip.mp4']) assert.equal(offer(url),undefined)
  assert.equal(observedMedia(origin,origin+'/audio.mpd',200,'xhr','text/html',0),undefined)
  assert.equal(observedMedia(origin,origin+'/audio.m3u8',200,'xhr','application/vnd.apple.mpegurl',0).kind,'hls')
})

test('direct CDN media requires an exact current source, alternate tracks remain same-origin', () => {
  const cdn = 'https://video.example/a.mp4?v=2'
  const clip = observedMedia(origin,cdn,200,'media','video/mp4',NaN)
  assert.equal(clip.kind,'mixed')
  assert.equal(observedMedia(origin,cdn,206,'xhr','video/mp4',1024),undefined)
  assert.equal(observedMedia(origin,'https://video.example/a.m4a',206,'xhr','audio/mp4',1024),undefined)
  const observed = new Map([[cdn,clip],[origin+'/preview.mp4',{kind:'mixed',url:origin+'/preview.mp4'}]])
  assert.equal(matchMedia(origin,cdn,observed),clip)
  assert.equal(matchMedia(origin,cdn+'0',observed),undefined)
  for (const key of ['a','b']) observed.set(key,{kind:'audio',url:origin+'/'+key+'.m4a'})
  assert.equal(matchMedia(origin,'blob:'+origin+'/123',observed),undefined)
})

test('only explicitly public CDN playlists are eligible for verification', () => {
  const master='https://cdn.example/master.m3u8', child='https://cdn.example/stream.m3u8?v=1'
  const read = (url, allow) => observedMedia(origin,url,200,'xhr','audio/x-mpegurl',0,allow)
  assert.equal(read(master,false),undefined)
  assert.equal(read(master+'?token=s',true),undefined)
  const seen = new Map([master,child].map(url=>[url,read(url,true)]))
  assert.equal(matchMedia(origin,'blob:'+origin+'/video',seen).otherPlaylist,child)
  seen.set('extra',read('https://cdn.example/second.m3u8',true))
  assert.equal(matchMedia(origin,'blob:'+origin+'/video',seen),undefined)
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
