import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { freemem, tmpdir } from 'node:os'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

process.loadEnvFile('.env.local')
const work = await mkdtemp(join(tmpdir(), 'hc-video-test-'))
const missing = process.argv.includes('--missing-runtime')
const packaged = !missing && process.env.HEARCLEAR_EXE
const evidence = resolve(process.env.HEARCLEAR_GENERATION_EVIDENCE ?? 'artifacts/evidence/generation')
const MiB = 1024 ** 2
const gpuUsed = () => Number(execFileSync(join(process.env.SystemRoot, 'System32/nvidia-smi.exe'),
  ['-i', '0', '--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim())
let app, monitor
try {
  app = await electron.launch({ executablePath: packaged || executablePath,
    args: [`--user-data-dir=${join(work, 'profile')}`, ...(packaged ? [] : ['.'])],
    env: { ...process.env, ...(missing ? { HEARCLEAR_COMFY_HOME: join(work, 'missing') } : {}) } })
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await mkdir(evidence, { recursive: true })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(800, 500))
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  await page.getByRole('heading', { name: '生成视频' }).waitFor()
  const generate = page.getByRole('button', { name: '生成短片' })
  const prompt = page.getByLabel('提示词', { exact: true })
  const status = page.locator('.generation .status')
  assert.ok(await generate.isDisabled())
  await prompt.fill('一只亮橙色的狐狸在积雪里小跑，侧面近景，头部和尾巴始终在画面中央。背景是松树和飘落的雪花。手绘动画风格，镜头跟随狐狸。')
  assert.ok(await page.locator('.studio').evaluate(el => el.scrollWidth <= el.clientWidth))
  if (missing) {
    await page.getByText('未找到便携版 ComfyUI 运行环境。').waitFor()
    assert.ok(await generate.isDisabled())
    await page.getByRole('button', { name: '重新检测' }).click()
    await page.getByText('未找到便携版 ComfyUI 运行环境。').waitFor()
    assert.deepEqual(errors, [])
    console.log('PASS: desktop generation entry and missing runtime state at 800 × 500')
  } else {
    assert.ok(await generate.isEnabled(), await page.locator('.generation').innerText())
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1180, 720))
    const baseline = gpuUsed()
    let peak = baseline
    const initialFree = Math.round(freemem() / MiB)
    let minFree = initialFree
    monitor = setInterval(() => {
      try { peak = Math.max(peak, gpuUsed()); minFree = Math.min(minFree, Math.round(freemem() / MiB)) }
      catch { /* Driver telemetry can be temporarily unavailable. */ }
    }, 1000)
    await generate.click()
    await page.waitForFunction(() => {
      const progress = document.querySelector('.generation progress')
      return progress?.value >= 1 || !!document.querySelector('.status[data-phase="failed"]')
    }, null, { timeout: 300_000 })
    assert.equal(await status.getAttribute('data-phase'), 'sample', await status.innerText())
    const duringCancel = gpuUsed()
    const cancelledAt = performance.now()
    await page.getByRole('button', { name: '取消生成' }).click()
    await page.locator('.status[data-phase="cancelled"]').waitFor({ timeout: 15_000 })
    const cancelMs = Math.round(performance.now() - cancelledAt)
    await delay(1000)
    const afterCancel = gpuUsed()
    assert.ok(afterCancel < duringCancel - 512)
    assert.ok(await generate.isEnabled())
    await generate.click()
    await page.locator('.status[data-phase="sample"], .status[data-phase="failed"]').waitFor({ timeout: 300_000 })
    assert.equal(await status.getAttribute('data-phase'), 'sample', await status.innerText())
    await page.screenshot({ path: join(evidence, 'sampling.png') })
    await page.locator('.status[data-phase="done"], .status[data-phase="failed"]').waitFor({ timeout: 30 * 60_000 })
    assert.equal(await status.getAttribute('data-phase'), 'done', await status.innerText())
    const video = page.getByLabel('生成的视频预览')
    await page.waitForFunction(() => document.querySelector('.generation video')?.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA)
    const info = await video.evaluate(async el => {
      el.muted = true
      await el.play()
      return { width: el.videoWidth, height: el.videoHeight, duration: el.duration }
    })
    await page.waitForFunction(() => document.querySelector('.generation video')?.currentTime > 0.25)
    await video.evaluate(el => el.pause())
    assert.deepEqual([info.width, info.height], [384, 224])
    assert.ok(Math.abs(info.duration - 33 / 16) < 0.04)
    await page.screenshot({ path: join(evidence, 'generated.png') })
    const output = join(evidence, 'wan21-rtx2060-fox.mp4')
    const existing = join(work, 'existing.mp4')
    await writeFile(existing, 'keep')
    const save = page.getByRole('button', { name: '保存 MP4' })
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, existing)
    await save.click()
    await page.getByText(/保存失败/).waitFor()
    assert.equal(await readFile(existing, 'utf8'), 'keep')
    await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }) }, output)
    await save.click()
    await page.getByText('MP4 已保存').waitFor()
    const frames = execFileSync(process.env.HEARCLEAR_FFMPEG, ['-v', 'error', '-xerror', '-i', output, '-map', '0:v:0', '-f', 'framemd5', '-'], { encoding: 'utf8' })
    assert.match(frames, /#tb 0: 1\/16/)
    assert.match(frames, /#dimensions 0: 384x224/)
    const hashes = [...frames.matchAll(/^0,.*?([a-f0-9]{32})\s*$/gm)].map(match => match[1])
    assert.equal(hashes.length, 33)
    assert.equal(new Set(hashes).size, 33)
    execFileSync(process.env.HEARCLEAR_FFMPEG, ['-v', 'error', '-i', output, '-frames:v', '1', '-y', join(evidence, 'first-frame.png')])
    assert.deepEqual(errors, [])
    await delay(1500)
    const after = gpuUsed()
    assert.ok(after < peak - 512, `GPU memory did not fall after worker exit: ${after} MiB vs ${peak} MiB`)
    await page.getByRole('button', { name: '工作台主页' }).click()
    await page.getByRole('button', { name: '生成视频' }).click()
    await page.waitForFunction(() => document.querySelector('.generation video')?.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA)
    console.log(await page.locator('.generation .details').innerText())
    console.log(JSON.stringify({ ...info, frames: hashes.length, baselineMiB: baseline, peakMiB: peak, afterMiB: after,
      initialFreeMiB: initialFree, minFreeMiB: minFree, duringCancelMiB: duringCancel, afterCancelMiB: afterCancel, cancelMs, output }))
    console.log('PASS: real CUDA inference, cancel/retry, decoded motion, in-app playback, save, no overwrite, resource release, reopen preview')
  }
} finally {
  clearInterval(monitor)
  await app?.close()
  await rm(work, { recursive: true, force: true, maxRetries: 4 })
}
