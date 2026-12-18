import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as tick } from 'node:timers/promises'
import { captionLanguage, watchCaptions, watchId } from '../src/main/youtube.mts'
import { parseCaptions, normalize, parseTranscript, transcriptRequest } from '../src/main/caption-parser.mts'
import { fragmentInfo, publicFragment } from '../src/main/cached-audio.mts'

test('CC responses must match the selected YouTube watch video and format', () => {
  const id='abcdefghijk', site='https://www.youtube.com'
  const path=`/api/timedtext?v=${id}&fmt=json3&lang=en`
  assert.equal(watchId(`${site}/watch?v=${id}`),id)
  assert.equal(watchId(`https://other.example/watch?v=${id}`),undefined)
  assert.equal(captionLanguage(site+path,id),'en')
  assert.equal(captionLanguage(site+path+'&tlang=zh-Hans',id),'zh-Hans')
  assert.equal(captionLanguage(site+path,'newvideo123'),undefined)
  assert.equal(captionLanguage('https://example.org'+path,id),undefined)
  assert.equal(captionLanguage(site+path.replace('json3','vtt'),id),'en')
  assert.equal(captionLanguage(site+path.replace('json3','unknown'),id),undefined)
})

test('only the main frame can supply CC, late bodies expire and other debuggers retain ownership',async () => {
  const id = 'abcdefghijk', site = 'https://www.youtube.com'
  let attached = false, reads = 0, delivered = 0, epoch = 0
  const debug = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach() { attached = true },
    detach() { attached = false },
    async sendCommand(cmd) {
      if (cmd === 'Page.getFrameTree') return {frameTree:{frame:{id:'main'}}}
      if (cmd === 'Network.getResponseBody') {
        reads++
        return {body:'WEBVTT\n\n00:01.000 --> 00:02.000\nWelcome'}
      }
    }
  })
  const wc = {debugger:debug, getURL:()=>`${site}/watch?v=${id}`, isDestroyed:()=>false}
  const statuses = []
  const start = () => watchCaptions(wc,id,()=>epoch,s=>statuses.push(s),()=>delivered++)
  const stop = start()
  await tick()
  function request(requestId,frameId='main',video=id) {
    const url = `${site}/api/timedtext?v=${video}&fmt=vtt&lang=en`
    const send = (method,data) => debug.emit('message',null,`Network.${method}`,{requestId,frameId,type:'XHR',...data})
    send('requestWillBeSent',{request:{method:'GET',url}})
    send('responseReceived',{response:{url,status:200}})
    send('loadingFinished',{encodedDataLength:42})
  }
  request('iframe','child')
  request('wrong','main','newvideo123')
  assert.equal(reads,0)
  request('previous audio')
  epoch++
  await tick()
  assert.equal(delivered,0)
  request('current')
  await tick()
  assert.equal(delivered,1)
  request('closing')
  stop()
  await tick()
  assert.equal(delivered,1)
  assert.equal(attached,false)
  assert.equal(debug.listenerCount('message')+debug.listenerCount('detach'),0)
  debug.attach()
  start()()
  assert.equal(attached,true)
  assert.equal(statuses.at(-1),'BUSY')
})

test('rolling captions, coincident events and local recovery of bad cues',()=>{
  const row = (tStartMs, ...parts) => ({tStartMs,dDurationMs:3000,segs:parts.map(utf8=>({utf8}))})
  const parse = (...events) => parseCaptions(JSON.stringify({events}))
  assert.deepEqual(parse({},row(500,'first',' line'),row(700,'\n'),row(1200,'second')).rows, [
    {startMs:500,endMs:1200,text:'first line',zh:''},{startMs:1200,endMs:4200,text:'second',zh:''}])
  for (const bad of [row(-1,'bad'),row(1000,'x'.repeat(501)),row(860000000,'late')]) {
    const result = parse(row(500,'first'),bad,row(1500,'last'))
    assert.equal(result.dropped,1)
    assert.equal(result.rows.length,2)
  }
  assert.equal(parse(row(500,'same'),row(500,'same'),row(500,'other')).rows[0].text,'same other')
  assert.equal(parse({...row(100,'missing'),dDurationMs:undefined},row(900,'next')).rows[0].endMs,900)
  assert.equal(parse(row(0,'word'),{...row(200,'word plus'),aAppend:1}).rows[1].text,'plus')
  assert.equal(parse(row(0,'one'),row(1000,'two')).rows[0].endMs,3000)
  assert.equal(parse({...row(100,'word'),segs:[{utf8:'word',tOffsetMs:350}]}).rows[0].startMs,450)
  assert.equal(parse(...Array.from({length:4500},(_,i)=>row(i*1000,'cue'))).rows.length,4500)
  assert.equal(normalize([{startMs:0,text:'end'}],false,true).estimated,1)
  const merged = normalize([{startMs:0,text:'first'},{startMs:0,text:'second'},{startMs:900,text:'next'}],false,true)
  assert.deepEqual(merged.rows[0],{startMs:0,endMs:900,text:'first second',zh:''})
  assert.equal(merged.dropped,0)
})

test('format diagnostics and recovery of timed text without expanding entities',()=>{
  assert.equal(parseCaptions('').error,'EMPTY_BODY')
  assert.equal(parseCaptions('<html>').error,'INVALID_FORMAT')
  assert.equal(parseCaptions(' '.repeat(7*1024*1024)).error,'BODY_LIMIT')
  assert.equal(parseCaptions('<transcript><text start="1.25" dur="2.5">Tom &amp; Jo</text></transcript>').rows[0].text,'Tom & Jo')
  assert.equal(parseCaptions('<timedtext><body><p t="234" d="456"><s>A</s><s> B</s></p></body></timedtext>').rows[0].endMs,690)
  assert.equal(parseCaptions('WEBVTT\n\nbad --> bad\nignore\n\n00:01.234 --> 00:02.345\n<b>Hello</b>').rows[0].startMs,1234)
})

test('only transcript responses tied to this video supply precise cues',()=>{
  const post = JSON.stringify({params:Buffer.from('\x0a\x0babcdefghijk').toString('base64url')})
  assert.ok(transcriptRequest(post,'abcdefghijk'))
  assert.equal(transcriptRequest(post,'newvideo123'),false)
  assert.equal(transcriptRequest('{','abcdefghijk'),false)
  const result = parseTranscript(JSON.stringify({actions:[{content:{initialSegments:[
    {transcriptSegmentRenderer:{startMs:'1234',endMs:'5678',snippet:{runs:[{text:'Test '},{text:'text'}]}}},
    {transcriptSegmentViewModel:{startMs:'6500',endMs:'9000',text:{content:'Next'}}},
    {continuationItemRenderer:{}}
  ]}}]}))
  assert.deepEqual(result.rows[0],{startMs:1234,endMs:5678,text:'Test text',zh:''})
  assert.equal(result.rows.length,2)
  assert.equal(result.truncated,true)
})

test('cached audio requires a bounded public response with a strong validator',()=>{
  const url='https://cdn.example/part.m4s?signature=fixture'
  const headers = {'content-type':'audio/mp4','content-length':'12000','access-control-allow-origin':'*',etag:'"part"','cache-control':'max-age=300'}
  const check = changes => publicFragment(url,200,name=>({...headers,...changes})[name])
  assert.equal(check({}).size,12000)
  for (const bad of [{'cache-control':'private, max-age=300'},{'cache-control':'no-store, max-age=300'},
    {'set-cookie':'cookie'},{vary:'Authorization'},{etag:'W/"part"'},{'content-length':'1000000'},
    {'access-control-allow-origin':'https://example.org'},{'content-type':'video/mp4'}]) assert.equal(check(bad),undefined)
  for (const bad of ['pssh','senc','enca','saiz']) assert.throws(()=>fragmentInfo(Buffer.from(bad)),/Protected/)
  assert.throws(()=>fragmentInfo(Buffer.alloc(32)))
})
