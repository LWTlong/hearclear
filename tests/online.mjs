import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

process.loadEnvFile('.env.local')
const dir = await mkdtemp(join(tmpdir(),'hc-media-'))
const asset = resolve(process.env.HEARCLEAR_FIXTURES, 'assets')
const samples = process.env.HEARCLEAR_LANGUAGE_SAMPLES
const mime = { mp4:'video/mp4', m4a:'audio/mp4', m3u8:'application/vnd.apple.mpegurl', mpd:'application/dash+xml', m4s:'audio/mp4', ts:'video/mp2t' }
const requests = []
const server = createServer(async (req,res) => {
  const name = req.url.slice(1).split('?')[0]
  if (name === 'late') return res.writeHead(200,{'Content-Type':'text/html'}).end('<video width="700" controls preload="none" src="a.mp4"></video>')
  if (name === 'whole' || name === 'buffer') return res.writeHead(200,{'Content-Type':'text/html'}).end(`<video width="700" controls src="a.mp4?v=${name}"></video>`)
  if (name === 'previews') return res.writeHead(200,{'Content-Type':'text/html'}).end(`<video width="700" controls src="a.mp4?v=2"></video>
    <video style="display:none" preload="auto"></video><script>
    const [main,preview]=document.querySelectorAll('video');main.addTextTrack('subtitles','Empty','en');
    main.onloadedmetadata=()=>preview.src='b.mp4'</script>`)
  if (name === 'embedded') return res.writeHead(200,{'Content-Type':'text/html'}).end('<iframe width="720" height="460" src="/subtitles"></iframe>')
  if (name === 'subtitles') return res.writeHead(200,{'Content-Type':'text/html','Content-Security-Policy':"media-src 'self'"}).end('<video controls width="650" src="a.mp4"><track kind="subtitles" srclang="en" src="a.vtt" default></video>')
  if (name === 'a.vtt') return res.writeHead(200,{'Content-Type':'text/vtt'}).end(await readFile(join(asset,'a.vtt')))
  if (name === 'cache' || name === 'cachemiss') return res.writeHead(200,{'Content-Type':'text/html'}).end(`<video width="700" controls></video><script type="module">
    const v=document.querySelector('video'); const data=await fetch('a.mp4').then(r=>r.blob())
    for(const name of ['init','variant0','variant1','variant2','variant3','variant4']) await fetch(name+'.m4s?signature=fixture').then(r=>r.arrayBuffer())
    v.src=URL.createObjectURL(data)</script>`)
  if (name === 'hlsmap') return res.writeHead(200,{'Content-Type':'text/html'}).end(`<video width="700" controls></video><script type="module">
    const v=document.querySelector('video'); const data=await fetch('a.mp4').then(r=>r.blob())
    await fetch('master.m3u8'); await fetch('variant.m3u8?v=2'); v.src=URL.createObjectURL(data)</script>`)
  if (name === 'master.m3u8') return res.writeHead(200,{'Content-Type':'application/vnd.apple.mpegurl'}).end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=92000\nvariant.m3u8?v=2\n')
  if (name === 'variant.m3u8') return res.writeHead(200,{'Content-Type':'audio/x-mpegurl'}).end(await readFile(join(dir,name)))
  if (['direct','audio','hls','dash','wrong','diverged','denied'].includes(name)) {
    const hint = {audio:'a.m4a', hls:'audio.m3u8', dash:'stream.mpd', wrong:'wrong.m4a', diverged:'diverged.m4a'}[name]
    const setup = hint ? `const video = document.querySelector('video');
      const data = await fetch('a.mp4').then(r => r.blob());
      await fetch('${hint}', ${hint.endsWith('.m4a') ? `{headers:{Range:'bytes=0-2047'}}` : '{}'});
      video.src = URL.createObjectURL(data)` : `document.querySelector('video').src='a.mp4'`
    res.writeHead(200,{'Content-Type':'text/html'}).end(`<video width="700" controls ${name === 'denied' ? 'controlslist="nodownload"' : ''}></video><script type="module">${setup}</script>`)
    return
  }
  if (!/^[\w-]+\.(?:mp4|m4a|m3u8|mpd|m4s|ts)$/.test(name)) return res.writeHead(404).end()
  requests.push(name)
  try {
    const data = await readFile(samples && name === 'japanese.mp4' ? join(samples, 'ja_jp', 'sample.mp4') :
      join(/\.(mpd|m4s)$|^(wrong|diverged)/.test(name) ? dir : asset, name))
    if (req.url.endsWith('?v=buffer') && !req.headers['user-agent']) return res.writeHead(200,{'Content-Type':'video/mp4','Content-Length':data.length}).end(data)
    const range = req.url.endsWith('?v=whole') ? null : req.headers.range?.match(/bytes=(\d+)-(\d*)/)
    const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || data.length-1),data.length-1)
    const headers = { 'Content-Type': mime[name.split('.').at(-1)], 'Accept-Ranges':'bytes','Content-Length':end-start+1,'Cache-Control':'no-store' }
    if (req.url.endsWith('?signature=fixture')) Object.assign(headers,{'Access-Control-Allow-Origin':'*','Cache-Control':'public, max-age=600',ETag:`"${name}"`})
    if (req.url.endsWith('?v=buffer')) Object.assign(headers,{'Cache-Control':'public, max-age=60',ETag:'"public-clip"'})
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${data.length}`
    res.writeHead(range ? 206 : 200, headers).end(data.subarray(start,end+1))
  } catch { res.writeHead(404).end() }
})
let app
try {
  const ffmpeg = (...args) => execFileSync(process.env.HEARCLEAR_FFMPEG, ['-nostdin','-loglevel','error','-n',...args])
  ffmpeg('-i',join(asset,'a.mp4'),'-map','0:a:0','-c','copy','-seg_duration','5','-f','dash',join(dir,'stream.mpd').replaceAll('\\','/'))
  ffmpeg('-i',join(asset,'a.m4a'),'-c:a','copy','-hls_time','5','-hls_playlist_type','vod','-hls_segment_type','fmp4',
    '-hls_fmp4_init_filename','init.m4s','-f','hls',join(dir,'variant.m3u8').replaceAll('\\','/'))
  ffmpeg('-i',join(asset,'a.m4a'),'-af','areverse','-c:a','aac',join(dir,'wrong.m4a'))
  ffmpeg('-i',join(asset,'a.m4a'),'-af',"volume=enable='gte(t,4)':volume=0",'-c:a','aac',join(dir,'diverged.m4a'))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const packaged = process.env.HEARCLEAR_EXE
  app = await electron.launch({ executablePath:packaged || executablePath, args:[`--user-data-dir=${join(dir,'profile')}`,...(packaged?[]:['.'])], env:{...process.env, HEARCLEAR_FIXTURE_ORIGIN:'', HEARCLEAR_TEST_MEDIA_ORIGIN:'http://127.0.0.1:'+server.address().port} })
  const shell = await app.firstWindow()
  shell.setDefaultTimeout(16000)
  const button = name => shell.getByRole('button',{ name, exact:true })
  await shell.getByRole('button', { name:'网页浏览', exact:true }).click()
  const field = shell.getByLabel('地址栏',{exact:true})
  const guest = script => app.evaluate(({BrowserWindow},code) => BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.executeJavaScript(`(async (v)=>{${code}})(document.querySelector('video'))`,true),script)
  const attached = () => app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.debugger.isAttached())
  for (const mode of ['cachemiss','cache','hlsmap','buffer','direct','late','whole','previews','audio','hls','dash','wrong','diverged','denied']) {
    requests.length = 0
    await field.fill(`http://127.0.0.1:${server.address().port}/${mode}`)
    await field.press('Enter')
    await shell.locator('.media.found').waitFor()
    await button('翻译字幕').click()
    await button('识别当前声音').waitFor()
    if (packaged || mode === 'denied') {
      assert.equal(await shell.locator('.inline').count(),0)
      assert.equal(await button('用内置播放器预译').count(),0)
      console.log(packaged ? 'PASS packaged loopback origin has no prefetch offer' : 'PASS denied source has no prefetch offer')
      break
    }
    const cached = mode.startsWith('cache')
    if (cached) {
      assert.equal(requests.filter(name => name.endsWith('.m4s')).length,6)
      if (mode === 'cachemiss') await app.evaluate(({session}) => session.fromPartition('persist:hearclear-web').clearCache())
    } else assert.equal(requests.some(name => /\.(ts|m4s)$/.test(name)),false)
    if (mode === 'late') {
      assert.equal(await shell.locator('.inline').count(),0)
      await guest('await v.play();v.pause()')
      await button('原页预译').waitFor()
      await guest(`v.setAttribute('controlslist','nodownload')`)
      await button('原页预译').waitFor({state:'detached'})
      await guest(`v.removeAttribute('controlslist')`)
    }
    if (mode === 'whole') {
      await button('原页预译').click()
      await shell.locator('.media').filter({hasText:'预读未通过'}).waitFor()
      await button('字幕记录').click()
      await shell.locator('.progress').filter({hasText:'服务器不支持分段读取'}).waitFor()
      await button('字幕记录').click()
      assert.equal(await guest('return v.paused'),true)
      await button('识别当前声音').waitFor()
      console.log('PASS 200-only media rejected with specific diagnostics, no automatic capture')
      continue
    }
    if (mode === 'buffer') {
      await guest('v.currentTime=1;v.playbackRate=1.5')
      await shell.locator('.media').filter({hasText:'0:01'}).waitFor()
      await button('原页预译').click()
      await button('重新缓冲并预译').waitFor()
      assert.equal(await attached(),false)
    }
    const direct = ['buffer','direct','previews','late'].includes(mode)
    if (mode === 'previews') assert.ok(requests.includes('b.mp4'))
    if (!direct) await guest('await v.play()')
    await button(cached ? '核对缓存并预译' : mode === 'buffer' ? '重新缓冲并预译' : direct ? '原页预译' : '核对音轨并预译').click()
    if (mode === 'cachemiss') {
      await shell.locator('.media').filter({hasText:'预读未通过'}).waitFor()
      assert.equal(requests.filter(name => name.endsWith('.m4s')).length,6)
      console.log('PASS cache miss made zero extra requests')
      continue
    }
    if (mode === 'buffer') await button('重新缓冲并预译').waitFor({state:'detached'})
    if (mode === 'wrong' || mode === 'diverged') {
      await shell.locator('.media').filter({hasText:'预读未通过'}).waitFor()
      assert.equal(await guest('return v.paused'),false)
      if (mode === 'diverged') assert.ok(await guest('return v.currentTime') > 6)
      await button('识别当前声音').waitFor()
      console.log('PASS unrelated same-duration audio rejected, no automatic live capture')
      continue
    }
    await shell.locator('.media').filter({hasText:/已预译|预读未通过/}).waitFor()
    console.log(mode, await shell.locator('.media').innerText(), requests.slice(-8))
    if ((await shell.locator('.media').innerText()).includes('预读未通过')) {
      await button('字幕记录').click()
      console.log(await shell.locator('.check').allTextContents())
    }
    assert.match(await shell.locator('.media').innerText(),/已预译/)
    const result = await guest(`
      const track = Array.from(v.textTracks).find(t=>t.mode==='showing')
      const first = performance.now()
      while(performance.now()-first < 16000) {
        const hit = Array.from(track.cues).find(c=>c.text.includes('access token') && /\\p{Script=Han}/u.test(c.text))
        if(hit){
          const readyAt = v.currentTime
          v.pause(); v.currentTime=11
          await new Promise(r=>v.addEventListener('seeked',r,{once:true}))
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
          return {readyAt, start:hit.startTime, visible:track.activeCues[0]?.text, players:document.querySelectorAll('video').length}
        }
        await new Promise(r=>requestAnimationFrame(r))
      }`)
    assert.equal(result?.players,mode === 'previews' ? 2 : 1)
    assert.ok(result.readyAt < result.start)
    if (mode === 'buffer') {
      assert.ok(Math.abs(result.readyAt - 1) < 0.05)
      assert.equal(await guest('return v.playbackRate'),1.5)
    }
    assert.match(result.visible,/access token.*\p{Script=Han}/su)
    if (mode === 'hlsmap') {
      await button('字幕记录').click()
      await shell.locator('.progress.ready').filter({hasText:/音频已预读 [1-9]\d* 秒/}).waitFor()
      await button('字幕记录').click()
    }
    if (cached) assert.equal(requests.filter(name => name.endsWith('.m4s')).length,6)
    console.log('PASS original player',mode,result)
    await guest(`v.src='b.mp4'; v.load()`)
    await button('识别当前声音').waitFor()
    assert.equal(await guest(`return Array.from(v.textTracks).some(t=>t.cues?.length)`),false)
    assert.equal(await attached(),false)
  }
  await button('识别当前声音').click()
  await guest(`await v.play();document.body.className='html5-video-player';
    const cc=document.createElement('div');cc.className='ytp-caption-window-container';
    cc.innerHTML='<span class="ytp-caption-segment">So, a quick coffee</span>';document.body.append(cc);
    const words=' and a small promise to yourself this morning before we begin the lesson'.split(' ');
    const timer=setInterval(()=>{cc.firstChild.textContent+=' '+words.shift();if(!words.length)clearInterval(timer)},140)`)
  await shell.locator('.translation span').filter({hasText:'逐句翻译'}).waitFor()
  await button('字幕记录').click()
  await shell.locator('.sentences button b').filter({hasText:/\p{Script=Han}/u}).first().waitFor()
  const showing = await guest(`return Array.from(v.textTracks).filter(t=>t.mode==='showing').flatMap(t=>Array.from(t.activeCues,c=>c.text))`)
  assert.equal(showing.length,1)
  assert.match(showing[0],/\p{Script=Han}/u)
  assert.doesNotMatch(showing[0],/quick coffee/)
  await button('字幕记录').click()
  await guest(`v.pause();document.querySelector('.ytp-caption-window-container').remove()`)
  console.log('PASS late rolling player captions replace live recognition and show only the Chinese translation')
  await button('停止翻译').click()
  await guest(`document.body.className='plyr'; v.currentTime=2;
    const container=document.createElement('div');container.className='plyr__captions';
    const line=document.createElement('span');line.className='plyr__caption';line.textContent='Welcome to this English class.';
    container.append(line); document.body.append(container)`)
  await shell.locator('.media').filter({hasText:'0:02'}).waitFor()
  await button('翻译字幕').click()
  await shell.locator('.translation span').filter({hasText:'逐句翻译'}).waitFor()
  const active = await guest(`const start=performance.now();while(performance.now()-start<5000){const text=v.textTracks[0]?.activeCues?.[0]?.text;if(text)return text;await new Promise(r=>requestAnimationFrame(r))}`)
  assert.match(active,/\p{Script=Han}/u)
  await guest(`document.querySelector('.plyr__caption').remove(); v.currentTime=20`)
  await shell.locator('.media').filter({hasText:'0:20'}).waitFor()
  assert.equal(await guest('return v.textTracks[0]?.activeCues?.length ?? 0'),0)
  console.log('PASS: visible custom player caption translation and seek reset')
  await field.fill(`http://127.0.0.1:${server.address().port}/embedded`)
  await field.press('Enter')
  await shell.locator('.media').filter({hasText:'1 条字幕轨'}).waitFor()
  await guest('const inner = document.querySelector("iframe").contentDocument.querySelector("video"); inner.currentTime = 6')
  await shell.locator('.media').filter({hasText:'0:06'}).waitFor()
  for (let i=0; i<2; i++) {
    await button('翻译字幕').click()
    await shell.locator('.translation span').filter({hasText:'双语'}).waitFor()
    const rows = await guest('return Array.from(document.querySelector("iframe").contentDocument.querySelector("video").textTracks).filter(t=>t.mode==="showing").map(t=>t.activeCues[0]?.text)')
    assert.equal(rows.length,1)
    assert.match(rows[0],/Amazon S3.*\p{Script=Han}/su)
    await button('停止翻译').click()
  }
  console.log('PASS: embedded video, restrictive media CSP, restart without duplicate tracks')
  await button('翻译字幕').waitFor()
  await guest(`const v2 = document.querySelector('iframe').contentDocument.querySelector('video')
    const zh = v2.addTextTrack('subtitles','中文','zh-Hans')
    zh.mode='hidden'; zh.addCue(new VTTCue(5.6,8.666,'网页自带中文字幕轨'))`)
  await button('翻译字幕').click()
  await shell.locator('.translation span').filter({hasText:'双语'}).waitFor()
  const pair = await guest(`return Array.from(document.querySelector('iframe').contentDocument.querySelector('video').textTracks).find(t=>t.mode==='showing').activeCues[0]?.text`)
  assert.match(pair,/Amazon S3.*网页自带中文字幕轨/s)
  console.log('PASS: existing aligned Chinese and English tracks shown together')
  await button('停止翻译').click()
  await guest(`const video=document.querySelector('iframe').contentDocument.querySelector('video');
    const zh=Array.from(video.textTracks).find(t=>t.language==='zh-Hans' && t.cues?.length);zh.removeCue(zh.cues[0])`)
  await button('翻译字幕').click()
  await shell.locator('.translation span').filter({hasText:'双语'}).waitFor()
  const translated = await guest(`return Array.from(document.querySelector('iframe').contentDocument.querySelector('video').textTracks).find(t=>t.mode==='showing').activeCues[0]?.text`)
  assert.match(translated,/Amazon S3.*\p{Script=Han}/su)
  assert.doesNotMatch(translated,/网页自带/)
  await shell.locator('.media').filter({hasText:/已预译 [1-9]\d* 句/}).waitFor()
  console.log('PASS empty Chinese track does not mask readable English subtitles')
  if (samples) {
    await field.fill(`http://127.0.0.1:${server.address().port}/direct`)
    await field.press('Enter')
    await button('翻译字幕').waitFor()
    await app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].contentView.children[0].webContents.setAudioMuted(true))
    await guest(`v.src=URL.createObjectURL(await fetch('japanese.mp4').then(r=>r.blob()))
      v.addTextTrack('subtitles','Empty','en').mode='hidden'
      await new Promise(r=>v.addEventListener('canplay',r,{once:true}))`)
    await button('翻译字幕').click()
    await button('识别当前声音').waitFor()
    const language = shell.getByLabel('视频原声语言')
    assert.equal(await language.inputValue(),'auto')
    await button('识别当前声音').click()
    await button('等待播放').waitFor()
    const japanese = async () => guest(`const start=performance.now()
      while(performance.now()-start<18000){
        const cue=Array.from(v.textTracks).find(t=>t.mode==='showing')?.activeCues?.[0]
        if(cue && /[ぁ-ヿ]/.test(cue.text.split('\\n')[0]) && /\\p{Script=Han}/u.test(cue.text.split('\\n')[1]??''))
          return {start:cue.startTime,visible:v.currentTime}
        await new Promise(r=>requestAnimationFrame(r))
      }`)
    await guest('await v.play()')
    const auto = await japanese()
    assert.ok(auto, 'automatic mode must show Japanese and Chinese')
    await guest('v.pause()')
    await button('等待播放').waitFor()
    await language.selectOption('en')
    assert.equal(await guest('return v.paused'),true)
    await guest('await v.play()')
    await button('实时识别').waitFor()
    await language.selectOption('ja')
    await shell.waitForTimeout(300)
    assert.equal(await guest('return v.paused'),false)
    const fixed = await japanese()
    assert.ok(fixed && fixed.start > auto.start, 'switching to Japanese must produce a new bilingual cue without restarting')
    assert.equal(await language.inputValue(),'ja')
    console.log('PASS live Japanese with an empty subtitle track, automatic and switched during playback', {auto, fixed})
    await guest(`v.controls=false; document.body.className='plyr'; v.pause()
      const style=document.createElement('style');style.textContent='video::cue{color:transparent!important}';document.head.append(style)`)
    await button('等待播放').waitFor()
    await button('字幕记录').click()
    await shell.locator('.progress').filter({hasText:'仅实时识别 · 未预读'}).waitFor()
    // The shell hides before the guest receives fullscreenchange and completes layout.
    const overlay = full => guest(`const deadline=performance.now()+2000
      do {
        await new Promise(r=>requestAnimationFrame(r))
        const layer=(document.fullscreenElement??document.documentElement).querySelector(':scope > div')
        const r=layer?.getBoundingClientRect(), b=v.getBoundingClientRect()
        if (!!document.fullscreenElement===${full} && r && r.height>0 && r.top>b.top && r.bottom<b.bottom && r.left>=b.left && r.right<=b.right &&
          getComputedStyle(layer).pointerEvents==='none' && Array.from(v.textTracks).some(t=>t.mode==='hidden' && t.activeCues?.[0]?.text.includes('<b>'))) return true
      } while(performance.now()<deadline)
      return false`)
    assert.ok(await overlay(false))
    await guest('await document.body.requestFullscreen()')
    await field.waitFor({state:'hidden'})
    assert.ok(await overlay(true))
    await guest('await document.exitFullscreen()')
    await field.waitFor()
    await guest('v.currentTime=35')
    await shell.locator('.media').filter({hasText:'0:35'}).waitFor()
    assert.equal(await guest(`return !!document.querySelector('html > div')`),false)
    await button('停止翻译').click()
    console.log('PASS custom video overlay retained on pause, followed fullscreen, cleared after seek')
  }
} finally {
  await app?.close()
  server.close(); server.closeAllConnections()
  await rm(dir,{recursive:true,force:true,maxRetries:3})
}
