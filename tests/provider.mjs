import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

// Real compatible API on an isolated loopback port. No configured external endpoint is used by this test.
process.loadEnvFile('.env.local')
const host = '127.0.0.1'
const reserved = createServer()
reserved.listen(0,host)
await once(reserved,'listening')
const {port} = reserved.address()
await new Promise(resolve=>reserved.close(resolve))
const endpoint = `http://${host}:${port}`
const key = randomBytes(32).toString('hex')
const profile = await mkdtemp(join(tmpdir(),'hc-service-'))
const server = spawn(process.env.HEARCLEAR_LLAMA_SERVER, ['-m',process.env.HEARCLEAR_MODEL,'--offline','--no-webui','--no-slots',
  '--host',host,'--port',String(port),'--parallel','1','--ctx-size','2048','--threads','4','--log-disable','--alias','translation'],
{ windowsHide:true, stdio:'ignore',env:{ SystemRoot:process.env.SystemRoot, LLAMA_API_KEY:key } })
let app
try {
  const timeout = AbortSignal.timeout(30000)
  while (true) {
    timeout.throwIfAborted()
    assert.equal(server.exitCode,null)
    const response = await fetch(endpoint+'/health',{signal:timeout,redirect:'error'}).catch(()=>null)
    await response?.body?.cancel()
    if (response?.ok) break
    await delay(120)
  }
  const packaged = process.env.HEARCLEAR_EXE
  app = await electron.launch({executablePath:packaged||executablePath,args:[`--user-data-dir=${profile}`,...(packaged?[]:['.'])]})
  const shell = await app.firstWindow()
  shell.setDefaultTimeout(15000)
  const button = name => shell.getByRole('button',{name,exact:true})
  await button('翻译设置').click()
  await shell.getByLabel('文字翻译').selectOption('remote')
  await shell.getByLabel('服务地址').fill(endpoint)
  await shell.getByLabel('模型 ID').fill('translation')
  await shell.getByLabel('密钥').fill(key)
  await button('保存并测试短句').click()
  await shell.getByText(/测试译文.*\p{Script=Han}/u).waitFor()
  assert.equal(await shell.getByLabel('密钥').inputValue(),'')
  const file = join(process.env.HEARCLEAR_FIXTURES,'assets/a.mp4')
  await app.evaluate(({dialog},path)=>{ dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path]}) }, file)
  await button('打开本地视频').click()
  await shell.locator('.media.found').waitFor()
  const guest = script=>app.evaluate(({BrowserWindow},script)=>BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.executeJavaScript(script,true),script)
  await guest('document.querySelector("video").currentTime = 6')
  await shell.locator('.media').filter({hasText:'0:06'}).waitFor()
  await button('翻译字幕').click()
  await shell.locator('.translation span').filter({hasText:'双语'}).waitFor()
  const cue = await guest('document.querySelector("video").textTracks[0].activeCues[0].text')
  assert.match(cue,/Amazon S3.*\p{Script=Han}/su)
  assert.match(await shell.locator('.remote').innerText(),/127\.0\.0\.1/)
  console.log('PASS: real loopback chat completions, local ASR, visible Chinese, credential not returned')
} finally {
  await app?.close()
  if (server.exitCode===null) server.kill()
  await rm(profile,{recursive:true,force:true,maxRetries:3})
}
