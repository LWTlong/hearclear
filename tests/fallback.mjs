import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron } from 'playwright-core'
import executablePath from 'electron'

const profile = await mkdtemp(join(tmpdir(), 'hc-fallback-'))
const packaged = process.env.HEARCLEAR_EXE
const app = await electron.launch({executablePath:packaged || executablePath, args:[`--user-data-dir=${profile}`, ...(packaged ? [] : ['.'])]})
try {
  const shell = await app.firstWindow()
  const file = join(process.env.HEARCLEAR_FIXTURES,'assets/a.mp4')
  await app.evaluate(({dialog}, file) => {
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[file]})
    const proto = process.getBuiltinModule('node:child_process').ChildProcess.prototype
    const spawn = proto.spawn
    globalThis.backends = []
    // Inject the diagnostic only in this isolated app. Its CPU retry must run the actual model.
    proto.spawn = function (options) {
      const result = spawn.call(this, options)
      if (/whisper-server\.exe$/i.test(options.file)) {
        const cpu = options.args.includes('-ng')
        globalThis.backends.push(cpu ? 'cpu' : 'gpu')
        if (!cpu) this.once('spawn', () => this.stderr.emit('data', Buffer.from('CUDA error: out of memory\n')))
      }
      return result
    }
  },file)
  await shell.locator('.actions button').filter({hasText:'翻译本地视频'}).click()
  await shell.locator('.media').filter({hasText:'已切至 CPU'}).waitFor({timeout:30000})
  await shell.locator('.sentences button').filter({hasText:/short lesson/}).locator('b').waitFor({timeout:30000})
  assert.deepEqual(await app.evaluate(() => globalThis.backends), ['gpu','cpu'])
  assert.match(await shell.locator('.sentences b').first().innerText(), /\p{Script=Han}/u)
  console.log('PASS: simulated CUDA allocation failure, one real CPU retry, visible Chinese')
} finally {
  await app.close()
  await rm(profile, {recursive:true, force:true, maxRetries:3})
}
