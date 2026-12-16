import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

process.loadEnvFile('.env.local')
const source = resolve(process.env.HEARCLEAR_FIXTURES, 'assets/a.mp4')
const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex')
const before = await digest(source)
const profile = await mkdtemp(join(tmpdir(), 'hc-save-'))
await mkdir('artifacts/evidence', { recursive: true })
const dir = await mkdtemp(resolve('artifacts/evidence/字幕 导出-'))
const packaged = process.env.HEARCLEAR_EXE
const app = await electron.launch({ executablePath: packaged || executablePath, args: [`--user-data-dir=${profile}`, ...(packaged ? [] : ['.'])],
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HEARCLEAR_'))) })
try {
  const page = await app.firstWindow()
  page.setDefaultTimeout(12000)
  const button = name => page.getByRole('button', { name, exact: true })
  const guest = code => app.evaluate(({ BrowserWindow }, script) => BrowserWindow.getAllWindows()[0].contentView.children.find(c => c.getVisible()).webContents.executeJavaScript(script, true), code)
  async function open(path) {
    await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }) }, path)
    await button('打开本地视频').click()
    await button('导出').waitFor()
  }
  async function save(name, clips = [], close = false, overwrite = false) {
    const target = join(dir, name)
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }) }, target)
    await button('导出').click()
    await page.getByLabel('导出格式').selectOption(name.split('.').at(-1))
    for (const [i, start] of clips.entries()) {
      if (i) await button('＋ 添加片段').click()
      await page.getByLabel(`片段 ${i+1} 起点`).fill(String(start))
      await page.getByLabel(`片段 ${i+1} 终点`).fill(String(start + 5))
    }
    await button('另存为').click()
    if (close) {
      await page.locator('.job').filter({ hasText: /准备字幕|补齐/ }).waitFor()
      await page.locator('.selected button:last-child').click()
    }
    const job = page.locator('.job')
    await job.filter({ hasText: /完成|失败|新的文件名/ }).waitFor({ timeout: 60000 })
    assert.equal(await job.innerText(), overwrite ? '请选择新的文件名' : '导出完成')
    await job.click()
    if (overwrite) {
      assert.equal(await page.getByLabel('导出格式').inputValue(), 'srt')
      await button('返回').click()
    }
    return target
  }
  await open(source)
  await guest('document.querySelector("video").currentTime = 36')
  await page.locator('.media').filter({ hasText: '0:36' }).waitFor()
  await button('翻译字幕').click()
  await page.locator('.translation span').filter({ hasText: '双语' }).waitFor()
  const srt = await save('双语.srt', [], true)
  const text = await readFile(srt, 'utf8')
  assert.equal(text.match(/ --> /g).length, 12)
  assert.match(text, /Amazon S3/)
  assert.match(text, /\p{Script=Han}/u)
  await open(source)
  await save('双语.srt', [], false, true)
  assert.equal(await readFile(srt, 'utf8'), text)
  const vtt = await save('句子.vtt', [25,5])
  assert.match(await readFile(vtt, 'utf8'), /^WEBVTT.*cold start.*Amazon S3/is)
  for (const [name, clips] of [['顺序', [5,25]], ['倒序', [25,5]]]) {
    const mp4 = await save(name + '.mp4', clips)
    for (const sec of [1,6]) execFileSync(process.env.HEARCLEAR_FFMPEG, ['-nostdin', '-n', '-loglevel', 'error', '-ss', String(sec), '-i', mp4, '-frames:v', '1', join(dir, `${name}-${sec}.png`)])
    await open(mp4)
    const duration = await guest('document.querySelector("video").duration')
    assert.ok(Math.abs(duration - 10) < 0.25)
    await guest('document.querySelector("video").play()')
    await page.locator('.media').filter({ hasText: '0:01' }).waitFor()
    assert.ok(await guest('document.querySelector("video").webkitAudioDecodedByteCount > 0'))
    console.log(name, duration, 'audio decoded')
    await page.locator('.selected button:last-child').click()
  }
  assert.equal(await digest(source), before)
  assert.ok(!(await readdir(dir)).some(f => f.endsWith('.part')))
  console.log('PASS: independent full SRT, collision protection, reversed VTT, hard captions, original preserved', dir)
} finally {
  await app.close()
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
}
