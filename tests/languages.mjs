import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

// Evaluation inputs stay outside the repository. The application receives only the MP4.
const root = resolve(process.env.HEARCLEAR_LANGUAGE_SAMPLES)
const rate = Number(process.env.HEARCLEAR_RATE ?? 1)
const model = process.env.HEARCLEAR_TEST_MODEL ?? 'small'
assert.ok([1,2].includes(rate) && ['small','turbo'].includes(model))
const profile = await mkdtemp(join(tmpdir(), 'hc-languages-'))
const packaged = process.env.HEARCLEAR_EXE
const app = await electron.launch({ executablePath: packaged || executablePath, args: [`--user-data-dir=${profile}`, ...(packaged ? [] : ['.'])] })
try {
  const page = await app.firstWindow()
  page.setDefaultTimeout(20000)
  const button = name => page.getByRole('button', {name, exact:true})
  const guest = script => app.evaluate(({ BrowserWindow }, code) => BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.getVisible()).webContents.executeJavaScript(`(async v=>{${code}})(document.querySelector('video'))`,true),script)
  await button('翻译设置').click()
  await page.getByLabel('本地语音识别').selectOption(model)
  await button('保存设置').click()
  await page.getByText(/已保存/).waitFor()
  await mkdir('artifacts/bench', {recursive:true})
  for (const lang of ['ja_jp','ko_kr','en_us']) {
    await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]})},join(root,lang,'sample.mp4'))
    await button('打开本地视频').click()
    await page.locator('.media.found').waitFor()
    await page.getByLabel('视频原声语言').selectOption(lang.slice(0,2))
    await guest(`v.muted=true; v.playbackRate=${rate}`)
    const click = performance.now()
    await button('翻译字幕').click()
    await page.locator('.translation span').filter({hasText:/双语|静音段/}).waitFor({timeout:50000})
    const firstMs = Math.round(performance.now()-click)
    const data = await guest(`
      const seen=new Set(), rows=[], track=Array.from(v.textTracks).find(t=>t.mode==='showing')
      await v.play()
      const start=performance.now()
      while(!v.ended && performance.now()-start < v.duration*1000/v.playbackRate+15000){
        for(const c of track.cues){
          if(!seen.has(c)) { seen.add(c);rows.push({start:c.startTime,end:c.endTime,text:c.text,ready:v.currentTime}) }
        }
        for(const c of track.activeCues){
          const row=rows.find(r=>r.start===c.startTime && r.text===c.text)
          if(row&&!row.visible)row.visible=v.currentTime
        }
        await new Promise(r=>requestAnimationFrame(r))
      }
      return {rows,duration:v.duration,position:v.currentTime,dropped:v.getVideoPlaybackQuality().droppedVideoFrames}
    `)
    const reference = JSON.parse(await readFile(join(root,lang,'reference.json'),'utf8'))
    const comparisons = reference.lines.map(l => {
      const rows = data.rows.filter(s => (s.start+s.end)/2>=l.start && (s.start+s.end)/2<l.end)
      return { ref:l.ref, recognized:rows.map(s=>s.text.split('\n')[0]).join(' '), translated:rows.map(s=>s.text.split('\n')[1]?.replace(/<\/?b>/g,'')).join(' ') }
    })
    const summary = {lang,model,rate,firstMs,position:data.position,dropped:data.dropped,reference:comparisons.length,withOutput:comparisons.filter(s=>s.translated.trim()).length,
      generated:data.rows.length, visible:data.rows.filter(s=>s.visible).length, late:data.rows.filter(s=>s.ready>=s.start).length}
    const out=`artifacts/bench/${model}-${lang}-${rate}-${Date.now()}.json`
    await writeFile(out, JSON.stringify({source:reference.source,revision:reference.revision,license:reference.license,summary,data,comparisons},null,2),{flag:'wx'})
    console.log(out, JSON.stringify(summary))
    assert.ok(data.position>=data.duration-0.5 && data.rows.some(row=>row.visible && /\p{Script=Han}/u.test(row.text.split('\n')[1] ?? '')))
    await page.locator('.selected button:last-child').click()
  }
} finally {
  await app.close()
  await rm(profile,{recursive:true,force:true,maxRetries:3})
}
