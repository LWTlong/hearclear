import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { writeFile } from 'node:fs/promises'

export async function checkSpeech({ app, shell, guest, button, status, visit, base, fixtures, evidence }) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, resolve(fixtures, 'assets/a.mp4'))
  const video = script => guest(`(async v => {${script}})(document.querySelector('video'))`)
  const label = shell.locator('.translation span')
  const seek = async (time, phrase) => {
    const result = await video(`
      v.pause()
      await new Promise(resolve => { v.addEventListener('seeked', resolve, {once:true}); v.currentTime = ${time} })
      const start = performance.now()
      while (performance.now() - start < 9500) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        const cues = Array.from(v.textTracks).filter(t => t.mode === 'showing').flatMap(t => Array.from(t.activeCues ?? []))
        if (cues.length === 1 && !/\\p{Script=Han}/u.test(cues[0].text) && ${phrase}.test(cues[0].text)) continue
        if (cues.length) return cues.map(c => ({ start: c.startTime, end: c.endTime, text: c.text }))
      }
      return []`)
    assert.equal(result.length, 1, `expected one active cue at ${time}s`)
    assert.match(result[0].text, phrase)
    assert.match(result[0].text, /\p{Script=Han}/u)
    assert.ok(Math.abs(result[0].start - (time - 0.4)) < 0.4, 'cue alignment')
    return [result[0].start, result[0].end]
  }
  for (const kind of ['local', 'audio', 'mixed', 'hls']) {
    if (kind === 'local') await button('打开本地视频').click()
    else {
      await button('新建标签页').click()
      await visit(`${base}/watch?mode=${kind}`)
    }
    await status.filter({ hasText: '无字幕轨' }).waitFor()
    assert.equal(await video('return v.textTracks.length'), 0)
    await video('await v.play()')
    const start = performance.now()
    await button('翻译字幕').click()
    await button('立即播放').waitFor()
    await label.filter({ hasText: /双语|失败|无字幕/ }).waitFor({ timeout: 11000 })
    assert.equal(await label.innerText(), '双语')
    const first = Math.round(performance.now() - start)
    assert.ok(first <= 10000)
    const clock = await video(`
      const points = []
      const started = performance.now()
      while (performance.now() - started < 16000) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        const track = Array.from(v.textTracks).find(t => t.mode === 'showing')
        const cues = Array.from(track?.cues ?? []).filter(c => /\\p{Script=Han}/u.test(c.text))
        if (v.currentTime >= [1,5,10][points.length]) {
          points.push({ time: +v.currentTime.toFixed(2), count: cues.length, last: cues.at(-1)?.startTime,
            active: !!track?.activeCues?.length })
          if (points.length === 3) break
        }
      }
      v.pause()
      return points`)
    console.log(kind, { first, clock, ahead: await status.innerText() })
    assert.ok(clock[0]?.active && clock[2]?.last >= 20 && clock[2].time < 10.5)
    assert.match(await status.innerText(), /CUDA|CPU/)
    const beginning = await seek(1, /short lesson/i)
    const middle = await seek(36, /closed on Sundays/i)
    if (kind === 'local') {
      for (let i = 0; i < 20; i++) {
        if (i % 2) await seek(36, /closed on Sundays/i)
        else await seek(6, /Amazon S3/i)
      }
      await seek(6, /Amazon S3/i)
      await button('切换到原文').click()
      await label.filter({ hasText: '原文' }).waitFor()
      assert.doesNotMatch(await video('return v.textTracks[0].activeCues[0].text'), /\p{Script=Han}/u)
      await button('切换到双语').click()
      await label.filter({ hasText: '双语' }).waitFor()
      assert.match(await video('return v.textTracks[0].activeCues[0].text'), /\p{Script=Han}/u)
      await video('v.playbackRate = 2; await v.play()')
      await status.filter({ hasText: '0:11' }).waitFor()
      assert.match(await video('v.pause(); return v.textTracks[0].activeCues[0]?.text'), /access token/i)
      await video('await v.requestFullscreen(); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const shot = await app.evaluate(async ({ BrowserWindow }) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children.find(child => child.getVisible())
        return (await view.webContents.capturePage()).toPNG().toString('base64')
      })
      await writeFile(`${evidence}/speech.png`, Buffer.from(shot, 'base64'))
      await guest('document.exitFullscreen()')
    }
    const end = await seek(56, /end of the lesson/i)
    console.log(kind, { beginning, middle, end })
    if (kind === 'mixed') {
      await guest('document.querySelector("#swap").click()')
      await status.filter({ hasText: '1 条字幕轨' }).waitFor()
      await seek(6, /buy a ticket/i)
      assert.doesNotMatch(await status.innerText(), /CUDA|CPU/)
    }
    await button('停止翻译').click()
    await button('翻译字幕').waitFor()
    if (kind === 'audio') {
      await video('v.currentTime = 0; await v.play()')
      await button('翻译字幕').click()
      await button('立即播放').click()
      await video('v.pause()')
      await label.filter({ hasText: '双语' }).waitFor()
      assert.ok(await video('return v.paused'), 'manual pause must survive the first result')
      await button('停止翻译').click()
    }
    await shell.locator('.selected button:last-child').click()
    await shell.getByRole('heading', { name: 'HearClear' }).waitFor()
  }
}
