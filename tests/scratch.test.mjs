import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { QuotaManager, recoverScratch, withSubtitleFile } from '../src/main/scratch.mts'

const MiB = 1024 ** 2
const free = 3000 * MiB
test('committed and in-flight bytes share both limits, including failed jobs', () => {
  const budget = new QuotaManager(8 * MiB, 5 * MiB)
  const a = budget.reserve('a', 5 * MiB, free)
  assert.throws(() => budget.reserve('b', 5 * MiB, free))
  assert.throws(() => budget.reserve('a', 1, free))
  assert.throws(() => a.commit(9 * MiB))
  a.commit(3 * MiB)
  const b = budget.reserve('b', 5 * MiB, free)
  a.release(); a.release()
  assert.throws(() => budget.reserve('c', 4 * MiB, free))
  b.release()
  assert.throws(() => budget.reserve('a', 1, 2048 * MiB))
  assert.throws(() => budget.reserve('a', 9 * MiB, free))
  assert.throws(() => budget.reserve('a', NaN, free))
})

test('cleanup on export failure and recovery preserve other files and live owners', async () => {
  const root = await mkdtemp(join(tmpdir(), 'hc-cleanup-'))
  try {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'])
    await once(child, 'exit')
    const saved = 'saved.srt'
    const orphan = `hc-${child.pid}-${randomUUID()}.srt`
    await writeFile(join(root, saved), 'keep')
    await writeFile(join(root, orphan), 'stale')
    await assert.rejects(withSubtitleFile(root, 'test', 'live', async name => {
      await recoverScratch(root)
      assert.equal(await readFile(join(root, name), 'utf8'), 'live')
      throw Error('interrupted')
    }), /interrupted/)
    assert.deepEqual(await readdir(root), [saved])
  } finally { await rm(root, { recursive: true, force: true }) }
})
