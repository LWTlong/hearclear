import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

const { values } = parseArgs({ options: { media: { type: 'string' }, profile: { type: 'string', default: 'local' }, seconds: { type: 'string', default: '60' } } })
assert.equal(values.profile, 'local')
assert.ok(values.media && /\.mp4$/i.test(values.media) && !values.media.startsWith('\\\\'), 'Provide --media with a local MP4 path')
const path = resolve(values.media)
const seconds = Number(values.seconds)
assert.ok(Number.isInteger(seconds) && seconds > 0 && seconds <= 3600)
const before = await stat(path)
const profile = await mkdtemp(join(tmpdir(), 'hc-bench-'))
let app
try {
  const packaged = process.env.HEARCLEAR_EXE
  app = await electron.launch({ executablePath: packaged || executablePath, args: [`--user-data-dir=${profile}`, ...(packaged ? [] : ['.'])] })
  const samples = []
  const pid = await app.evaluate(() => process.pid)
  const shell = await app.firstWindow()
  shell.setDefaultTimeout(15000)
  const button = name => shell.getByRole('button', { name, exact: true })
  await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, path)
  const guest = script => app.evaluate(({ BrowserWindow }, code) => BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.getVisible()).webContents.executeJavaScript(code, true), script)
  const start = performance.now()
  async function sample() {
    const appMiB = await app.evaluate(({ app }) => Math.round(app.getAppMetrics().reduce((total, p) => total + p.memory.workingSetSize, 0) / 1024))
    const models = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `$p = @(Get-CimInstance Win32_Process -Filter \"ParentProcessId=${pid}\" | Where-Object { $_.Name -in 'llama-server.exe','whisper-server.exe','ffmpeg.exe' }); @{count=$p.Count;MiB=[Math]::Round([double](($p | Measure-Object -Property WorkingSetSize -Sum).Sum)/1MB)} | ConvertTo-Json -Compress`], { encoding: 'utf8', windowsHide: true, timeout: 6000 }))
    let gpuMiB = null
    try { gpuMiB = Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 3000 }).split('\n')[0]) } catch { /* GPU telemetry is optional on CPU-only systems. */ }
    const ahead = (await shell.locator('.media').innerText()).match(/已预译 (\d+) 秒/)
    samples.push({ elapsed: Math.round((performance.now() - start) / 1000), appMiB, models, gpuMiB, ahead: ahead ? Number(ahead[1]) : null })
    return models.count
  }
  for (let i = 0; i < 9; i++) await button('新建标签页').click()
  await button('打开本地视频').click()
  await shell.locator('.media.found').waitFor()
  assert.equal(await sample(), 0)
  await guest(`(() => {
    const v = document.querySelector('video'), seen = new WeakSet()
    v.muted = true
    window.stats = { ready:0, late:0, active:0 }
    function frame(_, {mediaTime}) {
      const t = Array.from(v.textTracks).find(t => t.mode === 'showing')
      for (const cue of t?.cues ?? []) {
        if (seen.has(cue) || !/\\p{Script=Han}/u.test(cue.text)) continue
        seen.add(cue)
        window.stats[mediaTime < cue.startTime ? 'ready' : 'late']++
      }
      if (t?.activeCues.length) window.stats.active++
      if (!v.ended) v.requestVideoFrameCallback(frame)
    }
    v.requestVideoFrameCallback(frame)
  })()`)
  const click = performance.now()
  await button('翻译字幕').click()
  await shell.locator('.translation span').filter({ hasText: /双语|静音段/ }).waitFor({ timeout: 50000 })
  const firstMs = Math.round(performance.now() - click)
  console.log('First window ms', firstMs)
  await guest('document.querySelector("video").play()')
  const playing = performance.now()
  let peakCount = 0
  for (let t = 0; t <= seconds; t += 5) {
    await delay(Math.max(0, playing + t * 1000 - performance.now()))
    peakCount = Math.max(peakCount, await sample())
    if (await guest('document.querySelector("video").ended')) break
  }
  const stats = await guest(`(() => {const v = document.querySelector('video'), q = v.getVideoPlaybackQuality(); v.pause(); return {...window.stats, position:v.currentTime, frames:q.totalVideoFrames, dropped:q.droppedVideoFrames}})()`)
  console.log('Playback', stats)
  assert.ok(stats.position > 0 && stats.frames > 0 && peakCount > 0)
  await shell.locator('.selected button:last-child').click()
  const closed = performance.now()
  let released
  for (let t = 0; t <= 150; t += 5) {
    await delay(Math.max(0, closed + t * 1000 - performance.now()))
    if (await sample() === 0) released ??= t
  }
  const target = `artifacts/bench/playback-${Date.now()}.json`
  await mkdir('artifacts/bench', { recursive: true })
  await writeFile(target, JSON.stringify({ seconds, firstMs, released, stats, samples }, null, 2), { flag: 'wx' })
  console.log('Evidence', target, samples.length, 'samples')
  assert.ok(stats.position >= Math.min(seconds, 3600) - 2, 'Playback did not reach requested duration')
  assert.ok(released <= 125, 'model process still resident beyond idle deadline')
  assert.equal((await stat(path)).mtimeMs, before.mtimeMs)
  console.log('PASS: model idle release observed within', released, 's')
} finally {
  await app?.close()
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
}
