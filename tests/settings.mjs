import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

const profile = await mkdtemp(join(tmpdir(), 'hc-settings-'))
const file = join(profile, 'export.json')
const calls = []
const mock = createServer(async (req, res) => {
  const parts = []
  for await (const part of req) parts.push(part)
  calls.push({ path: req.url, body: JSON.parse(Buffer.concat(parts).toString()), auth: req.headers.authorization })
  res.writeHead(401).end()
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')
let app
async function open() {
  const packaged = process.env.HEARCLEAR_EXE
  app = await electron.launch({ executablePath: packaged || executablePath, args: [`--user-data-dir=${profile}`, ...(packaged ? [] : ['.'])],
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HEARCLEAR_'))) })
  const page = await app.firstWindow()
  page.setDefaultTimeout(10000)
  const button = name => page.getByRole('button', { name, exact: true })
  await button('翻译设置').click()
  await button('保存设置').waitFor()
  await app.evaluate(({ dialog }, path) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, file)
  return { page, button }
}
try {
  const { page, button } = await open()
  if (process.env.HEARCLEAR_WHISPER_TURBO) await page.getByLabel('本地语音识别').selectOption('turbo')
  await page.getByLabel('AWS', { exact: true }).check()
  await button('编辑 cold start').click()
  await page.getByLabel('指定译法').fill('冷启动（Cold Start）')
  await button('保存并测试短句').click()
  await page.getByText(/测试译文.*访问令牌/).waitFor()
  await mkdir('artifacts/evidence', { recursive: true })
  await page.screenshot({ path: 'artifacts/evidence/settings.png' })
  await button('导出个人词条').click()
  await page.getByText('个人词条已导出。').waitFor()
  const exported = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(Object.keys(exported), ['schemaVersion', 'rules'])
  assert.equal(exported.rules.length, 1)
  await button('恢复默认').click()
  await button('导入').click()
  await button('确认导入').click()
  assert.equal(await page.getByLabel('指定译法').inputValue(), '冷启动（Cold Start）')
  await button('撤销导入').click()
  await button('编辑 cold start').waitFor()
  await button('导入').click()
  await button('确认导入').click()
  await page.getByLabel('文字翻译').selectOption('remote')
  await page.getByLabel('服务地址').fill(`http://127.0.0.1:${mock.address().port}/proxy`)
  await page.getByLabel('模型 ID').fill('test-model')
  await page.getByLabel('密钥').fill('test-only')
  assert.equal(calls.length, 0)
  await button('保存并测试短句').click()
  await page.getByText(/操作失败|身份验证失败/).waitFor()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].auth, 'Bearer test-only')
  assert.equal(calls[0].path, '/proxy/v1/chat/completions')
  assert.equal(calls[0].body.model, 'test-model')
  assert.ok(!JSON.stringify(calls[0].body).includes('Cold Start'))
  await app.close()
  app = undefined
  const next = await open()
  assert.equal(await next.page.getByLabel('文字翻译').inputValue(), 'local')
  assert.equal(await next.page.getByLabel('指定译法').inputValue(), '冷启动（Cold Start）')
  await next.button('保存并测试短句').click()
  await next.page.getByText(/测试译文.*访问令牌/).waitFor()
  assert.equal(calls.length, 1)
  if (process.env.HEARCLEAR_FIXTURES) {
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, join(process.env.HEARCLEAR_FIXTURES, 'assets', 'a.mp4'))
    await next.button('打开本地视频').click()
    await next.page.locator('.media.found').waitFor()
    const guest = code => app.evaluate(({ BrowserWindow }, script) => BrowserWindow.getAllWindows()[0].contentView.children.find(c => c.getVisible()).webContents.executeJavaScript(script, true), code)
    await guest('document.querySelector("video").currentTime = 26')
    await next.page.locator('.media').filter({ hasText: '0:26' }).waitFor()
    await next.button('翻译字幕').click()
    await next.page.locator('.translation span').filter({ hasText: '双语' }).waitFor()
    const cue = await guest('document.querySelector("video").textTracks[0].activeCues[0].text')
    assert.ok(cue.includes('冷启动（Cold Start）'))
    if (process.env.HEARCLEAR_WHISPER_TURBO) {
      assert.equal(await next.page.locator('.media.found').count(), 1)
      const phrases = await guest(`(async () => {
        const video = document.querySelector('video'), started = performance.now()
        while (performance.now() - started < 10000) {
          const lines = Array.from(video.textTracks[0].cues).filter(c => c.startTime >= 35 && c.startTime < 45)
          if (lines.length === 2) return lines.map(c => c.text)
          await new Promise(r => requestAnimationFrame(r))
        }
        return []
      })()`)
      assert.match(phrases[0], /bank is closed.*银行/is)
      assert.match(phrases[1], /sat on the river\s?bank.*河岸/is)
      console.log('PASS: Turbo bank and riverbank in context')
    }
    assert.equal(calls.length, 1)
    console.log('PASS: personal translation applied to a real ASR cue after restart')
    await next.page.getByLabel('翻译设置', { exact: true }).click()
    await next.page.getByLabel('指定译法').fill('冷启动测试')
    await next.button('保存设置').click()
    await next.page.getByText(/已保存/).waitFor()
    await next.page.locator('.tab button:first-child').filter({ hasText: 'a.mp4' }).click()
    await app.evaluate(() => { delete process.env.HEARCLEAR_FFMPEG })
    await next.button('翻译字幕').click()
    await next.page.locator('.translation span').filter({ hasText: '双语' }).waitFor()
    const changed = await guest('document.querySelector("video").textTracks[0].activeCues[0].text')
    assert.match(changed, /冷启动测试/)
    assert.doesNotMatch(changed, /冷启动（Cold Start）/)
    console.log('PASS: glossary change reused speech with decoder disabled')
  }
  console.log('PASS: local glossary translation, import/export/undo, restart, isolated 401 mock, no remote on restart')
} finally {
  await app?.close()
  mock.close()
  mock.closeAllConnections()
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
}
