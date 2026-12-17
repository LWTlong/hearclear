// Opt-in public demo. Run separately from offline tests, with a fresh profile and local models.
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const profile = await mkdtemp(join(tmpdir(),'hc-public-media-'))
const packaged = process.env.HEARCLEAR_EXE
let app
try {
  app = await electron.launch({executablePath:packaged || executablePath,args:[`--user-data-dir=${profile}`,...(packaged ? [] : ['.'])]})
  const shell = await app.firstWindow()
  shell.setDefaultTimeout(32000)
  const button = name => shell.getByRole('button',{name,exact:true})
  await shell.getByRole('button', { name:'网页浏览', exact:true }).click()
  const field = shell.getByLabel('地址栏',{exact:true})
  const guest = code => app.evaluate(({BrowserWindow},code)=>{
    const wc=BrowserWindow.getAllWindows()[0].contentView.children.find(v=>v.getVisible()).webContents
    wc.setAudioMuted(true)
    return wc.executeJavaScript(`(async (v)=>{${code}})(document.querySelector('video'))`,true)
  },code)
  await field.fill('https://www.w3.org/2010/05/video/mediaevents.html')
  await field.press('Enter')
  await shell.locator('.media.found').waitFor()
  await guest(`v.scrollIntoView({block:'center'});v.play().catch(()=>{})`)
  await button('翻译字幕').click()
  await button('原页预译').waitFor()
  const before = await guest(`v.pause();return {time:v.currentTime,tracks:v.textTracks.length,duration:v.duration}`)
  assert.equal(before.tracks,0)
  await button('字幕记录').click()
  await button('原页预译').click()
  await shell.locator('.media').filter({hasText:/预读未通过|已预译/}).waitFor()
  const buffered = await button('重新缓冲并预译').count()
  if (buffered) await button('重新缓冲并预译').click()
  const result = await guest(`const start=performance.now();while(performance.now()-start<60000){
    const t=Array.from(v.textTracks).find(t=>t.mode==='showing');
    const cue=Array.from(t?.cues??[]).find(c=>c.startTime>v.currentTime&&/\\p{Script=Han}/u.test(c.text));
    if(cue){const readyAt=v.currentTime,paused=v.paused;v.currentTime=(cue.startTime+cue.endTime)/2;
      await new Promise(r=>setTimeout(r,1000));return {readyAt,paused,start:cue.startTime,active:Array.from(t.activeCues??[]).some(c=>c.text===cue.text)}}
    await new Promise(r=>setTimeout(r,150))}return {state:v.readyState,time:v.currentTime,buffered:v.buffered.length&&v.buffered.end(0)}`)
  console.log({before,buffered,result},await shell.locator('.media').innerText(),await shell.locator('.check').allTextContents())
  assert.ok(result.paused && Math.abs(result.readyAt-before.time)<0.1 && result.start>result.readyAt && result.active)
} finally {
  await app?.close()
  await rm(profile,{recursive:true,force:true,maxRetries:3})
}
