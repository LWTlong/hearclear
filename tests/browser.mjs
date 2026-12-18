import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'
import { checkSpeech } from './speech.mjs'

const speech = process.argv.includes('--speech')

const fixtures = process.env.HEARCLEAR_FIXTURES
if (!fixtures) throw new Error('Set HEARCLEAR_FIXTURES to the extracted directory containing server.mjs')
const port = Number(process.env.HEARCLEAR_PORT ?? 4178)
const base = `http://127.0.0.1:${port}`
const evidence = 'artifacts/evidence'
await mkdir(evidence, { recursive: true })
const profile = await mkdtemp(join(tmpdir(), 'hearclear-e2e-'))
const server = spawn(process.execPath, [resolve(fixtures, 'server.mjs'), String(port)], { stdio: ['ignore', 'pipe', 'inherit'] })
let app
try {
  await Promise.race([
    once(server.stdout, 'data', { signal: AbortSignal.timeout(6000) }),
    once(server, 'exit').then(() => { throw new Error('Fixture server failed to start') })
  ])
  const packaged = process.env.HEARCLEAR_EXE
  if (packaged && speech) throw Error('Fixture-only independent audio adapters require a development build')
  app = await electron.launch({ executablePath: packaged || executablePath, args: [`--user-data-dir=${profile}`, ...(packaged ? [] : ['.'])], timeout: 20000,
    env: { ...process.env, HEARCLEAR_FIXTURE_ORIGIN: speech ? base : '', HEARCLEAR_TEST_MEDIA_ORIGIN: base } })
  assert.equal(await app.evaluate(({ app }) => app.isPackaged), !!packaged)
  const shell = await app.firstWindow()
  if (process.argv.includes('--latency')) {
    await app.evaluate(({ app }) => app.on('web-contents-created', (_event, contents) => contents.setAudioMuted(true)))
  }
  shell.setDefaultTimeout(9000)
  shell.on('pageerror', e => console.error('Shell:', e.message))
  const field = shell.getByLabel('地址栏', { exact: true })
  const status = shell.getByRole('status')
  const button = name => shell.getByRole('button', { name, exact: true })
  const guest = (script) => app.evaluate(({ BrowserWindow }, code) => {
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child.getVisible())
    return view.webContents.executeJavaScript(code, true)
  }, script)
  async function visit(url) {
    if (!await field.isVisible()) await button('网页浏览').click()
    await field.fill(url)
    await field.press('Enter')
  }
  const capture = name => shell.screenshot({ path: `${evidence}/${name}.png` })
  const translation = process.argv.includes('--translate')
  async function checkBilingual(phrase) {
    await shell.locator('.translation span').filter({ hasText: /双语|翻译失败|无字幕/ }).waitFor({ timeout: 20000 })
    assert.equal(await shell.locator('.translation span').innerText(), '双语')
    const cue = await guest(`Array.from(document.querySelector('video').textTracks)
      .filter(t => t.mode === 'showing').map(t => t.activeCues[0]?.text)`)
    assert.equal(cue.length, 1)
    assert.ok(cue[0]?.includes(phrase), 'current cue has the wrong source text')
    assert.match(cue[0], /\p{Script=Han}/u)
  }
  await shell.getByRole('heading', { name: 'HearClear' }).waitFor()
  await capture('start')
  const model = process.env.HEARCLEAR_TEST_MODEL ?? 'small'
  if (model === 'turbo') {
    await button('翻译设置').click()
    await shell.getByLabel('本地语音识别').selectOption('turbo')
    await button('保存设置').click()
    await shell.getByText(/已保存/).waitFor()
    await shell.locator('.selected button:last-child').click()
  }
  if (speech) await checkSpeech({ app, shell, guest, button, status, visit, base, fixtures, evidence })
  await visit('file:///C:/test')
  await shell.getByRole('alert').waitFor()
  await visit(`${base}/watch?mode=track`)
  await status.filter({ hasText: '1 条字幕轨' }).waitFor()
  assert.equal(await guest('typeof window.browser + ":" + typeof window.require'), 'undefined:undefined')
  assert.equal(await guest('window.open("about:blank") === null'), true)
  assert.equal(await guest('navigator.permissions.query({name:"geolocation"}).then(p => p.state)'), 'denied')
  await guest('document.querySelector("video").play()')
  await status.filter({ hasText: '0:01' }).waitFor()
  await guest('document.querySelector("video").pause(); document.querySelector("#jump").click()')
  await status.filter({ hasText: '0:36' }).waitFor()
  await guest('document.querySelector("#speed").click()')
  await status.filter({ hasText: '2×' }).waitFor()
  assert.equal(await guest('document.querySelector("video").textTracks[0].activeCues[0].id'), 'A08')
  // A WebContentsView is a separate native surface, outside the shell screenshot.
  const frame = await app.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    const view = window.contentView.children.find(child => child.getVisible())
    const { width, height } = window.getContentBounds()
    const bounds = view.getBounds()
    if (bounds.width !== width || bounds.height + bounds.y !== height) throw new Error('Guest bounds mismatch')
    return (await view.webContents.capturePage()).toPNG().toString('base64')
  })
  await writeFile(`${evidence}/track.png`, Buffer.from(frame, 'base64'))
  if (translation) {
    const start = performance.now()
    await button('翻译字幕').click()
    await checkBilingual('closed on Sundays')
    console.log(speech ? 'Warm A08 (ms):' : 'Cold A08 (ms):', Math.round(performance.now() - start))
    await guest('document.querySelector("video").scrollIntoView({ block: "center" })')
    await guest('document.querySelector("video").requestFullscreen()')
    await field.waitFor({ state: 'hidden' })
    await guest('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    const screenshot = await app.evaluate(async ({ BrowserWindow }) => {
      const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child.getVisible())
      return (await view.webContents.capturePage()).toPNG().toString('base64')
    })
    await writeFile(`${evidence}/bilingual.png`, Buffer.from(screenshot, 'base64'))
    await guest('document.exitFullscreen()')
    await field.waitFor()
    await button('切换到原文').click()
    await shell.locator('.translation span').filter({ hasText: '原文' }).waitFor()
    assert.equal(await guest('document.querySelector("video").textTracks.length'), 1)
    await button('切换到双语').click()
    await checkBilingual('closed on Sundays')
  }
  await guest('document.querySelector("#back").click()')
  await status.filter({ hasText: '0:06' }).waitFor()
  if (translation) {
    await checkBilingual('Amazon S3')
    const ahead = await guest(`(async () => {
      const v = document.querySelector('video')
      await v.play()
      const started = performance.now()
      while (performance.now() - started < 6000) {
        const track = Array.from(v.textTracks).find(t => t.mode === 'showing')
        const next = Array.from(track?.cues ?? []).find(c => c.text.includes('access token') && /\\p{Script=Han}/u.test(c.text))
        if (next && v.currentTime < next.startTime) return { readyAt: v.currentTime, startsAt: next.startTime, rate: v.playbackRate }
        await new Promise(r => requestAnimationFrame(r))
      }
    })()`)
    assert.equal(ahead?.rate, 2, 'A03 should be ready before its start during 2x playback')
    console.log('A03 pretranslation (media seconds):', ahead)
    await status.filter({ hasText: '0:11' }).waitFor()
    await guest('document.querySelector("video").pause()')
    await checkBilingual('access token')
    const misses = await guest(`(async () => {
      const v = document.querySelector('video')
      const failures = []
      for (let i = 0; i < 20; i++) {
        const [to, source] = i % 2 ? [6, 'Amazon S3'] : [36, 'closed on Sundays']
        await new Promise(resolve => { v.addEventListener('seeked', resolve, { once: true }); v.currentTime = to })
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const active = Array.from(v.textTracks).find(t => t.mode === 'showing')?.activeCues
        if (active?.length !== 1 || !active[0].text.includes(source) || !/\\p{Script=Han}/u.test(active[0].text)) failures.push(i)
      }
      return failures
    })()`)
    assert.deepEqual(misses, [], '20 alternating seeks should show only the matching cached bilingual cue')
    console.log('PASS: playback at 2x and 20 alternating cached seeks')
  }
  await guest('document.querySelector("#swap").click()')
  await status.filter({ hasText: '0:00' }).waitFor()
  assert.equal(await guest('document.querySelector("video").currentSrc.endsWith("/b.mp4")'), true)
  if (translation) {
    await guest('document.querySelector("video").currentTime = 6')
    await status.filter({ hasText: '0:06' }).waitFor()
    await checkBilingual('buy a ticket')
    await button('停止翻译').click()
    await button('翻译字幕').waitFor()
    assert.deepEqual(await guest('Array.from(document.querySelector("video").textTracks, t => t.mode)'), ['showing'])
  }
  await guest('document.querySelector("video").requestFullscreen()')
  await field.waitFor({ state: 'hidden' })
  await guest('document.exitFullscreen()')
  await field.waitFor()
  await button('新建标签页').click()
  await visit(`${base}/watch?mode=late`)
  await status.filter({ hasText: '无字幕轨' }).waitFor()
  if (translation) {
    await button('翻译字幕').click()
    await guest('document.querySelector("video").currentTime = 1')
    await checkBilingual('short lesson')
    console.log('PASS: translation, bilingual/original, A08 → A02 → B02, stop, late track')
  }
  await status.filter({ hasText: '1 条字幕轨' }).waitFor()
  await guest('document.querySelector("a[href*=mixed]").click()')
  await status.filter({ hasText: '无字幕轨' }).waitFor()
  await button('翻译字幕').click()
  await shell.locator('.translation span').filter({ hasText: speech ? '双语' : '识别当前声音' }).waitFor()
  if (packaged) {
    assert.equal(await button('用内置播放器预译').count(), 0)
    assert.equal(await button('原页预译').count(), 0)
    console.log('PASS: packaged browser ignores loopback media exceptions')
  }
  if (process.argv.includes('--player') && !speech && !packaged) {
    await guest(`(async () => { const v = document.querySelector('video'); v.currentTime = 6; v.playbackRate = 2; await v.play() })()`)
    await button('用内置播放器预译').click()
    await button('返回网页').waitFor()
    await status.filter({ hasText: '已预译' }).waitFor()
    const transfer = await guest(`(() => {
      const [a,b] = document.querySelectorAll('video')
      const snapshot = [a.paused, b.paused, b.playbackRate, Math.abs(b.currentTime - a.currentTime)]
      b.pause(); b.currentTime = 36
      return snapshot
    })()`)
    assert.deepEqual(transfer.slice(0, 3), [true, false, 2])
    assert.ok(transfer[3] < 1)
    await status.filter({ hasText: '0:36' }).waitFor()
    const destination = join(profile, 'authorized.mp4')
    await app.evaluate(({ dialog }, path) => {
      let confirmed = false
      dialog.showMessageBox = async () => {
        const response = confirmed ? 1 : 0
        confirmed = true
        return { response }
      }
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
    }, destination)
    await button('保存原片').click()
    await shell.locator('.job').waitFor({ state: 'hidden' })
    await assert.rejects(readFile(destination), { code: 'ENOENT' })
    await button('保存原片').click()
    await shell.locator('.job').filter({ hasText: '原片已保存' }).waitFor()
    assert.ok((await readFile(destination)).equals(await readFile(join(fixtures, 'assets/a.mp4'))))
    await shell.locator('.job').click()
    await button('返回网页').click()
    await button('用内置播放器预译').waitFor()
    assert.deepEqual(await guest(`Array.from(document.querySelectorAll('video'), v => [v.paused, Math.round(v.currentTime), v.playbackRate])`), [[true,36,2]])
    await shell.evaluate(() => { window.browser.send({ action: 'player' }); window.browser.send({ action: 'player' }) })
    await button('用内置播放器预译').waitFor()
    assert.equal(await guest('document.querySelectorAll("video").length'), 1)
    await button('用内置播放器预译').click()
    await button('返回网页').waitFor()
    await guest(`document.querySelectorAll('video')[1].dispatchEvent(new Event('error'))`)
    await button('用内置播放器预译').waitFor()
    assert.deepEqual(await guest(`Array.from(document.querySelectorAll('video'), v => [v.paused, Math.round(v.currentTime), v.playbackRate])`), [[true,36,2]])
    console.log('PASS: player handoff, single playback, seek, pause, return, cancellation and error recovery')
    await guest('document.querySelector("video").currentTime = 0; document.querySelector("video").playbackRate = 1')
  }
  if (process.argv.includes('--live') && !speech) {
    assert.equal(await guest('document.querySelector("video").textTracks.length'), 0)
    await button('停止翻译').click()
    // Playwright normally keeps the guest focused even when the toolbar receives focus.
    const currentUrl = await field.inputValue()
    const page = app.context().pages().find(p => p.url() === currentUrl)
    const cdp = await app.context().newCDPSession(page)
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false })
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]
      win.focus()
      win.contentView.children.find(v => v.getVisible()).webContents.focus()
    })
    await guest(`(async v => {
      window.blurPauses = 0
      window.onblur = () => { if (!v.paused) { v.pause(); window.blurPauses++ } }
      await v.play()
    })(document.querySelector('video'))`)
    for (const [i, name] of ['翻译字幕', '识别当前声音'].entries()) {
      await button(name).waitFor()
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.focus())
      const time = await guest('document.querySelector("video").currentTime')
      await button(name).click()
      await page.waitForFunction(t => document.querySelector('video').currentTime > t + 0.25, time, {timeout:3000})
      assert.equal(await guest('window.blurPauses'), i + 1)
    }
    await guest(`window.onblur = null; document.querySelector('video').pause()`)
    await status.filter({ hasText: '已暂停采集' }).waitFor()
    await cdp.detach()
    await guest('document.querySelector("video").currentTime = 0')
    console.log('PASS: translation and live capture restored playback after toolbar blur')
    await shell.evaluate(() => window.browser.send({action:'subtitles',mode:'original'}))
    await button('读字幕').waitFor()
    assert.equal(await button('读字幕').isDisabled(), true)
    await button('识别当前声音').waitFor()
    await button('识别当前声音').click()
    await status.filter({ hasText: '播放后自动继续' }).waitFor()
    assert.equal(await button('等待播放').isDisabled(), true)
    assert.equal(await guest('document.querySelector("video").paused'), true)
    await guest('document.querySelector("video").play()')
    await status.filter({ hasText: '字幕可能滞后' }).waitFor()
    assert.equal(await button('实时识别').isDisabled(), true)
    const result = await guest(`(async () => {
      const v = document.querySelector('video')
      const start = performance.now()
      while (performance.now() - start < 14000) {
        const text = v.textTracks[0]?.activeCues?.[0]?.text
        if (text && /\\p{Script=Han}/u.test(text)) return {text, time:v.currentTime, muted:v.muted}
        await new Promise(r => requestAnimationFrame(r))
      }
    })()`)
    console.log('LIVE', result?.time, await status.innerText())
    assert.match(result?.text ?? '', /short lesson|Amazon S3/i)
    assert.match(result.text, /\p{Script=Han}/u)
    assert.equal(result.muted, false)
    for (const preview of [false, true]) {
      const pausedAt = await guest(`(async v => {
        v.pause()
        if (${preview}) {
          const p = document.createElement('video')
          p.id = 'preview'; p.muted = true; p.src = v.currentSrc
          p.style.cssText = 'position:fixed;top:0;left:0;width:120px;height:70px'
          document.body.append(p)
          await p.play()
        }
        return v.currentTime
      })(document.querySelector('video'))`)
      await status.filter({ hasText: '已暂停采集' }).waitFor()
      await shell.waitForTimeout(400)
      assert.deepEqual(await guest(`(v => [v.paused,v.textTracks[0]?.activeCues.length])(document.querySelector('video'))`), [true, 1])
      await guest('document.querySelector("video").play()')
      const resumed = await page.waitForFunction(time => {
        const v = document.querySelector('video')
        const track = v.textTracks[0], cue = track?.activeCues?.[0]
        return track?.mode === 'showing' && cue && cue.startTime >= time - 0.1 && /[a-z]/i.test(cue.text.split('\n')[0]) &&
          /\p{Script=Han}/u.test(cue.text) && {start:cue.startTime, visible:v.currentTime, text:cue.text}
      }, pausedAt, {timeout:14000})
      const next = await resumed.jsonValue()
      assert.notEqual(next.text, result.text)
      console.log('LIVE resumed', { preview, pausedAt, start:next.start, visible:next.visible })
      if (preview) await guest('document.querySelector("#preview").remove()')
    }
    if (process.argv.includes('--latency')) {
      const reference = JSON.parse(await readFile(join(fixtures, 'reference/a.json'), 'utf8'))
      const ends = reference.cues.map(row => row.approxSpeechEndMs / 1000)
      assert.equal(ends.length, 12)
      const delays = []
      const runs = []
      for (const rate of [1, 1, 2]) {
        const rows = await guest(`(async () => {
          const v = document.querySelector('video')
          v.pause(); v.playbackRate = ${rate}
          await new Promise(r => { v.addEventListener('seeked', r, {once:true}); v.currentTime = 0 })
          await v.play()
          const rows = [], seen = new Set(), start = performance.now()
          while (!v.ended && performance.now() - start < 70000) {
            const cue = v.textTracks[0]?.activeCues?.[0]
            if (cue && !seen.has(cue) && /\\p{Script=Han}/u.test(cue.text)) {
              seen.add(cue)
              rows.push({ start:cue.startTime, visible:v.currentTime, text:cue.text })
            }
            await new Promise(r => requestAnimationFrame(r))
          }
          return rows
        })()`)
        const times = ends.map((end, i) => {
          const hit = rows.find(row => row.start >= i * 5 && row.start < (i + 1) * 5)
          return hit ? Math.round((hit.visible - end) * 1000 / rate) : null
        })
        runs.push({rate, rows, times})
        console.log('LIVE reference end → visible Chinese (ms)', rate, times, 'rows', rows.length)
        if (rate === 1) delays.push(...times.filter(t => t !== null))
      }
      delays.sort((a,b) => a-b)
      const summary = { n: delays.length, expected: 24, median: delays[Math.ceil(delays.length / 2)-1], p95: delays.length >= 20 ? delays[Math.ceil(delays.length * 0.95)-1] : null }
      console.log('LIVE 1x', summary)
      await writeFile(`${evidence}/live-${Date.now()}.json`, JSON.stringify({ model, summary, runs }, null, 2))
      assert.equal(delays.length, 24)
      for (const run of runs) {
        assert.equal(run.rows.length, ends.length, `${run.rate}× live cue count`)
        assert.ok(run.times.every(t => t !== null), `${run.rate}× missed a reference cue`)
      }
    }
    await guest('document.querySelector("video").pause()')
    await status.filter({ hasText: '已暂停采集' }).waitFor()
    await guest('document.querySelector("video").currentTime = 1')
    await status.filter({ hasText: '0:01' }).waitFor()
    assert.equal(await guest('document.querySelector("video").textTracks[0].cues.length'), 0)
    await guest(`(async () => {
      const v = document.querySelector('video'), canvas = document.createElement('canvas')
      v.srcObject = canvas.captureStream(10)
      canvas.getContext('2d').fillRect(0,0,100,100)
      await v.play()
    })()`)
    await button('识别当前声音').waitFor()
    await button('识别当前声音').click()
    await status.filter({ hasText: '无法单独读取声音' }).waitFor()
    assert.equal(await guest('document.querySelector("video").paused'), false)
    console.log('PASS: source change revoked capture, unsupported stream stayed playable')
  }
  await button('停止翻译').click()
  await button('后退').click()
  await status.filter({ hasText: '1 条字幕轨' }).waitFor()
  await button('前进').click()
  await status.filter({ hasText: '无字幕轨' }).waitFor()
  await shell.locator('.selected button:last-child').click()
  await status.filter({ hasText: '1 条字幕轨' }).waitFor()
  assert.equal(await guest('document.querySelector("video").currentSrc.endsWith("/b.mp4")'), true)
  console.log('PASS: guest isolation, playback, seek, rate, swap, fullscreen, late track, tabs, navigation')

  if (process.argv.includes('--public')) {
    for (const url of ['https://www.youtube.com/watch?v=aqz-KE-bpKQ', 'https://aws.amazon.com/architecture/back-to-basics/']) {
      const host = new URL(url).hostname
      let deadline
      try {
        await button('新建标签页').click()
        await visit(url)
        await shell.locator('.selected button').first().filter({ hasNotText: '新标签页' }).waitFor()
        await Promise.race([
          shell.locator('.address:not(.loading)').waitFor({ timeout: 30000 }),
          shell.locator('.media.found').waitFor({ timeout: 30000 })
        ])
        if (await shell.locator('.error').count()) throw new Error('navigation failed')
        const probe = guest(`(async () => {
          const video = document.querySelector('video')
          const details = { host: location.hostname, frames: document.querySelectorAll('iframe').length, video: !!video }
          if (!video) return details
          video.scrollIntoView({block:'center'})
          const start = video.currentTime
          await Promise.race([video.play().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5000))])
          await new Promise(resolve => setTimeout(resolve, 2000))
          return { ...details, progressed: video.currentTime > start, tracks: video.textTracks.length }
        })()`)
        const result = await Promise.race([probe, new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error('page probe timed out')), 15000)
        })])
        console.log('PUBLIC', host, result)
      } catch (error) {
        console.log('PUBLIC BLOCKED', host, error.message.split('\n')[0])
      } finally {
        clearTimeout(deadline)
        await shell.locator('.selected button:last-child').click()
      }
    }
  }
} finally {
  if (server.exitCode === null && server.signalCode === null) server.kill()
  await app?.close()
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
}
