// Opt in with node tests/youtube-live.mjs [--long] [--double] [--late] [--cc-off] [video IDs].
// The site supplies all reference text. No request interception, subtitle injection or second player.
import { setTimeout as delay } from 'node:timers/promises'
import { launch } from './youtube-browser.mjs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const args = process.argv.slice(2)
const ids = args.filter(a => !a.startsWith('--'))
const long = args.includes('--long')
const anchor = args.includes('--late') ? 310 : 10
const speed = args.includes('--double') ? 2 : 1
const seconds = speed === 2 ? 120 : 600
const b = await launch()
const {run, button, shell} = b
const info = () => shell.evaluate(() => window.ccInfo)
await shell.evaluate(() => window.browser.subscribe(state => {
  window.localOnly = !state.remoteHost
  window.activeId = state.active
  window.ccInfo = state.tabs.find(t => t.id === state.active)?.captions
}))
const read = `const track=Array.from(v.textTracks).find(t=>t.label==='HearClear · 双语');
  const visible=()=>Array.from((document.fullscreenElement??document.documentElement).children).some(el=>el.style.zIndex==='2147483647'&&el.getBoundingClientRect().height>0);
  const mapped=c=>({start:c.startTime,end:c.endTime,value:c.getCueAsHTML().textContent,zh:!!c.getCueAsHTML().querySelector('b')});`
// Independent reference in site order, before any HearClear parsing or time normalization.
const siteRows = String.raw`
  const root=s?.closest('ytd-engagement-panel-section-list-renderer')??document;
  const reference=[];
  for(const section of root.querySelectorAll('yt-item-section-renderer')){
    for(const entry of section.data?.contents??[]){
      const item=entry.macroMarkersPanelItemViewModel;
      const jump=item?.onTap?.innertubeCommand?.watchEndpoint;
      const text=item?.item?.timelineItemViewModel?.contentItems?.find(c=>c.transcriptSegmentViewModel)?.transcriptSegmentViewModel?.simpleText;
      const start=Number(jump?.startTimeSeconds);
      if(text&&jump?.videoId===r.videoDetails.videoId&&Number.isFinite(start))reference.push({text,start,precise:true});
    }
  }
  const elements=root.querySelectorAll('transcript-segment-view-model,ytd-transcript-segment-renderer');
  const site=reference.length===elements.length?reference:Array.from(elements,el=>{
    const stamp=el.querySelector('.ytwTranscriptSegmentViewModelTimestamp,.segment-timestamp')?.textContent?.trim();
    const text=el.querySelector('.ytAttributedStringHost,.segment-text')?.textContent?.trim();
    const ms=Number(el.data?.startMs);
    return {text,start:Number.isFinite(ms)?ms/1000:stamp?.split(':').reduce((a,t)=>a*60+Number(t),0),precise:Number.isFinite(ms)}
  });`
function playbackState() {
  return run(`return {time:v?.currentTime,paused:v?.paused,seeking:v?.seeking,ready:v?.readyState,network:v?.networkState,
    mediaError:v?.error?.code,player:p?.getPlayerState?.(),status:r?.playabilityStatus?.status,ad:p?.classList.contains('ad-showing'),
    sameVideo:v===window.hcVideo,sameSource:v?.currentSrc===window.hcSource,buffered:v?.buffered.length?v.buffered.end(v.buffered.length-1):null,
    events:window.hcEvents,mode:Array.from(v?.textTracks??[]).find(t=>t.label==='HearClear · 双语')?.mode}`)
}
async function capture() {
  const png=await b.app.evaluate(async ({BrowserWindow})=>{
    const wc=BrowserWindow.getAllWindows()[0].contentView.children.find(v=>v.getVisible()).webContents
    const rect=await wc.executeJavaScript(`(()=>{if(location.origin!=='https://www.youtube.com'||window.ytcfg?.get?.('LOGGED_IN')!==false)return;
      const r=document.querySelector('#movie_player video.html5-main-video')?.getBoundingClientRect();
      if(r?.width>0&&r.left>=0&&r.top>=0&&r.right<=innerWidth&&r.bottom<=innerHeight)return {x:Math.ceil(r.x),y:Math.ceil(r.y+r.height*.53),width:Math.floor(r.width)-1,height:Math.floor(r.height*.44)}})()`)
    if (rect) return (await wc.capturePage(rect)).toPNG().toString('base64')
  })
  if (!png) return
  const file=join(tmpdir(),`hc-cc-${Date.now()}.png`)
  await writeFile(file,Buffer.from(png,'base64'),{flag:'wx'})
  console.log(file)
}
const clean = value => value.replace(/\s/g,'').normalize('NFKC')
async function seek(row) {
  const start = performance.now()
  const target = row.start + (row.end ? Math.min(.25,(row.end-row.start)/2) : .25)
  await run(`p.seekTo(${target},true);return true`)
  for (let i=0;i<200;i++) {
    await delay(50)
    const active = await run(`if(!v || v.error || r?.playabilityStatus?.status!=='OK' || p.matches('.ad-showing,.ad-interrupting'))return null;
      ${read}if(v.paused&&!v.seeking&&v.readyState>=2&&Math.abs(v.currentTime-${target})<.2&&visible())return Array.from(track?.activeCues??[]).map(mapped)`)
    if (active===null) break
    const hits=active?.filter(c=>c.zh && Math.abs(c.start-row.start)<.001 && (row.value ? c.value===row.value : clean(c.value.split('\n')[0])===clean(row.text)))
    if (hits?.length===1) return Math.round(performance.now()-start)
  }
  console.log('seek failure', await playbackState())
  return null
}
async function checkModes() {
  const mode = async (kind) => {
    await delay(800)
    const result = await run(`${read}return {paused:v.paused,position:v.currentTime,theater:!!document.querySelector('ytd-watch-flexy[theater]'),full:!!document.fullscreenElement,visible:visible(),active: Array.from(track?.activeCues??[]).filter(c=>mapped(c).zh).length}`)
    console.log(kind,result)
    if (!result.visible || !result.active || !result.paused || (kind==='theater'&&!result.theater) || (kind==='full'&&!result.full) || (kind==='exit'&&result.full)) throw Error('MODE_DISPLAY_MISSING')
  }
  await mode('normal')
  await run(`p.querySelector('.ytp-size-button')?.click();return true`)
  await mode('theater')
  await run(`p.querySelector('.ytp-fullscreen-button')?.click();return true`)
  await mode('full')
  await run(`return document.exitFullscreen()`)
  await mode('exit')
  const previous = await shell.evaluate(() => window.activeId)
  await shell.evaluate(()=>window.browser.send({action:'new'}))
  await delay(500)
  await shell.evaluate(id=>window.browser.send({action:'select',id}),previous)
  await mode('tab')
  await run(`v.playbackRate=2;return v.play()`)
  await delay(550)
  const resumed=await run(`const ok=!v.paused&&v.playbackRate===2;v.pause();v.playbackRate=1;return ok`)
  if (!resumed) throw Error('RESUME_FAILED')
}
async function checkSeeks(first) {
  const targets = await run(`${siteRows}
    const timed=site.filter(row=>row.precise&&row.text&&row.start<v.duration-.5);
    return [timed.find(row=>row.start>=v.duration*.55),timed.find(row=>row.start>=v.duration*.7),timed.at(-1)]`)
  if (!targets?.every(Boolean)) throw Error('SEEK_REFERENCE_UNCONFIRMED')
  for (const row of [targets[0],first,targets[1],targets[2],first]) {
    const elapsed=await seek(row)
    console.log({seek:row.start,replay:row===first,elapsed})
    if (elapsed==null) throw Error('SEEK_TIMEOUT')
  }
  await run(`for(const t of [300,500,150,${first.start+.25}])p.seekTo(t,true);return true`)
  await delay(1600)
  const active = await run(`${read}if (r?.playabilityStatus?.status==='OK' && !p.matches('.ad-showing,.ad-interrupting') &&
    v.paused && !v.seeking && v.readyState>=2 && Math.abs(v.currentTime-${first.start+.25})<.2 && visible())return Array.from(track?.activeCues??[]).map(mapped)`)
  if (active?.filter(c=>c.start===first.start && c.zh && c.value===first.value).length!==1) throw Error('RAPID_SEEK_MISMATCH')
}
async function measure() {
  const ref = await run(`if(!s) document.querySelector('ytd-video-description-transcript-section-renderer button,transcript-section-view-model button')?.click();return !!s`)
  if (!ref) await delay(3500)
  const count = await run(`${read}${siteRows}
    const rows=site.filter(r=>r.text&&r.start>=${anchor}&&r.start<${anchor+seconds*speed});
    if (!rows.length||!track||!site.some(r=>r.start>=${anchor+seconds*speed})||!site.some(r=>r.start<=${anchor}))return 0;
    const clean=x=>x.replace(/\\s/g,'').normalize('NFKC');
    const q=v.getVideoPlaybackQuality();let current=0,frames=0,covered=0,stalls=0,reset=false;
    v.addEventListener('emptied',()=>{reset=true},{once:true});
    v.addEventListener('waiting',()=>{if(!v.seeking)stalls++});
    const tick=()=>{const now=v.currentTime;
      const all=Array.from(track.cues||[]);
      while(current<rows.length && rows[current].start<now-2) current++;
      for(let k=current;k<rows.length && rows[k].start<now+3;k++){
        const r=rows[k]; const matches=all.filter(c=>Math.abs(c.startTime-r.start)<(r.precise?.001:1) && clean(mapped(c).value.split('\\n')[0])===clean(r.text)&&mapped(c).zh);
        if(matches.length>1)r.duplicate=true;
        if(matches.length&&now<=r.start)r.ready=true;
        if(!v.seeking&&v.readyState>=2&&matches.some(c=>Array.from(track.activeCues??[]).includes(c))&&visible())r.draw??=now;
      }
      if(!reset&&now<${anchor+seconds*speed}&&!v.ended)requestAnimationFrame(tick)
    };
    window.hcTest={sample(a){frames++;if(a>=30)covered++},result(){
      const after=v.getVideoPlaybackQuality();
      const dropped=after.droppedVideoFrames-q.droppedVideoFrames,decoded=after.totalVideoFrames-q.totalVideoFrames;
      reset ||= decoded<0||dropped<0;
      return {position:v.currentTime,total:rows.length,ready:rows.filter(r=>r.ready).length,shown:rows.filter(r=>r.draw!=null).length,
        duplicates:rows.filter(r=>r.duplicate).length,errors:rows.filter(r=>r.precise&&r.draw!=null).map(r=>Math.round(1000*Math.abs(r.draw-r.start))),
        dropped:reset?null:dropped,decoded:reset?null:decoded,reset,stalls,frames,covered}
    }};
    v.playbackRate=${speed};v.play();requestAnimationFrame(tick);return rows.length`)
  if (!count) throw Error('NO_INDEPENDENT_TRANSCRIPT')
  const start=Date.now()
  const resources={samples:0,peakElectronMiB:0,peakElectronCpuPercent:0}
  let position=anchor, lastProgress=start, nextSample=start
  while (position<anchor+seconds*speed && Date.now()-start<(seconds+120)*1000) {
    await delay(500)
    const data = await info()
    const next = await run(`if(!window.hcTest||!v||v!==window.hcVideo||v.playbackRate!==${speed}||p.matches('.ad-showing,.ad-interrupting')||r?.playabilityStatus?.status!=='OK')return -1;window.hcTest.sample(${Number(data?.ahead)||0});return v.currentTime`)
    if (next==null || next<position-.2) { console.log('interrupted',await playbackState()); break }
    if (Date.now()>=nextSample) {
      const sample=await b.app.evaluate(({app})=>{
        const processes=app.getAppMetrics()
        return {memory:Math.round(processes.reduce((sum,p)=>sum+p.memory.workingSetSize,0)/1024),
          cpu:processes.reduce((sum,p)=>sum+p.cpu.percentCPUUsage,0)}
      })
      resources.samples++
      resources.peakElectronMiB=Math.max(resources.peakElectronMiB,sample.memory)
      resources.peakElectronCpuPercent=Math.max(resources.peakElectronCpuPercent,sample.cpu)
      nextSample+=5000
    }
    if (next>position) lastProgress=Date.now()
    position=next
    if (Date.now()-lastProgress>30000) {
      console.log('stopped',await run(`return {time:v.currentTime,paused:v.paused,ready:v.readyState,code:r?.playabilityStatus?.status,mediaError:v.error?.code}`))
      break
    }
  }
  const result = await run('v?.pause();return window.hcTest?.result()')
  if (!result) throw Error('PLAYBACK_INTERRUPTED')
  const {errors,...metrics}=result
  errors.sort((a,b)=>a-b)
  const p95=errors.length>=20 ? errors[Math.ceil(.95*errors.length)-1] : undefined
  console.log({speed,elapsed:Date.now()-start,...metrics,resources,precise:errors.length,p95,errorsMs:p95==null ? errors : undefined})
  if (metrics.reset || position<anchor+seconds*speed || metrics.ready/count<(speed===1?.99:.97) || metrics.shown<count || metrics.duplicates) throw Error('PLAYBACK_TARGET_MISSED')
  if (p95==null) throw Error('SYNC_SAMPLE_INSUFFICIENT')
  if (p95>150) throw Error('SYNC_TARGET_MISSED')
}
async function check(id) {
  const state = await b.open(id,args.includes('--late') ? anchor : 0)
  console.log(id,state)
  if (state.status === 'LOGIN_REQUIRED' && args.includes('--verify')) {
    console.log('WAITING_FOR_SITE_VERIFICATION')
    while (!shell.isClosed()) {
      await delay(5000)
      if (await run(`return r?.videoDetails?.videoId==='${id}' && r?.playabilityStatus?.status==='OK' && v?.readyState>=2 && !p.classList.contains('ad-showing')`).catch(()=>false)) {
        state.login=await run(`return window.ytcfg?.get?.('LOGGED_IN')===true`)
        state.status='OK'
        break
      }
    }
  }
  if (state.status !== 'OK') throw Error('VIDEO_BLOCKED')
  await run(`window.hcVideo=v;window.hcSource=v.currentSrc;window.hcEvents=[];
    for(const name of ['play','emptied','waiting','error','seeked','seeking'])v.addEventListener(name,()=>{
      window.hcEvents.push([name,v.currentTime,v.readyState]);if(window.hcEvents.length>12)window.hcEvents.shift()
    });v.pause();v.currentTime=${anchor};return true`)
  await delay(1500)
  if (args.includes('--cc-off')) {
    await run(`p.querySelector('.ytp-subtitles-button[aria-pressed="true"]')?.click();return true`)
    await delay(500)
  }
  const initial=await run(`window.hcPlayCount=0;v.addEventListener('play',()=>window.hcPlayCount++);return [v.currentTime,v.paused,p.querySelector('.ytp-subtitles-button')?.ariaPressed]`)
  if (!initial?.[1] || Math.abs(initial[0]-anchor)>.1) throw Error('PAUSE_UNCONFIRMED')
  if (args.includes('--cc-off') && initial[2]!=='false') throw Error('CC_OFF_UNCONFIRMED')
  if (!await shell.evaluate(()=>window.localOnly)) throw Error('LOCAL_PROVIDER_REQUIRED')
  const start = performance.now()
  await button('翻译字幕').click()
  const evidence = new Map()
  let firstVisibleMs
  for(let i=0;i<240;i++) {
    await delay(120)
    const snapshot = await run(`if(!v||r?.playabilityStatus?.status!=='OK'||v.error)return null;
      ${read}const rows=Array.from(track?.cues??[]).map(mapped);return {time:v.currentTime,paused:v.paused,play:window.hcPlayCount,
        visible:v.readyState>=2&&!v.seeking&&visible()&&Array.from(track?.activeCues??[]).some(c=>mapped(c).zh),
        rows:[${anchor+20},${anchor+50}].map(t=>rows.find(c=>c.start>=t))}`)
    if (!snapshot || !snapshot.paused || snapshot.play!==0 || Math.abs(snapshot.time-anchor)>.1) {
      console.log('before seek',await playbackState(),await info())
      throw Error(snapshot ? 'PAUSE_LOST' : 'PLAYBACK_INTERRUPTED')
    }
    if (snapshot.visible) firstVisibleMs ??= Math.round(performance.now()-start)
    for (const [k,row] of snapshot.rows.entries()) if (row?.zh && !evidence.has(k)) evidence.set(k,{...row,position:snapshot.time,elapsed:Math.round(performance.now()-start)})
    if (evidence.size===2) break
  }
  const report=await info()
  const reference = await run(`${siteRows}return site.filter(r=>r.text && r.start>=${anchor+19} && r.start<${anchor+76}).slice(0,150)`)
  const matches = [...evidence].map(([k,row])=>{
    const nearest = reference.find(r=>r.start>=anchor+(k===0 ? 20 : 50))
    return !!nearest && Math.abs(nearest.start-row.start)<(nearest.precise ? .001 : 1) && clean(row.value.split('\n')[0])===clean(nearest.text)
  })
  console.log(JSON.stringify({initial,firstVisibleMs,referenceAvailable:!!reference.length,matches,report:report && {...report,tracks:report.tracks.length},evidence:[...evidence.values()].map(row=>({...row,value:row.value.split('\n').map(t=>t.slice(0,75))}))}))
  let restored
  try {
    if (evidence.size!==2 || !report?.firstMs || report.paired || report.provider!=='Hy-MT3') throw Error('LOCAL_PRETRANSLATION_UNCONFIRMED')
    if (long) await measure()
    const order = args.includes('--reverse') ? [1,0] : [0,1]
    for (const key of order) {
      const row=evidence.get(key)
      const elapsed=await seek(row)
      console.log({seek:row.start,elapsed,render:(await info())?.render})
      if (elapsed==null) throw Error('DISPLAY_MISSING')
      if (args.includes('--capture') && !state.login) await capture()
      if (args.includes('--modes') && key===order[0]) await checkModes()
    }
    if (args.includes('--seeks')) await checkSeeks(evidence.get(0))
    if (!matches.every(Boolean)) throw Error('REFERENCE_UNCONFIRMED')
  } finally {
    if (await button('停止翻译').isVisible()) await button('停止翻译').click()
    await delay(500)
    const after=await run(`return {status:r?.playabilityStatus?.status,cc:p?.querySelector('.ytp-subtitles-button')?.ariaPressed,same:v===window.hcVideo,ready:v?.readyState}`)
    restored=!!initial[2] && after?.same && after.ready>0 && after.status==='OK' && after.cc===initial[2]
    console.log('CC after stop',after,{restored})
  }
  if (!restored) throw Error('CC_NOT_RESTORED')
}
try {
  for (const id of ids.length ? ids : long ? ['zOjov-2OZ0E'] : ['03Ovoq4ZzyM','zOjov-2OZ0E','iG9CE55wbtY','aircAruvnKk']) {
    try { await check(id) } catch(error) {
      console.error(id,/^[A-Z_]+$/.test(error.message) ? error.message : 'AUTOMATION_ERROR')
      process.exitCode=1
      if (await button('停止翻译').isVisible()) await button('停止翻译').click()
    }
  }
} finally { await b.close() }
