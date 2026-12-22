// Checks existing files by default. Downloads are explicit and never replace an existing model.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { link, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseEnv } from 'node:util'
import { creativeWeights } from '../src/shared/creation.mts'

const config = parseEnv(await readFile('.env.local', 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error
  return ''
}))
const home = process.env.HEARCLEAR_COMFY_HOME ?? config.HEARCLEAR_COMFY_HOME
if (!home || !isAbsolute(home) || !(await stat(join(home, 'ComfyUI', 'execution.py'))).isFile()) {
  throw Error('请在 .env.local 中配置 HEARCLEAR_COMFY_HOME，指向便携版根目录。')
}

async function verify(path, bytes, digest) {
  const info = await stat(path)
  if (!info.isFile() || info.size !== bytes) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex') === digest
}

for (const [id, [folder, name, bytes, digest]] of Object.entries(creativeWeights)) {
  if (process.argv.includes('--pose-only') && id !== 'pose') continue
  const file = join(home, 'ComfyUI', 'models', folder, name)
  const exists = await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (exists) {
    if (await verify(file, bytes, digest)) { console.log('已校验', name); continue }
    console.error('文件不匹配，已保留原文件，请手动检查', file)
    process.exitCode = 1
    continue
  }
  const url = id === 'pose' ? `https://download.pytorch.org/models/${name}` :
    `https://huggingface.co/Comfy-Org/Wan-2.1/resolve/main/split_files/${folder}/${name}`
  if (!process.argv.includes('--download')) {
    console.error('缺少模型', name, url)
    process.exitCode = 1
    continue
  }
  console.log('正在下载', name, Math.ceil(bytes / 1024 ** 2), 'MiB')
  await mkdir(dirname(file), { recursive: true })
  const part = file + '.' + randomUUID() + '.part'
  try {
    const response = await fetch(url)
    if (!response.ok || !response.body) throw Error(`下载失败 HTTP ${response.status}`)
    await pipeline(Readable.fromWeb(response.body), createWriteStream(part, { flags: 'wx' }))
    if (!await verify(part, bytes, digest)) throw Error(`模型校验失败 ${name}`)
    await link(part, file)
    console.log('已安装并校验', name)
  } finally {
    await rm(part, { force: true })
  }
}
