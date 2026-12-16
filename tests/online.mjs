import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

process.loadEnvFile('.env.local')
const dir = await mkdtemp(join(tmpdir(),'hc-media-'))
const asset = resolve(process.env.HEARCLEAR_FIXTURES, 'assets')
const mime = { mp4:'video/mp4', m4a:'audio/mp4', m3u8:'application/vnd.apple.mpegurl', mpd:'application/dash+xml', m4s:'audio/mp4', ts:'video/mp2t' }
const requests = []
const server = createServer(async (req,res) => {
  const name = req.url.slice(1)
  if (name === 'embedded') return res.writeHead(200,{'Content-Type':'text/html'}).end('<iframe width="720" height="460" src="/subtitles"></iframe>')
  if (name === 'subtitles') return res.writeHead(200,{'Content-Type':'text/html','Content-Security-Policy':"media-src 'self'"}).end('<video controls width="650" src="a.mp4"><track kind="subtitles" srclang="en" src="a.vtt" default></video>')
  if (name === 'a.vtt') return res.writeHead(200,{'Content-Type':'text/vtt'}).end(await readFile(join(asset,'a.vtt')))
  if (['direct','audio','hls','dash','wrong','diverged','denied'].includes(name)) {
    const hint = {audio:'a.m4a', hls:'audio.m3u8', dash:'stream.mpd', wrong:'wrong.m4a', diverged:'diverged.m4a'}[name]
    const setup = hint ? `const video = document.querySelector('video');
      const data = await fetch('a.mp4').then(r => r.blob());
      await fetch('${hint}', ${hint.endsWith('.m4a') ? `{headers:{Range:'bytes=0-2047'}}` : '{}'});
      video.src = URL.createObjectURL(data)` : `document.querySelector('video').src='a.mp4'`
    res.writeHead(200,{'Content-Type':'text/html'}).end(`<video width="700" controls ${name === 'denied' ? 'controlslist="nodownload"' : ''}></video><script type="module">${setup}</script>`)
    return
  }
  if (!/^[\w-]+\.(?:mp4|m4a|m3u8|mpd|m4s|ts)$/.test(name)) return res.writeHead(404).end()
  requests.push(name)
  try {
    const data = await readFile(join(/\.(mpd|m4s)$|^(wrong|diverged)/.test(name) ? dir : asset, name))
    const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/)
    const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || data.length-1),data.length-1)
    const headers = { 'Content-Type': mime[name.split('.').at(-1)], 'Accept-Ranges':'bytes','Content-Length':end-start+1,'Cache-Control':'no-store' }
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${data.length}`
    res.writeHead(range ? 206 : 200, headers).end(data.subarray(start,end+1))
  } catch { res.writeHead(404).end() }
})
let app
try {
  const ffmpeg = (...args) => execFileSync(process.env.HEARCLEAR_FFMPEG, ['-nostdin','-loglevel','error','-n',...args])
  ffmpeg('-i',join(asset,'a.mp4'),'-map','0:a:0','-c','copy','-seg_duration','5','-f','dash',join(dir,'stream.mpd').replaceAll('\\','/'))
  ffmpeg('-i',join(asset,'a.m4a'),'-af','areverse','-c:a','aac',join(dir,'wrong.m4a'))
  ffmpeg('-i',join(asset,'a.m4a'),'-af',"volume=enable='gte(t,4)':volume=0",'-c:a','aac',join(dir,'diverged.m4a'))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const packaged = process.env.HEARCLEAR_EXE
  app = await electron.launch({ executablePath:packaged || executablePath, args:[`--user-data-dir=${join(dir,'profile')}`,...(packaged?[]:['.'])], env:{...process.env, HEARCLEAR_FIXTURE_ORIGIN:'', HEARCLEAR_TEST_MEDIA_ORIGIN:'http://127.0.0.1:'+server.address().port} })
  const shell = await app.firstWindow()
  shell.setDefaultTimeout(16000)
  const button = name => shell.getByRole('button',{ name, exact:true })
  const field = shell.getByLabel('地址栏',{exact:true})
  const guest = script => app.evaluate(({BrowserWindow},code) => BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.executeJavaScript(`(async (v)=>{${code}})(document.querySelector('video'))`,true),script)
  for (const mode of ['direct','audio','hls','dash','wrong','diverged','denied']) {
    requests.length = 0
    await field.fill(`http://127.0.0.1:${server.address().port}/${mode}`)
    await field.press('Enter')
    await shell.locator('.media.found').waitFor()
    await button('翻译字幕').click()
    await button('识别当前声音').waitFor()
    if (packaged || mode === 'denied') {
      assert.equal(await shell.locator('.inline').count(),0)
      assert.equal(await button('用内置播放器预译').count(),0)
      console.log(packaged ? 'PASS packaged loopback origin has no prefetch offer' : 'PASS denied source has no prefetch offer')
      break
    }
    assert.equal(requests.some(name => /\.(ts|m4s)$/.test(name)),false)
    if (mode !== 'direct') await guest('await v.play()')
    await button(mode === 'direct' ? '原页预译' : '核对音轨并预译').click()
    if (mode === 'wrong' || mode === 'diverged') {
      await shell.locator('.media').filter({hasText:'预读未通过'}).waitFor()
      assert.equal(await guest('return v.paused'),false)
      if (mode === 'diverged') assert.ok(await guest('return v.currentTime') > 6)
      await button('识别当前声音').waitFor()
      console.log('PASS unrelated same-duration audio rejected, no automatic live capture')
      continue
    }
    await shell.locator('.media').filter({hasText:/已预译|预读未通过/}).waitFor()
    console.log(mode, await shell.locator('.media').innerText(), requests.slice(-8))
    assert.match(await shell.locator('.media').innerText(),/已预译/)
    const result = await guest(`
      const track = Array.from(v.textTracks).find(t=>t.mode==='showing')
      const first = performance.now()
      while(performance.now()-first < 16000) {
        const hit = Array.from(track.cues).find(c=>c.text.includes('access token') && /\\p{Script=Han}/u.test(c.text))
        if(hit){
          const readyAt = v.currentTime
          v.pause(); v.currentTime=11
          await new Promise(r=>v.addEventListener('seeked',r,{once:true}))
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
          return {readyAt, start:hit.startTime, visible:track.activeCues[0]?.text, players:document.querySelectorAll('video').length}
        }
        await new Promise(r=>requestAnimationFrame(r))
      }`)
    assert.equal(result?.players,1)
    assert.ok(result.readyAt < result.start)
    assert.match(result.visible,/access token.*\p{Script=Han}/su)
    console.log('PASS original player',mode,result)
    await guest(`v.src='b.mp4'; v.load()`)
    await button('识别当前声音').waitFor()
    assert.equal(await guest(`return Array.from(v.textTracks).some(t=>t.cues?.length)`),false)
  }
  await button('停止翻译').click()
  await guest(`document.body.className='plyr'; v.currentTime=2;
    const container=document.createElement('div');container.className='plyr__captions';
    const line=document.createElement('span');line.className='plyr__caption';line.textContent='Welcome to this English class.';
    container.append(line); document.body.append(container)`)
  await shell.locator('.media').filter({hasText:'0:02'}).waitFor()
  await button('翻译字幕').click()
  await shell.locator('.translation span').filter({hasText:'逐句翻译'}).waitFor()
  const active = await guest(`const start=performance.now();while(performance.now()-start<5000){const text=v.textTracks[0]?.activeCues?.[0]?.text;if(text)return text;await new Promise(r=>requestAnimationFrame(r))}`)
  assert.match(active,/\p{Script=Han}/u)
  await guest(`document.querySelector('.plyr__caption').remove(); v.currentTime=20`)
  await shell.locator('.media').filter({hasText:'0:20'}).waitFor()
  assert.equal(await guest('return v.textTracks[0]?.activeCues?.length ?? 0'),0)
  console.log('PASS: visible custom player caption translation and seek reset')
  await field.fill(`http://127.0.0.1:${server.address().port}/embedded`)
  await field.press('Enter')
  await shell.locator('.media').filter({hasText:'1 条字幕轨'}).waitFor()
  await guest('const inner = document.querySelector("iframe").contentDocument.querySelector("video"); inner.currentTime = 6')
  await shell.locator('.media').filter({hasText:'0:06'}).waitFor()
  for (let i=0; i<2; i++) {
    await button('翻译字幕').click()
    await shell.locator('.translation span').filter({hasText:'双语'}).waitFor()
    const rows = await guest('return Array.from(document.querySelector("iframe").contentDocument.querySelector("video").textTracks).filter(t=>t.mode==="showing").map(t=>t.activeCues[0]?.text)')
    assert.equal(rows.length,1)
    assert.match(rows[0],/Amazon S3.*\p{Script=Han}/su)
    await button('停止翻译').click()
  }
  console.log('PASS: embedded video, restrictive media CSP, restart without duplicate tracks')
  await button('翻译字幕').waitFor()
  await guest(`const v2 = document.querySelector('iframe').contentDocument.querySelector('video')
    const zh = v2.addTextTrack('subtitles','中文','zh-Hans')
    zh.mode='hidden'; zh.addCue(new VTTCue(5.6,8.666,'网页自带中文字幕轨'))`)
  await button('翻译字幕').click()
  await shell.locator('.translation span').filter({hasText:'双语'}).waitFor()
  const pair = await guest(`return Array.from(document.querySelector('iframe').contentDocument.querySelector('video').textTracks).find(t=>t.mode==='showing').activeCues[0]?.text`)
  assert.match(pair,/Amazon S3.*网页自带中文字幕轨/s)
  console.log('PASS: existing aligned Chinese and English tracks shown together')
} finally {
  await app?.close()
  server.close(); server.closeAllConnections()
  await rm(dir,{recursive:true,force:true,maxRetries:3})
}
