// Opt-in public demo. The audio-only case hides the demo's subtitle track for this run.
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const profile = await mkdtemp(join(tmpdir(),'hc-plyr-'))
const packaged = process.env.HEARCLEAR_EXE
const audio = process.argv.includes('--audio')
let app
try {
  app = await electron.launch({executablePath:packaged || executablePath,args:[`--user-data-dir=${profile}`,...(packaged ? [] : ['.'])]})
  const shell = await app.firstWindow()
  shell.setDefaultTimeout(65000)
  const button = name => shell.getByRole('button',{name,exact:true})
  await shell.getByRole('button', { name:'网页浏览', exact:true }).click()
  const field = shell.getByLabel('地址栏',{exact:true})
  const guest = code => app.evaluate(({BrowserWindow},code)=>{
    const wc=BrowserWindow.getAllWindows()[0].contentView.children.find(v=>v.getVisible()).webContents
    wc.setAudioMuted(true)
    return wc.executeJavaScript(`(async (v)=>{${code}})(document.querySelector('video'))`,true)
  },code)
  await field.fill('https://plyr.io/')
  await field.press('Enter')
  await shell.locator('.media.found').waitFor()
  const before = await guest(`const deadline=performance.now()+60000
    while(!v?.currentSrc && performance.now()<deadline){await new Promise(r=>setTimeout(r,100));v=document.querySelector('video')}
    if(!v?.currentSrc)throw Error('Demo did not attach a video source')
    v.scrollIntoView({block:'center'});await v.play().catch(e=>{throw Error(e.name)});v.pause();
    if(${audio}) for(const t of v.querySelectorAll('track[kind="subtitles"]')) t.remove()
    return {at:v.currentTime,tracks:Array.from(v.textTracks,t=>[t.kind,t.mode,t.cues?.length])}`)
  console.log({before})
  await button('翻译字幕').click()
  await button('字幕记录').click()
  if(audio) {
    const useCache = button('核对缓存并预译')
    await useCache.waitFor({timeout:15000})
    await guest('await v.play()')
    await useCache.click()
  }
  try {
    await shell.locator('.progress.ready').filter({hasText:audio?/后续已译 [1-9]/:/字幕已预译/}).waitFor({timeout:32000})
  } finally {
    console.log(await shell.locator('.media').innerText(),await shell.locator('.progress').allTextContents(),await shell.locator('.check').allTextContents(),await guest('return Array.from(v.textTracks,t=>[t.kind,t.mode,t.cues?.length,t.cues?.[0]?.startTime])'))
  }
  const result = await guest(`v.pause();const at=v.currentTime;
    const track=Array.from(v.textTracks).find(t=>t.label.startsWith('HearClear'))
    const cue=Array.from(track?.cues??[]).find(c=>c.startTime>at && /\\p{Script=Han}/u.test(c.text))
    if(!cue) return {at}
    const start=cue.startTime;v.currentTime=(start+cue.endTime)/2
    const until=performance.now()+12000
    while(performance.now()<until){
      await new Promise(r=>requestAnimationFrame(r))
      const layer=Array.from(document.documentElement.children).find(el=>el.shadowRoot===null&&el.style.zIndex==='2147483647')
      const r=layer?.getBoundingClientRect(), b=v.getBoundingClientRect()
      if(!v.seeking && r?.height>0 && r.top>b.top && r.bottom<b.bottom && Array.from(track.activeCues??[]).some(c=>c.text===cue.text))return {start,at,visible:true}
    }return {start,at,visible:false}`)
  console.log(result)
  assert.ok(result.visible && result.start>result.at)
  await button('停止翻译').click()
  if(!audio) assert.equal(await guest(`return Array.from(v.textTracks).find(t=>t.kind==='subtitles')?.mode`),'disabled')
} finally {
  await app?.close()
  await rm(profile,{recursive:true,force:true,maxRetries:3})
}
