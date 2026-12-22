import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { freemem, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

process.loadEnvFile('.env.local')
const packaged = process.env.HEARCLEAR_EXE
const gpu = process.argv.includes('--gpu')
const work = await mkdtemp(join(tmpdir(), 'hc-comfy-studio-test-'))
const evidence = resolve(process.env.HEARCLEAR_COMFY_EVIDENCE ?? 'artifacts/evidence/comfy-studio')
const filePrefix = gpu ? 'native-wan21-smoke' : 'native-canvas-smoke'
const workspace = join(work, 'profile', 'comfy-studio')
const graph = gpu ? {
  '1': { class_type: 'CLIPLoader', inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan', device: 'default' } },
  '2': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 0], text: 'A barn owl spreads its wings and flies across a forest clearing, hand drawn animation' } },
  '3': { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 0], text: 'static, black screen, watermark, text, distorted anatomy' } },
  '4': { class_type: 'UNETLoader', inputs: { unet_name: 'wan2.1_t2v_1.3B_fp16.safetensors', weight_dtype: 'default' } },
  '5': { class_type: 'ModelSamplingSD3', inputs: { model: ['4', 0], shift: 8 } },
  '6': { class_type: 'EmptyHunyuanLatentVideo', inputs: { width: 384, height: 224, length: 33, batch_size: 1 } },
  '7': { class_type: 'KSampler', inputs: { model: ['5', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['6', 0], seed: 5912307, steps: 12, cfg: 6, sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1 } },
  '8': { class_type: 'VAELoader', inputs: { vae_name: 'wan_2.1_vae.safetensors' } },
  '9': { class_type: 'VAEDecodeTiled', inputs: { samples: ['7', 0], vae: ['8', 0], tile_size: 256, overlap: 64, temporal_size: 24, temporal_overlap: 8 } },
  '10': { class_type: 'CreateVideo', inputs: { images: ['9', 0], fps: 16, chroma_subsampling: '420' } },
  '11': { class_type: 'SaveVideo', inputs: { video: ['10', 0], filename_prefix: filePrefix, format: 'mp4', 'format.codec': 'h264' } }
} : {
  '1': { class_type: 'EmptyImage', inputs: { width: 128, height: 96, batch_size: 1, color: 5679532 } },
  '2': { class_type: 'SaveImage', inputs: { images: ['1', 0], filename_prefix: filePrefix } }
}

let remoteRequests = 0
const other = createServer((_request, response) => { ++remoteRequests; response.writeHead(204).end() })
other.listen(0, '127.0.0.1')
await once(other, 'listening')
let app, monitor
try {
  await mkdir(evidence, { recursive: true })
  app = await electron.launch({ executablePath: packaged || executablePath,
    args: [`--user-data-dir=${join(work, 'profile')}`, ...(packaged ? [] : ['.'])] })
  const home = await app.firstWindow()
  const open = home.getByRole('button', { name: '打开 ComfyUI' })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(800, 500))
  assert.equal(await home.getByLabel('资源档').inputValue(), 'compact')
  assert.ok(await home.locator('.studio').evaluate(el => el.scrollWidth <= el.clientWidth))

  async function enter() {
    const found = app.context().waitForEvent('page', { predicate: page => page !== home, timeout: 95_000 })
    const [native] = await Promise.all([found, open.click()])
    await native.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/)
    await native.locator('canvas').first().waitFor({ timeout: 30_000 })
    await native.waitForFunction(() => !!window.app?.graph && typeof window.app.loadApiJson === 'function')
    await home.locator('.studio-shell[data-phase="ready"]').waitFor()
    return native
  }

  const native = await enter()
  const origin = new URL(native.url()).origin
  assert.equal((await fetch(origin)).status, 403)
  assert.equal((await fetch(origin + '/ws')).status, 403)
  assert.deepEqual(await native.evaluate(() => [typeof window.require, typeof window.browser]), ['undefined', 'undefined'])
  assert.equal(await native.evaluate(async url => fetch(url, { mode: 'no-cors' }).then(() => true, () => false), `http://127.0.0.1:${other.address().port}/`), false)
  assert.equal(remoteRequests, 0)
  const socketStatus = await native.evaluate(() => new Promise((resolve, reject) => {
    const socket = new WebSocket(location.origin.replace(/^http:/, 'ws:') + '/ws')
    const timer = setTimeout(() => { socket.close(); reject(Error('Native queue WebSocket timed out')) }, 4000)
    socket.addEventListener('message', event => {
      clearTimeout(timer)
      socket.close()
      resolve(JSON.parse(event.data).type)
    }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(Error('Native queue WebSocket failed')) }, { once: true })
  }))
  assert.equal(socketStatus, 'status')
  const queue = await native.evaluate(() => fetch('/hearclear/status').then(response => response.json()))
  assert.equal(queue.running, 0)
  assert.equal(queue.pending, 0)
  assert.ok(queue.commitFree > 0)
  const known = await native.evaluate(() => fetch('/api/object_info/MiniMaxH3ReferenceToVideo').then(response => response.json()))
  assert.ok(known.MiniMaxH3ReferenceToVideo)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 820))
  await native.keyboard.press('Escape')
  const workflowSidebar = native.getByRole('button', { name: /^(Workflows|工作流)(?:$|\s|[（(])/i }).first()
  await workflowSidebar.click()
  await native.getByText('HearClear H3 - 分阶段参考生成', { exact: false }).last().dblclick()
  await native.waitForFunction(() => window.app.graph._nodes.some(node => node.type === 'HearClearH3Decode'))
  const templatePrompt = await native.evaluate(async () => (await window.app.graphToPrompt()).output)
  const templateNodes = Object.values(templatePrompt)
  assert.deepEqual(templateNodes.filter(node => node.class_type.startsWith('HearClearH3')).map(node => node.class_type),
    ['HearClearH3PrepareVideo', 'HearClearH3Condition', 'HearClearH3Sample', 'HearClearH3Decode'])
  const [components] = Object.entries(templatePrompt).find(([, node]) => node.class_type === 'HearClearH3PrepareVideo')
  assert.deepEqual(templateNodes.find(node => node.class_type === 'HearClearH3Condition').inputs.video, [components, 0])
  assert.deepEqual(templateNodes.find(node => node.class_type === 'HearClearH3Condition').inputs.source_fps, [components, 2])
  assert.deepEqual(templateNodes.find(node => node.class_type === 'CreateVideo').inputs.audio, [components, 1])
  await native.getByText('HearClear - 拼接视频片段', { exact: false }).last().dblclick()
  await native.waitForFunction(() => window.app.graph._nodes.some(node => node.type === 'ConcatenateVideo'))
  const stitchPrompt = await native.evaluate(async () => (await window.app.graphToPrompt()).output)
  const [joinId, joinNode] = Object.entries(stitchPrompt).find(([, node]) => node.class_type === 'ConcatenateVideo')
  const stitchSources = [stitchPrompt[joinNode.inputs['videos.video0'][0]], stitchPrompt[joinNode.inputs['videos.video1'][0]]]
  assert.deepEqual(stitchSources.map(node => node.class_type), ['LoadVideo', 'LoadVideo'])
  assert.notEqual(joinNode.inputs['videos.video0'][0], joinNode.inputs['videos.video1'][0])
  assert.equal(stitchPrompt[joinNode.inputs.complete_audio[0]].class_type, 'LoadAudio')
  assert.deepEqual(Object.values(stitchPrompt).find(node => node.class_type === 'SaveVideo').inputs.video, [joinId, 0])
  await workflowSidebar.click()
  await home.getByRole('button', { name: '释放模型' }).click()
  await home.getByText('已请求释放闲置模型').waitFor()
  const savedGraph = await native.evaluate(async input => {
    await window.app.loadApiJson(input, 'HearClear-local-test.json')
    const { workflow } = await window.app.graphToPrompt()
    const serialized = JSON.stringify(workflow)
    const saved = await fetch('/api/userdata/workflows%2FHearClear-local-test.json', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: serialized
    })
    if (!saved.ok) throw Error(`Workflow save returned ${saved.status}`)
    return JSON.parse(serialized)
  }, graph)
  assert.ok(savedGraph.nodes.length >= Object.keys(graph).length)
  await native.screenshot({ path: join(evidence, gpu ? 'native-canvas-gpu.png' : 'native-canvas.png') })

  const sampleGpu = () => Number(execFileSync(join(process.env.SystemRoot, 'System32/nvidia-smi.exe'),
    ['-i', '0', '--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', timeout: 1500, windowsHide: true }).trim())
  const baseline = gpu ? sampleGpu() : 0
  let peak = baseline
  if (gpu) monitor = setInterval(() => { try { peak = Math.max(peak, sampleGpu()) } catch { /* Telemetry can be temporarily unavailable. */ } }, 1000)
  const queued = native.waitForResponse(response => /\/api\/prompt$/.test(response.url()) && response.request().method() === 'POST')
  await native.getByRole('button', { name: /^(运行|Run|Queue Prompt)$/ }).first().click()
  const accepted = await queued
  assert.equal(accepted.status(), 200, await accepted.text())
  const { prompt_id: job } = await accepted.json()
  const started = Date.now()
  const deadline = started + 240_000
  let minRamMiB = Math.floor(freemem() / 1024 ** 2)
  let minCommitMiB = queue.commitFree
  let result
  try {
    while (!result?.status?.status_str && Date.now() < deadline) {
      const [history, resources] = await native.evaluate(id => Promise.all([
        fetch(`/api/history/${id}`).then(response => response.json()),
        fetch('/hearclear/status').then(response => response.json())
      ]), job)
      result = history[job]
      minRamMiB = Math.min(minRamMiB, Math.floor(freemem() / 1024 ** 2))
      minCommitMiB = Math.min(minCommitMiB, resources.commitFree ?? minCommitMiB)
      if (!result?.status?.status_str) await delay(700)
    }
  } catch (error) {
    const failure = home.locator('.studio-shell[data-phase="failed"] .studio-status p')
    await failure.waitFor({ timeout: 3000 }).catch(() => {})
    if (await failure.isVisible().catch(() => false)) throw Error(await failure.innerText(), { cause: error })
    throw error
  }
  assert.equal(result?.status?.status_str, 'success', JSON.stringify(result?.status ?? { missingCompletedJob: job }))
  const elapsedSeconds = Math.round((Date.now() - started) / 1000)
  const outputs = await readdir(join(workspace, 'output'))
  const filename = outputs.find(name => name.startsWith(filePrefix) && name.endsWith(gpu ? '.mp4' : '.png'))
  assert.ok(filename, 'The native ComfyUI job must save a media file')
  const media = await readFile(join(workspace, 'output', filename))
  await writeFile(join(evidence, filename), media)
  let gpuBeforeReleaseMiB, gpuAfterReleaseMiB
  if (gpu) {
    assert.equal(media.toString('ascii', 4, 8), 'ftyp')
    const output = join(evidence, filename)
    const decoded = execFileSync(process.env.HEARCLEAR_FFMPEG, ['-v', 'error', '-xerror', '-i', output, '-map', '0:v:0', '-f', 'framemd5', '-'], { encoding: 'utf8' })
    assert.match(decoded, /#dimensions 0: 384x224/)
    const frames = [...decoded.matchAll(/^0,.*?([a-f0-9]{32})\s*$/gm)].map(match => match[1])
    assert.equal(frames.length, 33)
    assert.ok(new Set(frames).size > 24)
    const details = execFileSync(join(dirname(process.env.HEARCLEAR_FFMPEG), 'ffprobe.exe'), ['-v', 'error', '-show_entries', 'stream=codec_name,avg_frame_rate', '-of', 'json', output], { encoding: 'utf8' })
    assert.deepEqual(JSON.parse(details).streams, [{ codec_name: 'h264', avg_frame_rate: '16/1' }])
    assert.ok(peak > baseline + 512, `No CUDA inference seen: ${baseline} -> ${peak} MiB`)
    gpuBeforeReleaseMiB = sampleGpu()
    await home.getByRole('button', { name: '释放模型' }).click()
    await home.getByText('已请求释放闲置模型').waitFor()
    const releaseDeadline = Date.now() + 10_000
    do {
      gpuAfterReleaseMiB = sampleGpu()
      if (gpuAfterReleaseMiB < peak - 512) break
      await delay(500)
    } while (Date.now() < releaseDeadline)
    assert.ok(gpuAfterReleaseMiB < peak - 512, `GPU memory remained high after release: ${gpuAfterReleaseMiB} vs ${peak} MiB`)
    assert.equal(await native.evaluate(() => fetch('/hearclear/status').then(response => response.status)), 200)
  } else assert.equal(media.toString('ascii', 1, 4), 'PNG')
  await home.getByRole('button', { name: '返回工作台' }).click()
  await open.waitFor()
  clearInterval(monitor)
  await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(2500) }))
  if (gpu) {
    const after = sampleGpu()
    assert.ok(after < peak - 512, `GPU memory remained high: ${after} vs ${peak} MiB`)
    console.log(JSON.stringify({ elapsedSeconds, gpuBaselineMiB: baseline, gpuPeakMiB: peak, gpuBeforeReleaseMiB, gpuAfterReleaseMiB, gpuAfterExitMiB: after, minRamMiB, minCommitMiB, filename }))
  }
  const reopened = await enter()
  assert.equal(new URL(reopened.url()).origin, origin)
  const retained = await reopened.evaluate(() => fetch('/api/userdata/workflows%2FHearClear-local-test.json').then(response => response.json()))
  assert.deepEqual(retained, savedGraph)
  assert.ok((await readdir(join(workspace, 'output'))).includes(filename))
  if (gpu) {
    const cancelGraph = structuredClone(graph)
    cancelGraph['7'].inputs.steps = 60
    cancelGraph['11'].inputs.filename_prefix = 'cancelled-wan21'
    await reopened.evaluate(input => window.app.loadApiJson(input, 'HearClear-cancel-test.json'), cancelGraph)
    const queuedAgain = reopened.waitForResponse(response => /\/api\/prompt$/.test(response.url()) && response.request().method() === 'POST')
    await reopened.getByRole('button', { name: /^(运行|Run|Queue Prompt)$/ }).first().click()
    const acceptedAgain = await queuedAgain
    assert.equal(acceptedAgain.status(), 200, await acceptedAgain.text())
    const submitted = Object.values(acceptedAgain.request().postDataJSON().prompt)
    assert.ok(submitted.some(node => node.class_type === 'KSampler' && node.inputs.steps === 60))
    assert.ok(submitted.some(node => node.class_type === 'SaveVideo' && node.inputs.filename_prefix === 'cancelled-wan21'))
    const { prompt_id: cancelJob } = await acceptedAgain.json()
    const runningDeadline = Date.now() + 6000
    let activeJob
    do {
      activeJob = await reopened.evaluate(async id => {
        const state = await fetch('/api/queue').then(response => response.json())
        return state.queue_running.some(entry => entry[1] === id)
      }, cancelJob)
      if (activeJob) break
      await delay(100)
    } while (Date.now() < runningDeadline)
    assert.ok(activeJob, 'The cancellation prompt must reach the running queue')
    await home.getByRole('button', { name: /^(返回工作台|停止并退出)$/ }).click()
    await open.waitFor({ timeout: 15_000 })
    await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(2500) }))
    assert.ok(!(await readdir(join(workspace, 'output'))).some(name => name.startsWith('cancelled-wan21')))
    await enter()
    console.log('PASS: stopped active native render and reopened the workspace')
  }
  await app.close()
  app = undefined
  await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(2500) }))
  console.log('PASS: embedded native canvas, protected loopback, queue, media output, workflow persistence, resource release and app shutdown')
} finally {
  clearInterval(monitor)
  if (app) await app.close()
  await new Promise(resolve => other.close(resolve))
  await rm(work, { recursive: true, force: true, maxRetries: 5 })
}
