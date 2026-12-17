import test from 'node:test'
import assert from 'node:assert/strict'
import { captionLanguage, captionRows, watchId } from '../src/main/youtube.mts'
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
  assert.equal(captionLanguage(site+path.replace('json3','vtt'),id),undefined)
})

test('rolling auto captions are timed by the source and invalid timelines are refused',()=>{
  const row = (tStartMs, ...parts) => ({tStartMs,dDurationMs:3000,segs:parts.map(utf8=>({utf8}))})
  const parse = (...events) => captionRows(JSON.stringify({events}))
  assert.deepEqual(parse({},row(500,'first',' line'),row(700,'\n'),row(1200,'second')), [
    {startMs:500,endMs:1200,text:'first line',zh:''},{startMs:1200,endMs:4200,text:'second',zh:''}])
  for (const bad of [row(-1,'bad'),row(500,'same'),row(1000,'x'.repeat(501)),row(860000000,'late')]) assert.deepEqual(parse(row(500,'first'),bad),[])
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
