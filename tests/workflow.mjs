import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

process.loadEnvFile('.env.local')
const packaged = process.env.HEARCLEAR_EXE
const file = resolve(process.env.HEARCLEAR_FIXTURES, 'assets/a.mp4')
const original = await readFile(file)
const profile = await mkdtemp(join(tmpdir(), 'hc-workflow-'))
const evidence = 'artifacts/evidence'
await mkdir(evidence, { recursive: true })
let calls = 0
const service = createServer((req, res) => { calls++; res.writeHead(500).end() })
service.listen(0, '127.0.0.1')
await once(service, 'listening')
let app
try {
  app = await electron.launch({ executablePath: packaged || executablePath, args: [`--user-data-dir=${profile}`, ...(packaged ? [] : ['.'])],
    env: packaged ? Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('HEARCLEAR_'))) : process.env })
  const page = await app.firstWindow()
  page.setDefaultTimeout(12000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const button = name => page.getByRole('button', { name, exact: true })
  const guest = code => app.evaluate(({ BrowserWindow }, script) => BrowserWindow.getAllWindows()[0].contentView.children.find(c => c.getVisible()).webContents.executeJavaScript(script, true), code)
  await app.evaluate(({ dialog, app }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    app.on('web-contents-created', (_, wc) => wc.setAudioMuted(true))
  }, file)
  const launch = button('选择视频并翻译')
  await launch.waitFor()
  assert.ok(await launch.isEnabled())
  assert.equal(await page.getByLabel('地址栏').count(), 0)
  for (const [width, height] of [[800, 500], [920, 620], [1024, 720], [1280, 820]]) {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height])
    await page.waitForFunction(w => Math.abs(innerWidth - w) < 3, width)
    assert.ok(await page.locator('.studio').evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
    if (packaged && process.argv.includes('--cuda')) await page.screenshot({ path: join(evidence, `workbench-040-${width}.png`) })
  }
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.focus()
    window.webContents.focus()
    for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode: 'L', modifiers: ['control'] })
  })
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '地址栏')
  await button('主页').click()
  await button('翻译设置').click()
  if (process.argv.includes('--cpu')) await page.getByLabel('仅用 CPU 识别').check()
  await page.getByLabel('文字翻译').selectOption('remote')
  await page.getByLabel('服务地址').fill(`http://127.0.0.1:${service.address().port}/mock`)
  await page.getByLabel('模型 ID').fill('offline-test')
  await button('保存设置').click()
  await page.getByText(/已保存/).waitFor()
  await button('主页').click()
  await page.getByLabel('整片原声语言').selectOption('en')
  await launch.click()
  await page.locator('[data-stage="starting"]').waitFor()
  await button('主页').click()
  await button('查看翻译进度').click()
  await button('取消整片翻译').click()
  await page.locator('[data-stage="cancelled"]').waitFor()
  assert.equal(await page.locator('.sentences b').count(), 0)
  if (process.argv.includes('--fallback')) {
    await app.evaluate(() => {
      const proto = process.getBuiltinModule('node:child_process').ChildProcess.prototype
      const spawn = proto.spawn
      globalThis.backends = []
      proto.spawn = function (options) {
        const result = spawn.call(this, options)
        if (/llama-server\.exe$/i.test(options.file)) {
          const gpu = options.args.includes('--n-gpu-layers')
          globalThis.backends.push(gpu ? 'gpu' : 'cpu')
          if (gpu) this.once('spawn', () => this.stderr.emit('data', Buffer.from('CUDA error: out of memory\n')))
        }
        return result
      }
    })
  }
  await button('重新整片翻译').click()
  await page.locator('[data-stage="starting"]').waitFor()
  await page.waitForSelector('[data-stage="done"], [data-stage="failed"]', { timeout: 150000 })
  assert.equal(await page.locator('.remote').count(), 0)
  const result = await page.locator('.workflow').innerText()
  console.log(result)
  assert.match(result, /整片翻译完成/)
  if (process.argv.includes('--cpu')) assert.match(result, /识别 CPU · 翻译 CPU/)
  if (process.argv.includes('--cuda')) assert.match(result, /识别 CUDA · 翻译 CUDA/)
  if (process.argv.includes('--fallback')) {
    assert.match(result, /翻译 CPU.*已切至 CPU/s)
    assert.deepEqual(await app.evaluate(() => globalThis.backends), ['gpu', 'cpu'])
  }
  await button('收起字幕侧栏').click()
  await button('字幕记录').click()
  const sentences = page.locator('.sentences button')
  const translations = await sentences.locator('b').allTextContents()
  assert.equal(translations.length, 12)
  assert.ok(translations.every(t => /\p{Script=Han}/u.test(t)))
  const search = page.getByLabel('搜索字幕')
  await search.fill('Amazon S3')
  assert.equal(await sentences.count(), 1)
  await sentences.click()
  await page.locator('.media').filter({ hasText: '0:05' }).waitFor()
  const cue = () => guest(`Array.from(document.querySelector('video').textTracks).find(t => t.mode === 'showing')?.activeCues?.[0]?.text ?? ''`)
  await button('切换到原文').waitFor()
  await guest(`(async () => { const v=document.querySelector('video'); await v.play(); await new Promise(r=>setTimeout(r,600)); v.pause() })()`)
  assert.match(await cue(), /Amazon S3.*\p{Script=Han}/su)
  await search.clear()
  const png = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].contentView.children.find(c => c.getVisible()).webContents.capturePage()).toPNG().toString('base64'))
  await writeFile(join(evidence, 'workflow-cue.png'), Buffer.from(png, 'base64'))
  await button('切换到原文').click()
  await button('切换到双语').waitFor()
  assert.match(await cue(), /Amazon S3/)
  assert.doesNotMatch(await cue(), /\p{Script=Han}/u)
  await button('切换到双语').click()
  await button('切换到原文').waitFor()
  assert.match(await cue(), /\p{Script=Han}/u)
  for (const format of ['srt', 'vtt', 'mp4']) {
    const output = join(profile, 'video.' + format)
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, output)
    await button('剪辑与导出').click()
    await page.getByLabel('导出格式').selectOption(format)
    if (format === 'mp4') await page.getByLabel('片段 1 终点', { exact: true }).fill('10')
    await button('另存为').click()
    await page.locator('.job').filter({ hasText: '导出完成' }).waitFor({ timeout: 30000 })
    await page.locator('.job').click()
    if (format === 'mp4') {
      execFileSync(process.env.HEARCLEAR_FFMPEG, ['-v','error','-xerror','-i',output,'-map','0:v','-map','0:a','-f','null','-'])
      execFileSync(process.env.HEARCLEAR_FFMPEG, ['-v','error','-ss','6','-i',output,'-frames:v','1','-y',join(evidence,'workflow-burned.png')])
    } else {
      const text = await readFile(output, 'utf8')
      assert.equal(text.match(/ --> /g)?.length, 12)
      for (const zh of translations) assert.ok(text.includes(zh))
    }
  }
  assert.equal(calls, 0)
  assert.deepEqual(await readFile(file), original)
  await button('移除整片字幕').click()
  await button('整片翻译').click()
  await page.locator('[data-stage="starting"]').waitFor()
  await page.locator('.selected button:last-child').click()
  await button('主页').click()
  await launch.waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS: home, browser shortcut, cancel/retry, bilingual display, seeking, SRT/VTT/MP4, unchanged source, zero remote calls, close')
} finally {
  await app?.close()
  service.close()
  await rm(profile, { recursive: true, force: true, maxRetries: 4 })
}
