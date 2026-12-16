import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'
import { parseSubtitles } from '../src/shared/subtitle-file.mts'

function units(text, lang) {
  const plain = text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}]/gu, '')
  return lang === 'en_us' ? plain.trim().split(/\s+/) : Array.from(plain.replace(/\s/g, ''))
}
function evaluate(original, result, lang) {
  const ref = units(original,lang), actual = units(result,lang)
  const row = Array.from({length:actual.length+1},(_,i)=>i)
  for (let i=1; i<=ref.length; i++) {
    let prev = row[0]
    row[0] = i
    for (let j=1; j<=actual.length; j++) {
      const cost = Math.min(row[j]+1,row[j-1]+1,prev+Number(ref[i-1]!==actual[j-1]))
      prev = row[j]; row[j] = cost
    }
  }
  return { unit:lang==='en_us'?'word':'character', reference:ref.length, result:actual.length, errors:row.at(-1), rate:row.at(-1)/ref.length }
}
const root = resolve(process.env.HEARCLEAR_LANGUAGE_SAMPLES)
const profile = await mkdtemp(join(tmpdir(),'hc-accuracy-'))
const packaged = process.env.HEARCLEAR_EXE
const app = await electron.launch({executablePath:packaged||executablePath,args:[`--user-data-dir=${profile}`,...(packaged?[]:['.'])]})
try {
  await mkdir('artifacts/bench',{recursive:true})
  const shell = await app.firstWindow()
  const button = name => shell.getByRole('button',{name,exact:true})
  for (const model of ['small','turbo']) {
    await shell.getByLabel('翻译设置',{exact:true}).click()
    await shell.getByLabel('本地语音识别').selectOption(model)
    await button('保存设置').click()
    await shell.getByText(/已保存/).waitFor()
    for (const lang of ['ja_jp','ko_kr','en_us']) {
      const input = join(root,lang,'sample.mp4'), target = join(profile,`${model}-${lang}.srt`)
      await app.evaluate(({dialog},[input,target])=>{
        dialog.showOpenDialog=async()=>({filePaths:[input],canceled:false})
        dialog.showSaveDialog=async()=>({filePath:target,canceled:false})
      },[input,target])
      await button('打开本地视频').click()
      await shell.getByLabel('视频原声语言').selectOption(lang.slice(0,2))
      await button('导出').click()
      await shell.getByLabel('导出语言').selectOption('original')
      const start = performance.now()
      await button('另存为').click()
      const job=shell.locator('.job')
      await job.filter({hasText:/完成|失败/}).waitFor({timeout:450000})
      assert.equal(await job.innerText(),'导出完成')
      const seconds = (performance.now()-start)/1000
      const reference = JSON.parse(await readFile(join(root,lang,'reference.json'),'utf8'))
      const rows = parseSubtitles(await readFile(target,'utf8'),86400000)
      const score = evaluate(reference.lines.map(l=>l.ref).join(' '), rows.map(r=>r.text).join(' '),lang)
      const overlaps = rows.filter((r,i)=>i && r.startMs < rows[i-1].endMs-100).length
      const summary={lang,model,score,overlaps,seconds,utterances:reference.lines.length,segments:rows.length}
      console.log(JSON.stringify(summary))
      await writeFile(`artifacts/bench/accuracy-${model}-${lang}-${Date.now()}.json`,JSON.stringify({source:reference.source,revision:reference.revision,license:reference.license,summary,rows},null,2),{flag:'wx'})
      await job.click()
      await shell.locator('.selected button:last-child').click()
    }
  }
} finally {
  await app.close()
  await rm(profile,{recursive:true,force:true,maxRetries:3})
}
