import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import { CaptionQueue, pairTracks } from '../src/main/caption-queue.mts'

const track = (n, interval = 1000) => ({ key:'.en', language:'en',source:'timedtext', complete:true,
  rows:Array.from({length:n},(_,i) => ({ text:'Test ' + i, startMs:i*interval,endMs:i*interval+interval,zh:'' })) })
const noop = () => {}

test('ordinary time updates never cancel the active future inference, seeks reject late writes', async () => {
  const tasks = []
  const t = track(120)
  const q = new CaptionQueue(t,false,(text,signal) => new Promise(resolve => tasks.push({text,signal,resolve})),noop)
  q.move(0)
  tasks[0].resolve('零')
  await tick()
  assert.equal(q.snapshot(0).through,1000)
  q.move(100); q.move(200)
  assert.equal(tasks.length,2)
  assert.equal(tasks[1].signal.aborted,false)
  q.move(60000,true)
  assert.equal(tasks[1].signal.aborted,true)
  assert.equal(tasks[2].text,'Test 60')
  tasks[1].resolve('过期')
  tasks[2].resolve('六十')
  await tick()
  assert.equal(t.rows[1].zh,'')
  assert.equal(t.rows[60].zh,'六十')
  q.move(0,true)
  assert.equal(tasks.at(-1).text,'Test 1')
  assert.equal(q.snapshot(0).through,1000)
  q.cancel()
  tasks.at(-1).resolve('换轨前')
  await tick()
  assert.equal(t.rows[1].zh,'')
})

test('paused dense track continues beyond both mounted and old processing windows, reuses repeats', async () => {
  const t = track(2000,500)
  t.rows[180].text = t.rows[179].text
  let calls = 0
  const q = new CaptionQueue(t,false,async () => `译文${++calls}`,noop)
  q.move(10000)
  await tick()
  const result = q.snapshot(10000)
  assert.equal(calls,1979)
  assert.equal(result.window.length,96)
  assert.ok(t.rows[120].zh)
  assert.equal(result.through,1000000)
  q.move(60000,true)
  assert.equal(calls,1979)
  const after = q.snapshot(60000)
  assert.equal(after.recent.length,160)
  assert.equal(after.recent[0].startMs,28000)
  assert.equal(after.window[0].startMs,60000)
  assert.equal(q.snapshot(1000000).window.length,0)
  q.cancel()
})

test('source upgrades reuse model work only for the same track, text and context',async () => {
  const memo = new Map()
  let calls = 0
  async function run(key, previous, paired = '') {
    const t = track(2)
    t.key = key
    t.rows[0].text = previous
    t.rows[1].text = 'and there'
    t.rows[1].zh = paired
    const queue = new CaptionQueue(t,false,async () => `本机${++calls}`,noop,memo)
    queue.move(0)
    await tick()
    queue.cancel()
    return t.rows[1].zh
  }
  assert.equal(await run('.en','Here','站点中文'),'站点中文')
  assert.equal(await run('.en','Here'),'本机2')
  assert.equal(await run('a.en','Here'),'本机4')
  assert.equal(await run('.en','Here'),'本机2')
  assert.equal(await run('.en','Elsewhere'),'本机6')
})

test('one failure allows later translations, gets one local retry and stops continuous coverage',async () => {
  const t = track(6)
  let n = 0
  const q = new CaptionQueue(t,false,async text => {
    if (text === 'Test 1') { n++; throw Error('unavailable') }
    return '已译'
  },noop)
  q.move(0)
  await tick()
  assert.ok(t.rows[5].zh)
  assert.equal(q.snapshot(0).through,1000)
  await delay(760)
  assert.equal(n,2)
  assert.equal(q.snapshot(0).failed,1)
  q.move(2000)
  assert.equal(q.snapshot(2000).through,6000)
  q.cancel()
})

test('partial gaps remain unknown and remote services have both time and count budgets',async () => {
  for (const [interval,expected] of [[500,32],[10000,9]]) {
    const t = track(200,interval)
    t.complete = false
    t.rows[0].endMs = 200
    const q = new CaptionQueue(t,true,async ()=>'翻译',noop)
    q.move(0)
    await tick()
    assert.equal(q.snapshot(0).completed,expected)
    assert.equal(q.snapshot(0).through,200)
    q.cancel()
  }
})

test('a short pending overlap blocks coverage without erasing the longer line',async()=>{
  const t=track(2)
  t.rows[0].endMs=8000
  t.rows[0].zh='长句'
  const task=Promise.withResolvers()
  const q=new CaptionQueue(t,false,()=>task.promise,noop)
  q.move(0)
  assert.equal(q.snapshot(0).through,1000)
  task.resolve('短句')
  await tick()
  assert.equal(q.snapshot(0).through,8000)
  q.cancel()
})

test('Chinese pairing handles split, combined and unmatched cues',()=>{
  const t = track(4)
  const zh = [{startMs:20,endMs:1990,text:'合并'}, {startMs:2000,endMs:2480,text:'前'}, {startMs:2480,endMs:3000,text:'后'}]
  assert.deepEqual(pairTracks(t.rows,zh).map(r => r.zh),['合并','合并','前 后',''])
})
