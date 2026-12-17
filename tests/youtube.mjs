// Local player and CC responses only. No account or live YouTube requests.
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const profile = await mkdtemp(join(tmpdir(),'hc-cc-'))
const packaged = process.env.HEARCLEAR_EXE
let app
try {
  app = await electron.launch({executablePath:packaged || executablePath,args:[`--user-data-dir=${profile}`,...(packaged ? [] : ['.'])]})
  const shell = await app.firstWindow()
  shell.setDefaultTimeout(18000)
  const asset = await readFile(join(process.env.HEARCLEAR_FIXTURES,'assets','a.mp4'))
  await app.evaluate(({session},data)=>{
    session.fromPartition('persist:hearclear-web').protocol.handle('https',request=>{
      const url = new URL(request.url)
      if (url.pathname === '/clip') return new Response(Buffer.from(data,'base64'),{headers:{'content-type':'video/mp4'}})
      if (url.pathname === '/api/timedtext') {
        const events = [{tStartMs:1000,dDurationMs:5000,segs:[{utf8:'Welcome to '},{utf8:'the course.'}]},
          {tStartMs:3500,dDurationMs:150,segs:[{utf8:'\n'}]},
          {tStartMs:4000,dDurationMs:2000,segs:[{utf8:'Please check your access token.'}]}]
        return Response.json({events})
      }
      if (url.pathname !== '/watch') return new Response('',{status:404})
      return new Response(`<div class="html5-video-player"><video width="720"></video>
        <button class="ytp-subtitles-button" aria-pressed="false">CC</button><div class="ytp-caption-window-container"></div></div>
        <script>const v=document.querySelector('video'),cc=document.querySelector('button');
        fetch('/clip').then(r=>r.blob()).then(b=>v.src=URL.createObjectURL(b));
        window.loads=0;cc.onclick=async()=>{const was=cc.getAttribute('aria-pressed')==='true';cc.setAttribute('aria-pressed',String(!was));
        if(!was){window.loads++;await fetch('/api/timedtext?v=abcdefghijk&lang=en&fmt=json3').then(r=>r.json())}}</script>`,{headers:{'content-type':'text/html'}})
    })
  },asset.toString('base64'))
  const guest = script => app.evaluate(({BrowserWindow},code)=>BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.executeJavaScript(code,true),script)
  await shell.getByRole('button', { name:'网页浏览', exact:true }).click()
  const field = shell.getByLabel('地址栏',{exact:true})
  const button = name => shell.getByRole('button',{name,exact:true})
  await field.fill('https://www.youtube.com/watch?v=abcdefghijk')
  await field.press('Enter')
  await shell.locator('.media.found').waitFor()
  await guest(`v.readyState ? true : new Promise(resolve=>v.onloadedmetadata=()=>resolve(true))`)
  assert.equal(await guest('window.loads'),0)
  await button('翻译字幕').click()
  await button('字幕记录').click()
  try { await shell.locator('.progress.ready').filter({hasText:'字幕已预译 2 句'}).waitFor() }
  finally { console.log(await shell.locator('.progress').allTextContents(),await guest(`[window.loads,v.currentTime,v.paused,v.textTracks.length]`)) }
  assert.equal(await guest('window.loads'),1)
  assert.equal(await guest('v.paused&&v.currentTime===0'),true)
  await guest(`v.currentTime=4.5;void 0`)
  const result = await guest(`(async()=>{const end=performance.now()+6000;while(performance.now()<end){
    const c=v.textTracks[0]?.activeCues?.[0];if(c?.text.includes('access token')&&/\\p{Script=Han}/u.test(c.text)&&document.querySelector('.ytp-caption-window-container').style.opacity==='0')return true;
    await new Promise(r=>requestAnimationFrame(r))}return false})()`)
  assert.ok(result)
  if (process.env.HEARCLEAR_CC_EVIDENCE) {
    await shell.waitForTimeout(600)
    console.log(await guest(`Array.from(document.documentElement.children).map(el=>[el.tagName,el.offsetWidth,el.offsetHeight,el.style.zIndex])`))
    const png = await app.evaluate(async ({BrowserWindow}) => {
      const wc = BrowserWindow.getAllWindows()[0].contentView.children[0].webContents
      return (await wc.capturePage({x:8,y:8,width:720,height:405})).toPNG().toString('base64')
    })
    await writeFile(process.env.HEARCLEAR_CC_EVIDENCE,Buffer.from(png,'base64'),{flag:'wx'})
  }
  await button('停止翻译').click()
  await shell.waitForTimeout(200)
  assert.equal(await guest(`cc.getAttribute('aria-pressed')`),'false')
  assert.equal(await guest(`document.querySelector('.ytp-caption-window-container').style.opacity`),'')
  assert.equal(await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.debugger.isAttached()),false)
  console.log('PASS paused CC timeline, seek, bilingual cue and CC restoration')
  await guest(`cc.setAttribute('aria-pressed','true');v.currentTime=0;
    const watch=document.createElement('ytd-watch-flexy');watch.setAttribute('video-id','abcdefghijk');
    document.body.append(watch);watch.append(document.querySelector('.html5-video-player'));void 0`)
  await shell.waitForTimeout(300)
  await button('翻译字幕').click()
  await guest(`const panel=document.createElement('div');panel.setAttribute('target-id','engagement-panel-searchable-transcript');watch.append(panel);
    panel.innerHTML='<ytd-transcript-segment-renderer><span class="segment-timestamp">0:02</span><span class="segment-text">The train is arriving.</span></ytd-transcript-segment-renderer><ytd-transcript-segment-renderer><span class="segment-timestamp">0:09</span><span class="segment-text">Thank you for listening.</span></ytd-transcript-segment-renderer>';void 0`)
  await shell.locator('.progress.ready').filter({hasText:'字幕已预译 2 句'}).waitFor()
  assert.equal(await guest('window.loads'),1)
  assert.ok(await guest(`Array.from(v.textTracks).some(t=>Array.from(t.cues??[]).some(c=>c.startTime===9&&c.text.includes('listening')&&/\\p{Script=Han}/u.test(c.text)))`))
  await guest(`history.pushState({},'', '/watch?v=newvideo123');watch.setAttribute('video-id','newvideo123');v.currentTime=3;void 0`)
  await shell.waitForTimeout(450)
  assert.equal(await guest(`Array.from(v.textTracks).some(t=>t.cues?.length)`),false)
  await button('停止翻译').click()
  assert.equal(await guest(`cc.getAttribute('aria-pressed')`),'true')
  console.log('PASS already-enabled CC, visible transcript and SPA video switch')
} finally {
  await app?.close()
  await rm(profile,{recursive:true,force:true,maxRetries:3})
}
