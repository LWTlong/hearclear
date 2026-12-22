import { cp, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import executablePath from 'electron'

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Build the Windows x64 application on Windows x64')
const pkg = JSON.parse(await readFile('package.json', 'utf8'))
const config = parseEnv(await readFile('.env.local', 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error
  return ''
}))
const paths = {}
for (const key of ['FFMPEG', 'WHISPER_SERVER', 'WHISPER_MODEL', 'WHISPER_TURBO', 'VAD', 'LLAMA_SERVER', 'MODEL', 'CUDA_CACHE', 'LLAMA_CUDA', 'COMFY_HOME']) {
  const value = process.env[`HEARCLEAR_${key}`] ?? config[`HEARCLEAR_${key}`]
  if (!value && ['WHISPER_TURBO', 'CUDA_CACHE', 'COMFY_HOME', 'LLAMA_CUDA'].includes(key)) continue
  if (!value || !isAbsolute(value) || (key === 'COMFY_HOME' ? !(await stat(value)).isDirectory() : key !== 'CUDA_CACHE' && !(await stat(value)).isFile())) throw Error(`Configure HEARCLEAR_${key}`)
  paths[key] = value
}
const parent = resolve('artifacts/build')
await mkdir(parent, { recursive: true })
const directory = await mkdtemp(join(parent, `HearClear-${pkg.version}-win-x64-`))
const runtime = dirname(executablePath)
const app = join(directory, 'resources/app')
await cp(runtime, directory, { recursive: true, filter: path => ![executablePath, join(runtime, 'resources')].includes(path) })
await cp(executablePath, join(directory, 'HearClear.exe'))
await mkdir(app, { recursive: true })
await cp('out', join(app, 'out'), { recursive: true })
const demo = process.env.HEARCLEAR_DEMO
if (demo) {
  if (!isAbsolute(demo) || !/\.mp4$/i.test(demo) || !(await stat(demo)).isFile()) throw Error('Invalid demo media')
  await cp(demo, join(app, 'resources/demo.mp4'))
}
await cp('resources/glossaries', join(app, 'resources/glossaries'), { recursive: true })
for (const resource of ['hearclear_workflow.py', 'hearclear_generate.py', 'hearclear_comfy_studio.py',
  'hearclear_director.py', 'hearclear_umt5.py', 'hearclear_pose.py',
  'hearclear_comfy_h3.py', 'hearclear_h3_workflow.json', 'hearclear_stitch_workflow.json']) {
  await cp(join('resources', resource), join(app, 'resources', resource))
}
await writeFile(join(app, 'package.json'), JSON.stringify({ name: pkg.name, productName: 'HearClear', version: pkg.version, main: pkg.main }))
await writeFile(join(app, 'local-runtime.json'), JSON.stringify(paths))
console.log('Local Windows build:', join(directory, 'HearClear.exe'))
