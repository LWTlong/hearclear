import { _electron } from 'playwright-core'
import executablePath from 'electron'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

// --verify may reopen a closed test profile. Never accept paths to daily browser data.
export async function launch() {
  const verify = process.argv.includes('--verify')
  const name = process.argv.find(a=>a.startsWith('--profile='))?.slice(10)
  if (name != null && (!verify || !/^hc-watch-[a-z0-9]{6}$/i.test(name))) throw Error('Invalid test profile')
  const dir = name ? join(tmpdir(),name) : await mkdtemp(join(tmpdir(), 'hc-watch-'))
  if (name && !(await lstat(dir)).isDirectory()) throw Error('Invalid test profile')
  const packaged = process.env.HEARCLEAR_EXE
  const app = await _electron.launch({ executablePath: packaged || executablePath,
    args: [`--user-data-dir=${dir}`, ...(packaged ? [] : ['.'])] })
  const shell = await app.firstWindow()
  const button = name => shell.getByRole('button', { name, exact: true })
  await button('网页浏览').click()
  const run = code => app.evaluate(({ BrowserWindow }, code) => {
    const wc = BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.getVisible()).webContents
    const page = new URL(wc.getURL())
    if (page.origin !== 'https://www.youtube.com' || page.pathname !== '/watch') return
    wc.setAudioMuted(true)
    return wc.executeJavaScript(`(()=>{const p=document.querySelector('#movie_player'),v=p?.querySelector('video.html5-main-video')??p?.querySelector('video'),r=p?.getPlayerResponse?.(),s=document.querySelector('transcript-segment-view-model,ytd-transcript-segment-renderer');${code}})()`, true)
  }, code)
  async function open(id, start = 0) {
    if (!/^[\w-]{11}$/.test(id) || !Number.isSafeInteger(start) || start < 0 || start > 86400) throw Error('Invalid video')
    const field = shell.getByLabel('地址栏', { exact:true })
    await field.fill('https://www.youtube.com/watch?v=' + id + (start ? `&t=${start}s` : ''))
    await field.press('Enter')
    for (let i=0; i<150; i++) {
      await delay(300)
      const state = await run(`if(new URL(location.href).searchParams.get('v')!=='${id}')return
        const status=r?.playabilityStatus?.status
        if(status && status!=='OK')return {status}
        if(r?.videoDetails?.videoId==='${id}' && !p.classList.contains('ad-showing') && v?.readyState>=2)
          return {status,duration:v.duration,cc:p.querySelector('.ytp-subtitles-button')?.ariaPressed,tracks:r.captions?.playerCaptionsTracklistRenderer?.captionTracks?.length,audio:p.getAvailableAudioTracks?.()?.length,login:!!window.ytcfg?.get?.('LOGGED_IN')}`).catch(()=>null)
      if (state?.status === 'OK' || (state?.status && i >= 35)) return state
    }
    return { status: 'PLAYER_TIMEOUT' }
  }
  async function close() {
    if (!shell.isClosed()) await app.close()
    if (!verify && !name) await rm(dir, {recursive:true,force:true,maxRetries:5})
  }
  return { app, shell, run, button, open, close }
}
