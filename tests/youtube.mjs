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
        if (url.searchParams.has('rows')) {
          const lines = url.searchParams.get('lang') === 'ja' ? ['最初の行','二番目','三番目'] :
            url.searchParams.get('lang') === 'zh' ? ['站点第一行','站点第二行','站点第三行'] :
            url.searchParams.get('kind') === 'asr' ? ['Auto one','Auto two','Auto three'] : ['First line','Second line','Third line']
          return Response.json({events:lines.slice(0,Number(url.searchParams.get('rows'))).map((utf8,i)=>({tStartMs:i*2500,dDurationMs:2400,segs:[{utf8}]}))})
        }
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
  if (!result) console.log(await shell.locator('.check').allTextContents(),await guest(`[v.currentTime,v.paused,v.seeking,Array.from(v.textTracks,t=>[t.mode,t.cues?.length,t.activeCues?.[0]?.text]),document.querySelector('.ytp-caption-window-container').style.opacity]`))
  assert.ok(result)
  await guest(`const oldCC=document.querySelector('.ytp-caption-window-container');const newCC=document.createElement('div');
    newCC.className=oldCC.className;newCC.style.opacity='.8';oldCC.replaceWith(newCC);void 0`)
  await until(`newCC.style.opacity==='0'&&oldCC.style.opacity===''`)
  await button('切换到原文').click()
  await until(`v.textTracks[0].activeCues?.[0]?.text==='Please check your access token.'`)
  await button('切换到双语').click()
  await until(`v.textTracks[0].activeCues?.[0]?.text.includes('<b>')`)
  assert.equal(await guest('window.loads'),1)
  await guest(`v.currentTime=59;void 0`)
  await shell.getByRole('status').filter({hasText:'当前区间暂无字幕'}).waitFor({timeout:4000})
  assert.equal(await shell.locator('.sentences button[aria-current=true]').count(),0)
  assert.ok(await guest(`v.paused&&!v.textTracks[0]?.activeCues?.length`))
  await shell.locator('.sentences button').filter({hasText:'Welcome'}).click()
  await until(`v.paused&&!v.seeking&&v.textTracks[0]?.activeCues?.[0]?.text.includes('Welcome')`)
  await guest(`for(const t of [59,1,42,4.5])v.currentTime=t;void 0`)
  await until(`v.paused&&!v.seeking&&v.textTracks[0]?.activeCues?.length===1&&v.textTracks[0].activeCues[0].text.includes('access token')&&v.textTracks[0].activeCues[0].text.includes('<b>')`)
  assert.equal(await guest('window.loads'),1)
  console.log('PASS empty interval, panel replay and rapid paused seeks reuse the timeline')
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
  assert.equal(await guest(`document.querySelector('.ytp-caption-window-container').style.opacity`),'0.8')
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
  await guest(`history.pushState({},'', '/watch?v=newvideo123');watch.setAttribute('video-id','newvideo123');panel.firstElementChild.remove();v.currentTime=3;void 0`)
  await shell.waitForTimeout(450)
  assert.equal(await guest(`Array.from(v.textTracks).some(t=>t.cues?.length)`),false)
  await guest(`panel.insertAdjacentHTML('beforeend','<ytd-transcript-segment-renderer><span class="segment-timestamp">0:11</span><span class="segment-text">New film.</span></ytd-transcript-segment-renderer>');void 0`)
  await until(`Array.from(v.textTracks).some(t=>Array.from(t.cues??[]).some(c=>c.text.includes('New film.')&&c.text.includes('<b>')))`)
  assert.ok(await guest(`!Array.from(v.textTracks).some(t=>Array.from(t.cues??[]).some(c=>c.text.includes('listening')))`))
  await button('停止翻译').click()
  assert.equal(await guest(`cc.getAttribute('aria-pressed')`),'true')
  console.log('PASS already-enabled CC, visible transcript and SPA video switch')

  async function until(code) {
    const ok = await guest(`(async()=>{const end=performance.now()+12000;while(performance.now()<end){if(${code})return true;await new Promise(r=>setTimeout(r,60))}return false})()`)
    if (!ok) console.log(await shell.locator('.check').allTextContents())
    assert.ok(ok,code)
  }
  await guest(`panel.remove();const player=watch.querySelector('.html5-video-player');player.id='movie_player';
    const url=v.src; v.pause();v.currentTime=0;
    let choice='en';player.getPlayerResponse=()=>({videoDetails:{videoId:'newvideo123'},captions:{playerCaptionsTracklistRenderer:{captionTracks:[{languageCode:'en'},{languageCode:'ja'}]}}});
    player.getOption=()=>({languageCode:choice});
    const native=v.addTextTrack('captions','English','en');native.mode='hidden';native.addCue(new VTTCue(0,2,'Just one line.'));
    const hc=()=>Array.from(player.querySelector('video').textTracks).find(t=>t.label.includes('HearClear'));
    const contains=(what)=>Array.from(hc()?.cues||[]).some(c=>c.text.includes(what));
    const showRows=(lang,lines)=>fetch('/api/timedtext?v=newvideo123&fmt=json3&lang='+lang+'&rows='+lines).then(r=>r.json());void 0`)
  await button('翻译字幕').click()
  await until(`contains('Just one line.')`)
  await guest(`showRows('en',3)`)
  await until(`contains('Third line')&&!contains('Just one line.')`)
  await guest(`showRows('en',1)`)
  await shell.locator('.check').filter({hasText:'JSON3 · 1 句'}).waitFor({state:'attached'})
  assert.ok(await guest(`contains('Third line')`))
  console.log('PASS a delayed partial response cannot shrink the better time axis')
  await guest(`choice='ja';void 0`)
  await until(`!contains('Third line')`)
  await guest(`showRows('ja',3)`)
  await until(`contains('三番目')&&!contains('Third line')`)
  await guest(`showRows('en',3)`)
  await shell.waitForTimeout(450)
  assert.ok(await guest(`contains('三番目')&&!contains('Third line')`))
  console.log('PASS one native cue upgraded, equal-count track change and late old response')
  const language = shell.getByLabel('视频原声语言')
  await language.selectOption('en')
  await until(`contains('Third line')&&!contains('三番目')`)
  await language.selectOption('ja')
  await until(`contains('三番目')&&!contains('Third line')`)
  await language.selectOption('auto')
  await until(`contains('三番目')&&!contains('Third line')`)
  console.log('PASS original language preference reuses loaded tracks and returns to the selected CC')
  await guest(`player.classList.add('ad-showing');void 0`)
  await until(`!hc()?.cues?.length`)
  await guest(`player.classList.remove('ad-showing');void 0`)
  await shell.waitForTimeout(800)
  await guest(`showRows('ja',3)`)
  await until(`contains('三番目')`)
  await guest(`const next=document.createElement('video');next.width=720;next.src=url;v.replaceWith(next);void 0`)
  await until(`contains('三番目')&&next.paused`)
  console.log('PASS same-ID ad transition and player recreation')
  await button('停止翻译').click()
  await guest(`next.removeAttribute('src');next.load();next.height=405;choice='en';void 0`)
  await shell.waitForTimeout(400)
  await button('翻译字幕').click()
  await shell.waitForTimeout(500)
  await guest(`showRows('en',3)`)
  await shell.waitForTimeout(300)
  assert.ok(await guest(`!Number.isFinite(next.duration)&&!hc()?.cues?.length`))
  await guest(`next.src=url;void 0`)
  await until(`contains('Third line')&&next.paused`)
  console.log('PASS network captions received before metadata')
  await guest(`next.removeAttribute('src');next.load();void 0`)
  await until(`!Number.isFinite(next.duration)&&!hc()?.cues?.length`)
  await shell.getByRole('status').filter({hasText:'等待播放器画面'}).waitFor({timeout:4000})
  await shell.locator('.progress').filter({hasText:'已保留 3 句字幕'}).waitFor({timeout:4000})
  assert.equal(await shell.locator('.sentences button').count(),0)
  await guest(`next.src=url;void 0`)
  await until(`contains('Third line')&&next.paused`)
  console.log('PASS a cleared media element with no site error waits for metadata and recovers')
  await guest(`const manual=player.getPlayerResponse;player.getPlayerResponse=()=>({...manual(),captions:{playerCaptionsTracklistRenderer:{captionTracks:[{languageCode:'en'},{languageCode:'en',kind:'asr'},{languageCode:'zh'}]}}});
    player.getOption=()=>choice==='asr'?{languageCode:'en',kind:'asr'}:{languageCode:choice};choice='asr';void 0`)
  await until(`!contains('Third line')`)
  await guest(`showRows('en&kind=asr',3)`)
  await until(`contains('Auto three')&&!contains('Third line')`)
  await guest(`choice='en';void 0`)
  await until(`contains('Third line')&&!contains('Auto three')`)
  await guest(`choice='zh';void 0`)
  await until(`!contains('Third line')`)
  await guest(`showRows('zh',3)`)
  await until(`contains('Third line')&&contains('站点第三行')`)
  await shell.locator('.check').filter({hasText:'站点中文 · 3 / 3 · 配对 3'}).waitFor({state:'attached'})
  console.log('PASS manual and automatic English switch and pairing with selected site Chinese')
  await button('停止翻译').click()
  await guest(`player.getPlayerResponse=manual;choice='en';void 0`)
  await guest(`const transcript=document.createElement('transcript-view-model');watch.append(transcript);
    const append=(t,line)=>{const el=document.createElement('transcript-segment-view-model');el.innerHTML='<div class="ytwTranscriptSegmentViewModelTimestamp">0:'+t+'</div><span class="ytAttributedStringHost">'+line+'</span>';transcript.append(el)};
    append('02','Beginning.');append('05','Middle.');void 0`)
  await button('翻译字幕').click()
  await until(`contains('Beginning.')`)
  await guest(`append('30','A new sentence.');void 0`)
  await until(`contains('A new sentence.')`)
  console.log('PASS incremental transcript with modern view models')
  await guest(`const response=player.getPlayerResponse; player.getPlayerResponse=()=>({playabilityStatus:{status:'UNPLAYABLE'}});void 0`)
  await until(`!hc()?.cues?.length`)
  await shell.locator('.progress').filter({hasText:'YouTube 当前无法播放'}).waitFor()
  assert.equal(await shell.locator('.sentences button').count(),0)
  await guest(`next.remove();player.getPlayerResponse=()=>({playabilityStatus:{status:'LOGIN_REQUIRED'}});void 0`)
  await shell.locator('.progress').filter({hasText:'YouTube 要求验证身份'}).waitFor()
  await guest(`player.getPlayerResponse=response;player.prepend(next);void 0`)
  await until(`contains('A new sentence.')&&next.paused`)
  await button('停止翻译').click()
  console.log('PASS site interruption, missing media and automatic recovery')
  await guest(`transcript.remove();next.currentTime=0;player.getPlayerResponse=()=>({...response(),captions:{playerCaptionsTracklistRenderer:{captionTracks:[{languageCode:'en'}]}}});
    const section=document.createElement('transcript-section-view-model');const show=document.createElement('button');section.append(show);watch.append(section);
    show.onclick=()=>{watch.append(transcript);[...transcript.children].forEach((node,i)=>{const startMs=[2400,5300,30600][i];node.data={startMs,endMs:startMs+1400}})};void 0`)
  await button('翻译字幕').click()
  await until(`Array.from(hc()?.cues??[]).some(c=>c.startTime===30.6&&c.endTime===32&&c.text.includes('<b>'))`)
  assert.equal(await guest('next.currentTime===0&&next.paused'),true)
  await button('停止翻译').click()
  console.log('PASS automatic transcript discovery and precise site model timestamps')
  await guest(`const group=document.createElement('yt-item-section-renderer');watch.append(group);group.append(transcript);
    const contents=[...transcript.children].map((node,i)=>{
      delete node.data;const line={timestamp:node.firstChild.textContent,simpleText:node.lastChild.textContent};
      const watchEndpoint={videoId:'newvideo123',startTimeSeconds:[2.42,5.2,30.673][i]};
      return {macroMarkersPanelItemViewModel:{item:{timelineItemViewModel:{contentItems:[{transcriptSegmentViewModel:line}]}},onTap:{innertubeCommand:{watchEndpoint}}}}
    });show.remove();let reads=0,metadata;Object.defineProperty(group,'data',{get(){reads++;return metadata}});void 0`)
  await button('翻译字幕').click()
  await until(`reads>0`)
  // Site metadata can be populated without changing a single DOM node.
  await guest(`metadata={contents};void 0`)
  await until(`Array.from(hc()?.cues??[]).some(c=>c.startTime===30.673&&c.text.includes('<b>'))`)
  assert.ok(await guest(`!Array.from(hc()?.cues??[]).some(c=>c.startTime===30)`))
  await shell.locator('.check').filter({hasText:'3 句起点含小数秒'}).waitFor({state:'attached'})
  await button('停止翻译').click()
  await guest(`contents[0].macroMarkersPanelItemViewModel.onTap.innertubeCommand.watchEndpoint.videoId='abcdefghijk';void 0`)
  await button('翻译字幕').click()
  await shell.locator('.check').filter({hasText:'TRACK_UNKNOWN'}).waitFor({state:'attached'})
  assert.ok(await guest('!hc()?.cues?.length'))
  await button('停止翻译').click()
  console.log('PASS transcript seek action timestamps and rejection of a stale video section')

  await guest(`group.remove();let watchId='newvideo123';
    player.getPlayerResponse=()=>({videoDetails:{videoId:watchId},captions:{playerCaptionsTracklistRenderer:{captionTracks:[{languageCode:'en'}]}}});
    const retained=next.addTextTrack('captions','English','en');retained.mode='hidden';
    const prior=new VTTCue(0,2,'Previous video.');retained.addCue(prior);void 0`)
  await button('翻译字幕').click()
  await until(`contains('Previous video.')`)
  await guest(`watchId='another1234';watch.setAttribute('video-id',watchId);history.pushState({},'', '/watch?v='+watchId);void 0`)
  await until(`!contains('Previous video.')`)
  await guest(`retained.addCue(new VTTCue(3,5,'Next video.'));void 0`)
  await until(`contains('Next video.')`)
  assert.ok(await guest(`!contains('Previous video.')`))
  await guest(`next.currentTime=3.5;void 0`)
  await until(`next.paused&&!next.seeking&&hc()?.activeCues?.[0]?.text.includes('Next video.')&&hc().activeCues[0].text.includes('<b>')`)
  await button('停止翻译').click()
  console.log('PASS SPA navigation ignores retained native cues and translates the new video on the same player')
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.loadURL('https://www.youtube.com/watch?v=abcdefghijk'))
  await shell.locator('.media.found').waitFor()
  await until(`location.search.includes('abcdefghijk')&&v.readyState>=2`)
  await button('翻译字幕').click()
  await button('切换到原文').click()
  await app.evaluate(({BrowserWindow})=>{
    const wc=BrowserWindow.getAllWindows()[0].contentView.children[0].webContents
    return new Promise(resolve=>{wc.once('did-finish-load',()=>resolve(true));wc.reload()})
  })
  await shell.locator('.translation span').filter({hasText:'原文'}).waitFor()
  await until(`window.loads===1&&v.textTracks[0]?.cues?.length===2&&Array.from(v.textTracks[0].cues).every(c=>!c.text.includes('<b>'))`)
  await button('切换到双语').click()
  await until(`Array.from(v.textTracks[0]?.cues??[]).some(c=>c.text.includes('<b>'))`)
  await button('停止翻译').click()
  console.log('PASS same-video refresh preserves original-only mode until the user requests translation')
} finally {
  await app?.close()
  await rm(profile,{recursive:true,force:true,maxRetries:3})
}
