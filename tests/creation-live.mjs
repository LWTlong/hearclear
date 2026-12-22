// node tests/creation-live.mjs --source sample.mp4 [--photo actor.jpg] [--cpu] [--landscape] [--detail]
import { parseArgs, parseEnv } from 'node:util'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { assetShelf, createClip } from '../src/main/creation.mts'

const { values } = parseArgs({ options: {
  source: { type: 'string' }, photo: { type: 'string' }, start: { type: 'string', default: '0' },
  cpu: { type: 'boolean' }, detail: { type: 'boolean' }, landscape: { type: 'boolean' },
  prompt: { type: 'string', default: 'A full-body shot of the reference character performing the choreography, daylight.' }
} })
if (!values.source) throw Error('请用 --source 提供本地单人动作样片。指定 --photo 后会继续生成视频。')
const config = parseEnv(await readFile('.env.local', 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error
  return ''
}))
const home = process.env.HEARCLEAR_COMFY_HOME ?? config.HEARCLEAR_COMFY_HOME
if (!home) throw Error('请配置 HEARCLEAR_COMFY_HOME。')
const paths = { engine: join(home, 'ComfyUI'), python: join(home, 'python_embeded', 'python.exe'),
  worker: resolve('resources/hearclear_director.py') }
const shelf = assetShelf()
const source = await shelf.select('source', resolve(values.source))
const photo = values.photo && await shelf.select('photo', resolve(values.photo))
const controller = new AbortController()
process.once('SIGINT', () => controller.abort())
const results = resolve('artifacts/evidence')
await mkdir(results, { recursive: true })
const dir = await mkdtemp(join(results, 'creation-'))
let previous = ''
const log = state => {
  const line = [state.phase, state.shot ?? 0, state.step ?? 0].join(' ')
  if (previous === line) return
  previous = line
  console.log(line, 'RSS peak MiB', state.ramMiB ?? 0)
}
const mode = photo ? 'motion' : 'pose'
const started = performance.now()
const { bytes, state } = await createClip(paths, {
  mode, source: source.id, photo: photo?.id, prompts: photo ? [values.prompt] : [], seed: 5912307,
  start: Number(values.start), seconds: 2, size: values.landscape ? 'landscape' : 'portrait',
  anchor: null, compact: !values.detail, cpu: !!values.cpu, audio: !!photo
}, shelf, controller.signal, log, process.env.HEARCLEAR_FFMPEG ?? config.HEARCLEAR_FFMPEG)
await writeFile(join(dir, mode + '.mp4'), bytes)
await writeFile(join(dir, 'metrics.json'), JSON.stringify({ ...state, elapsedMs: Math.round(performance.now() - started) }, null, 2))
console.log('输出目录', dir)
